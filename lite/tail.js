  // ---------------------------------------------------------------- frames, canvas, zoom
  // The core's frame loop (its requestAnimationFrame calls, told apart by agario.core.js on the
  // stack) is wrapped: before each frame the full map gets ready, during it the zoom is written into
  // the core's scale (see zoomStart), after it the core's own scale is put back.
  var fps = P.fps = { frames: 0 };
  (function () {
    var origRAF = window.requestAnimationFrame, coreLoop = null, mainCtx = null, zoomFrame = false, zoomAddr = null, zoomNat = null, zoomSet = false;
    window.requestAnimationFrame = function (cb) {
      if (typeof cb === "function" && (cb === coreLoop || (!coreLoop && fromCore() && (coreLoop = cb)))) {
        return origRAF.call(window, function (t) { frame(cb, t); });
      }
      return origRAF.apply(window, arguments);
    };
    function frame(cb, t) {
      for (var i = 0; i < P.beforeFrame.length; i++) { try { P.beforeFrame[i](); } catch (er) {} }
      zoomFrame = true;
      roundPrep(); inFrame = true;
      try { cb(t); } finally { inFrame = false; if (pathBuf) pathBuf = false; zoomFrame = false; zoomRestore(); fps.frames++; }
    }

    // The full map's cells round, ours and everything our connection sees as the core draws them
    // (its quality, its jelly). With the jelly, the full map's cells (from spectators a few ms
    // apart) squashed each other (dents). The core draws a cell's border and inside as two paths of
    // points (moveTo, lineTo…, fill): on the main canvas, during a frame, each such path is held
    // until it's used; one that isn't a cell our connection has (the full map's) becomes the circle
    // its points lie on (the centre from opposite points, the radius their median: a dent moves
    // only a few), the others go on as they were.
    P.fullmapRound = true;
    var inFrame = false, roundOn = false, mainList = [], pathBuf = false, pn = 0, pClosed = false;
    var bx = new Float64Array(2048), by = new Float64Array(2048), tx = new Float64Array(1024), ty = new Float64Array(1024);
    function roundPrep() {
      mainList.length = 0;
      var s = state.socket, b = s && s.readyState === 1 ? s.boxes[0] : null;
      roundOn = !!(settings.fullmap && b && zoom.canvas);
      if (!roundOn) return;
      var cells = b.world.cells;
      for (var id in cells) { var c = cells[id]; if (c.size > 25) mainList.push(c); }
    }
    function pushPt(x, y) {
      if (pn >= bx.length) { var nx = new Float64Array(bx.length * 2), ny = new Float64Array(bx.length * 2); nx.set(bx); ny.set(by); bx = nx; by = ny; }
      bx[pn] = x; by[pn] = y; pn++;
    }
    function median(a, n) { var v = a.subarray(0, n); v.sort(); return n & 1 ? v[n >> 1] : (v[n / 2 - 1] + v[n / 2]) / 2; }
    function fitCircle() {
      var n = pn;
      if (n > 3 && Math.abs(bx[n - 1] - bx[0]) + Math.abs(by[n - 1] - by[0]) < 1e-6) n--;
      var h = n >> 1;
      if (h < 8) return null;
      if (h > tx.length) { tx = new Float64Array(h * 2); ty = new Float64Array(h * 2); }
      for (var k = 0; k < h; k++) { tx[k] = (bx[k] + bx[k + h]) / 2; ty[k] = (by[k] + by[k + h]) / 2; }
      var cx = median(tx, h), cy = median(ty, h);
      if (n > tx.length) { tx = new Float64Array(n * 2); ty = new Float64Array(n * 2); }
      var step = 0;
      for (var i = 0; i < n; i++) { var dx = bx[i] - cx, dy = by[i] - cy; tx[i] = Math.sqrt(dx * dx + dy * dy); if (i) step += Math.abs(tx[i] - tx[i - 1]); }
      var r = median(tx, n);
      // a virus (its spikes: every other point out, then in) stays as the core draws it
      if (step / n > r * 0.02) return null;
      return { x: cx, y: cy, r: r };
    }
    function ours(c) {
      var tol = c.r * 0.35 + 30;
      for (var i = 0; i < mainList.length; i++) {
        var m = mainList[i];
        if (Math.abs(m.x - c.x) < tol && Math.abs(m.y - c.y) < tol && Math.abs(m.size - c.r) < tol) return true;
      }
      return false;
    }
    var PT = { mt: null, lt: null, cp: null, ac: null };
    function flushPath(ctx) {
      pathBuf = false;
      if (pn >= 16) {
        var c = fitCircle();
        if (c && c.r > 0 && !ours(c)) { PT.ac.call(ctx, c.x, c.y, c.r, 0, 6.283185307179586); if (pClosed) PT.cp.call(ctx); return; }
      }
      PT.mt.call(ctx, bx[0], by[0]);
      for (var i = 1; i < pn; i++) PT.lt.call(ctx, bx[i], by[i]);
      if (pClosed) PT.cp.call(ctx);
    }
    function roundHooks(ctx) {
      var mt = PT.mt = ctx.moveTo, lt = PT.lt = ctx.lineTo, cp = PT.cp = ctx.closePath, ac = PT.ac = ctx.arc, bp = ctx.beginPath;
      ctx.moveTo = function (x, y) {
        if (pathBuf) flushPath(ctx);
        if (!inFrame || !roundOn) return mt.call(ctx, x, y);
        pathBuf = true; pn = 0; pClosed = false; pushPt(x, y);
      };
      ctx.lineTo = function (x, y) { if (pathBuf) { pushPt(x, y); return; } return lt.call(ctx, x, y); };
      ctx.closePath = function () { if (pathBuf) { pClosed = true; return; } return cp.call(ctx); };
      ctx.beginPath = function () { pathBuf = false; return bp.call(ctx); };
      ctx.arc = function () { if (pathBuf) flushPath(ctx); return ac.apply(ctx, arguments); };
      ["fill", "stroke", "clip", "rect", "arcTo", "ellipse", "quadraticCurveTo", "bezierCurveTo", "isPointInPath"].forEach(function (k) {
        var f = ctx[k];
        if (typeof f !== "function") return;
        ctx[k] = function () { if (pathBuf) flushPath(ctx); return f.apply(ctx, arguments); };
      });
    }

    // Unlimited zoom (Modern Agar Plus'): the core zooms out only to canvas width / 1920 and draws
    // only what that view holds. Its scale is a pair of f64 in its memory ([target scale, target
    // camera x, y, scale, camera x, y]); at the first ctx.scale of a frame both get x our factor, and
    // after the frame they're put back (no compounding). The wheel moves the core's own zoom first
    // and, once it stops at its limit, ours.
    var zoomT = 0, outCheck = null;
    function zoomStep() {
      var now = performance.now(), dt = Math.min(0.1, (now - (zoomT || now)) / 1000);
      zoomT = now;
      var g = zoom.goal, x = zoom.extra;
      if (x === g) return;
      x += (g - x) * (1 - Math.exp(-dt * 12));
      zoom.extra = Math.abs(x - g) < 0.0005 ? g : x;
    }
    function f64() { var m = wasm.memory; return m ? (zoom.F && zoom.F.buffer === m.buffer ? zoom.F : (zoom.F = new Float64Array(m.buffer))) : null; }
    function camDist(a, b, cam) { return Math.min(Math.abs(a - cam[0]) + Math.abs(b - cam[1]), Math.abs(a + cam[0]) + Math.abs(b + cam[1])); }
    function onMap(v) { return v === v && Math.abs(v) < 50000; }
    function okScale(v) { return v > 0.001 && v < 100; }
    function zoomAddrOk(F) {
      var a = zoomAddr, s1 = F[a[1]], nat = zoom.natural;
      if (!okScale(F[a[0]]) || !okScale(s1) || (nat && (s1 > nat * 4 || s1 < nat / 4))) return false;
      return onMap(F[a[0] + 1]) && onMap(F[a[0] + 2]) && onMap(F[a[1] + 1]) && onMap(F[a[1] + 2]);
    }
    function findZoomAddr(F, sv, cam) {
      var best = null, bestD = Infinity;
      for (var i = 3; i < F.length - 2; i++) {
        if (!(F[i] > sv * 0.7 && F[i] < sv * 1.4)) continue;
        var x = F[i + 1], y = F[i + 2], tx = F[i - 2], ty = F[i - 1];
        if (!x || !onMap(tx) || !onMap(ty) || Math.abs(tx - x) > 8000 || Math.abs(ty - y) > 8000) continue;
        var d = camDist(x, y, cam);
        if (d > 1500 || Math.abs(x) + Math.abs(y) < 50 || !(F[i - 3] > sv * 0.25 && F[i - 3] < sv * 4)) continue;
        if (d < bestD) { bestD = d; best = [i - 3, i]; }
      }
      return best;
    }
    function scan(F, now) {
      var t = performance.now();
      if (!zoom.s || !zoom.cam || (!now && t - (zoom.scanAt || 0) < 250)) return null;
      zoom.scanAt = t;
      var full = !now && t - (zoom.fullAt || 0) > 10000;
      if (full) zoom.fullAt = t;
      var sv = zoom.s / (zoom.sApplied || 1);
      return findZoomAddr(full ? F : F.subarray(0, Math.min(F.length, 131072)), sv, zoom.cam);
    }
    var badCam = 0, frozen = 0, lastBlk = null, lastDrawn = null;
    function zoomCheck(x, y) {
      var F = zoomAddr && f64();
      if (!F) return;
      var a = zoomAddr[1], bx = F[a + 1], by = F[a + 2];
      var d = Math.min(Math.abs(bx - x) + Math.abs(by - y), Math.abs(bx + x) + Math.abs(by + y));
      badCam = d > 3000 ? badCam + 1 : 0;
      var moved = lastDrawn && Math.abs(lastDrawn[0] - x) + Math.abs(lastDrawn[1] - y) > 0.5;
      if (moved) frozen = lastBlk && lastBlk[0] === bx && lastBlk[1] === by ? frozen + 1 : 0;
      lastBlk = [bx, by]; lastDrawn = [x, y];
      if (badCam < 3 && frozen < 60) return;
      badCam = frozen = 0; zoomAddr = null; zoom.scanAt = 0;
    }
    function zoomStart() {
      zoomFrame = false;
      zoom.applied = 1;
      var F = f64();
      if (!F) return;
      zoomStep();
      if (zoomAddr && !zoomAddrOk(F)) zoomAddr = scan(F, true);
      if (!zoomAddr) { zoomAddr = scan(F); if (zoomAddr) log("zoom: the core's scale at", zoomAddr[0] * 8); }
      if (!zoomAddr) return;
      if (outCheck && fps.frames >= outCheck.frame) {
        if (F[zoomAddr[0]] >= outCheck.t0 * 0.99 && zoom.goal === 1) zoom.goal = Math.max(0.03, Math.pow(0.9, outCheck.n));
        outCheck = null;
      }
      var e = zoom.extra;
      zoom.natural = F[zoomAddr[1]];
      if (e === 1) return;
      zoomNat = [F[zoomAddr[0]], F[zoomAddr[1]]];
      F[zoomAddr[0]] = zoomNat[0] * e; F[zoomAddr[1]] = zoomNat[1] * e;
      zoomSet = zoomAddr; zoom.applied = e;
    }
    function zoomRestore() {
      if (!zoomSet) return;
      var at = zoomSet, F = f64();
      zoomSet = false;
      if (F) { F[at[0]] = zoomNat[0]; F[at[1]] = zoomNat[1]; }
    }
    // The background grid (drawn by the core in screen space, at its own scale): scaled with our zoom
    // around the screen's centre; too small, a plain background.
    function gridFill(ctx, fr, w) {
      var e = zoomSet ? zoom.applied : 1, m = ctx.getTransform(), W = ctx.canvas.width, H = ctx.canvas.height;
      var G = w - W / m.a;
      if (!(G > 1 && G < 1000)) G = 50;
      var px = G * m.a * e;
      ctx.save();
      if (px < 8) {
        var k = 2 * (W + H) / G;
        ctx.setTransform(k, 0, 0, k, W / 2 - k * G / 2, H / 2 - k * G / 2);
        fr.call(ctx, G / 2 - W / (2 * k), G / 2 - H / (2 * k), W / k, H / k);
        if (px < 2.5) { ctx.restore(); return; }
        ctx.globalAlpha *= (px - 2.5) / 5.5;
      }
      ctx.setTransform(e, 0, 0, e, W / 2 * (1 - e), H / 2 * (1 - e));
      ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      var M2 = ctx.getTransform();
      fr.call(ctx, -M2.e / M2.a, -M2.f / M2.d, W / M2.a, H / M2.d);
      ctx.restore();
    }
    // the core's 2d contexts (created from agario.core.js): wrapped on the context itself, so other
    // extensions' prototype hooks still run underneath
    var getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type) {
      var ctx = getContext.apply(this, arguments);
      if (type === "2d" && ctx && !ctx.__maplusLite && fromCore()) hook(ctx, this);
      return ctx;
    };
    function hook(ctx, canvas) {
      ctx.__maplusLite = true;
      if (canvas && canvas.id === "canvas" && !mainCtx) { mainCtx = ctx; zoom.canvas = canvas; roundHooks(ctx); }
      var sc = ctx.scale, tr = ctx.translate, fr = ctx.fillRect;
      var hasTr = false, trX = 0, trY = 0, afterScale = false;
      ctx.fillRect = function (x, y, w) {
        if (zoomSet && ctx === mainCtx && ctx.fillStyle instanceof CanvasPattern) return gridFill(ctx, fr, w);
        return fr.apply(ctx, arguments);
      };
      ctx.translate = function (x, y) {
        var world = afterScale;
        if (afterScale) { afterScale = false; zoom.cam = [-x, -y]; if (ctx === mainCtx) zoomCheck(-x, -y); }
        hasTr = true; trX = x; trY = y;
        var res = tr.call(ctx, x, y);
        // the world's camera is set, nothing of it drawn yet: the full map goes under every cell
        if (world && ctx === mainCtx) for (var i = 0; i < P.underCells.length; i++) { try { P.underCells[i](ctx); } catch (e) {} }
        return res;
      };
      ctx.scale = function (a, b) {
        if (zoomFrame && ctx === mainCtx) zoomStart();
        var cw = ctx.canvas.width, ch = ctx.canvas.height;
        if (hasTr && Math.abs(trX - cw / 2) < 2 && Math.abs(trY - ch / 2) < 2 && a === b) {
          afterScale = true; zoom.s = a; zoom.sApplied = zoom.applied; zoom.at = performance.now();
        }
        hasTr = false;
        return sc.call(ctx, a, b);
      };
    }
    // the wheel (the site gives it to the core through body.onmousewheel)
    function onWheel(ev) {
      if (!mainCtx) return;
      var t = ev.target;
      if (t !== mainCtx.canvas && t !== document.body && t !== document.documentElement) return;
      var out = ev.deltaY !== undefined ? ev.deltaY > 0 : ev.wheelDelta < 0;
      if (out) {
        if (zoom.goal < 1) { ev.stopImmediatePropagation(); zoom.goal = Math.max(0.03, zoom.goal * 0.9); return; }
        if (zoomAddr) { var F = f64(); if (outCheck) outCheck.n++; else outCheck = { t0: F[zoomAddr[0]], frame: fps.frames + 3, n: 1 }; }
      } else if (zoom.goal < 1) {
        ev.stopImmediatePropagation();
        zoom.goal = Math.min(1, zoom.goal / 0.9);
        if (zoom.goal > 0.99) zoom.goal = 1;
      }
    }
    window.addEventListener("mousewheel", onWheel, true);
  })();

  // ---------------------------------------------------------------- Alt+M and a small label
  (function () {
    var el = null;
    P.badge = function () {
      if (!document.body) return;
      if (!el) {
        el = document.createElement("div");
        el.style.cssText = "position:fixed;left:6px;bottom:6px;z-index:2147483000;pointer-events:none;font:bold 11px Ubuntu,Arial,sans-serif;color:#fff;text-shadow:0 0 2px #000,0 0 2px #000;opacity:.8";
        document.body.appendChild(el);
      }
      var n = fullmap.count();
      el.textContent = "Full map " + (settings.fullmap ? "on" + (n ? " (" + n + "/" + fullmap.COLS * fullmap.ROWS + ")" : "") : "off") + " · Alt+M" + (zoom.applied !== 1 ? " · zoom x" + zoom.applied.toFixed(2) : "");
    };
    setInterval(P.badge, 1000);
    window.addEventListener("keydown", function (e) {
      if (!e.altKey || e.code !== "KeyM") return;
      e.preventDefault(); e.stopImmediatePropagation();
      fullmap.set(!settings.fullmap);
    }, true);
  })();

  log("ready", CFG.version);
})();
