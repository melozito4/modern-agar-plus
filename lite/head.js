/*
 * agar.io Full Map + Zoom (Modern Agar Plus "lite"): the official client as it is, plus unlimited
 * zoom out and the full map. Nothing of the game is replaced: the core keeps its own connection to
 * the server; this only listens to it (to know the map, our cells and the server), adds to the
 * canvas, the frame loop and WebSocket.prototype.send by wrapping what is there (so other
 * extensions' wrappers keep working, before or after this one), corrects the mouse packet the
 * core sends when the view is zoomed out past its own limit, and gives the core the full map's
 * cells that are big on screen (as server messages on its socket: it draws them as its own).
 * Built by tools/build-lite.js from src/proto.js, lite/*.js and the full map's code in src/plus.js.
 */
(function () {
  "use strict";
  var P = window.MAPlus;
  // the full Modern Agar Plus userscript does all of this already
  if (!P || window.__maplusPage || window.__maplusLite) return;
  window.__maplusLite = true;

  var CFG = P.CFG, Translator = P.Translator, World = P.World, Writer = P.Writer;
  var Account = P.Account, pbDecode = P.pbDecode, pbStr = P.pbStr;
  var xfPacket = P.xfPacket, xfInv = P.xfInv, fitFrames = P.fitFrames, XF_MATS = P.XF_MATS, cellUpdates = P.cellUpdates;
  var DEBUG = /[?&]maplus_debug=1/.test(location.search);
  var log = function () { if (DEBUG) console.log.apply(console, ["[maplus-lite]"].concat([].slice.call(arguments))); };
  var warn = function () { console.warn.apply(console, ["[maplus-lite]"].concat([].slice.call(arguments))); };
  var RealWS = window.WebSocket;
  var state = P.state = { socket: null, region: null, mode: null, endpoint: null, party: null };
  var wasm = P.wasm = { memory: null };

  // settings: the full map on/off (Alt+M), kept under this extension's own key
  var LKEY = "maplite_fullmap";
  var settings = P.settings = { fullmap: true, zoom: true, grid: true, autoZoom: true };
  try { var sv0 = localStorage.getItem(LKEY); if (sv0 !== null) settings.fullmap = sv0 === "1"; } catch (e) {}
  function saveSettings() { try { localStorage.setItem(LKEY, settings.fullmap ? "1" : "0"); } catch (e) {} }
  var ui = { refresh: function () { if (P.badge) P.badge(); } };

  function fromCore() { return String(new Error().stack || "").indexOf("agario.core") >= 0; }
  function isGameUrl(url) { return /^wss?:\/\//.test(url) && /miniclippt\.com\//.test(url) && !/webbouncer/.test(url); }
  function bareEndpoint(url) { return String(url).replace(/^wss?:\/\//, "").replace(/\?.*$/, ""); }
  function partyOf(url) { var m = /[?&]party_id=([^&]+)/.exec(url); return m ? decodeURIComponent(m[1]) : null; }
  function uiHost() { try { return window.MC && MC.getHost ? MC.getHost() : null; } catch (e) { return null; } }
  function sharedColor(pid, rgb) { var tb = state.pidColors || (state.pidColors = {}); return tb[pid] || (tb[pid] = rgb); }
  function inflate(u8) {
    var ds = new DecompressionStream("deflate");
    return new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  // ---------------------------------------------------------------- the core's memory
  (function () {
    var WA = window.WebAssembly;
    if (!WA) return;
    function grab(res, imports) {
      try {
        var inst = res && (res.instance || res), ex = inst && inst.exports, k;
        if (ex) for (k in ex) if (ex[k] instanceof WA.Memory) wasm.memory = ex[k];
        if (!wasm.memory && imports && imports.env) for (k in imports.env) if (imports.env[k] instanceof WA.Memory) wasm.memory = imports.env[k];
      } catch (e) {}
      return res;
    }
    var i0 = WA.instantiate, s0 = WA.instantiateStreaming;
    WA.instantiate = function (src, imports) { return i0.apply(this, arguments).then(function (r) { return grab(r, imports); }); };
    if (s0) WA.instantiateStreaming = function (src, imports) { return s0.apply(this, arguments).then(function (r) { return grab(r, imports); }); };
  })();

  // ---------------------------------------------------------------- listening to the core's connection
  // The core's socket is found at its first send (the core's own call: agario.core.js on the stack).
  // From then on its messages are read with a translator of our own (the same decryption as the
  // core's: K ^ 31129 after the 241), into a World in the core's frame (the server's own: nothing
  // is moved). What the core sends is passed on untouched, except its mouse packets while the view
  // is zoomed out past the core's limit: decrypted with the key the core uses (murmur2 of the host
  // it keyed on + the server's version, turning after every packet), the point under the cursor
  // put in, encrypted again with the same key.
  var taps = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  var protoSend = RealWS.prototype.send;
  var M = 0x5bd1e995;
  function rot(e) { e = Math.imul(e, M); e = Math.imul(e >>> 24 ^ e, M) ^ 114296087; e = Math.imul(e >>> 13 ^ e, M); return (e >>> 15 ^ e) >>> 0; }
  var CORE_OPS = { 0: 1, 1: 1, 16: 1, 17: 1, 18: 1, 19: 1, 20: 1, 21: 1, 22: 1, 23: 1, 24: 1, 25: 1, 26: 1, 102: 1, 227: 1 };
  function openTap(ws) {
    var url = ws.url, t = new Translator(bareEndpoint(url)), world = new World();
    t.modern = true; t.injectNick = false;
    var tap = { ws: ws, url: url, t: t, world: world, key: null, cands: null };
    var box0 = { idx: 0, t: t, world: world, ws: ws, cal: null, own: function () { return t.ownIds; } };
    var sock = tap.sock = {
      url: url, boxes: [box0], active: 0, coreBorder: null,
      get readyState() { return ws.readyState; },
      isParty: function () { return !!partyOf(url); },
      fullUrl: function () { var p = partyOf(url); return "wss://" + bareEndpoint(url) + (p ? "?party_id=" + encodeURIComponent(p) : ""); },
      // a cell update for the core (the full map's cells that are big on screen): put into its
      // socket as if the server had sent it, encrypted with the key the core decrypts with now
      // (K ^ 31129, turned at each 18: our translator reads the same stream, so it has the same)
      _toCore: function (u8) {
        if (ws.readyState !== 1 || !t.ready) return;
        var enc = xor(new Uint8Array(u8), t.inKey);
        tap.injecting = true;
        try { ws.dispatchEvent(new MessageEvent("message", { data: enc.buffer })); } finally { tap.injecting = false; }
      },
      _sendTo: function (box, u8) {
        if (!box || !box.ws || box.ws.readyState !== 1) return;
        var out = box.t.fromCore(u8);
        for (var i = 0; i < out.toServer.length; i++) box.ws.send(out.toServer[i]);
      }
    };
    state.socket = sock; state.endpoint = bareEndpoint(url); state.party = partyOf(url); state.pidColors = {};
    state.mode = state.party ? ":party" : state.mode === ":party" ? null : state.mode;
    addEL.call(ws, "message", function (e) { // (as the server sent it, not recoloured)
      if (tap.injecting) return; // (ours, for the core)
      var out;
      try { out = t.fromServer(e.data); } catch (err) { return; }
      if (!tap.cands && t.ready) {
        tap.K = t.serverKey;
        var ver = t.serverVersion || "", seen = {};
        tap.cands = [];
        [String(url).replace(/^wss?:\/\//, ""), bareEndpoint(url), String(uiHost() || "").replace(/^wss?:\/\//, "")].forEach(function (u) {
          if (u && !seen[u]) { seen[u] = 1; tap.cands.push(P.murmur2(u + ver, 255)); }
        });
      }
      for (var j = 0; j < out.toCore.length; j++) {
        var b = out.toCore[j], op = b[0];
        var fmPts = op === 16 && state.socket === sock ? fullmap.onBoxCells(world, b) : null;
        world.apply(b);
        if (fmPts) fullmap.syncAround(fmPts, world, b);
        if (op === 64 && !sock.coreBorder && t.border) sock.coreBorder = t.border.slice();
      }
    });
    if (taps) taps.set(ws, tap);
    log("listening to the game's connection", state.endpoint, state.party ? "(party)" : "");
    return tap;
  }
  function xor(u8, key) { return P.xorInPlace(u8, key); }
  function tapSend(tap, ws, data, args) {
    if (!tap.t.ready || !tap.cands) return protoSend.apply(ws, args); // its FE / FF, before the 241
    var u8 = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : null;
    if (!u8) return protoSend.apply(ws, args);
    if (tap.key === null) {
      var pick = null, i, d;
      for (i = 0; i < tap.cands.length && pick === null; i++) {
        d = xor(new Uint8Array(u8), tap.cands[i]);
        if (d[0] === 16 && d.length === 13 && new DataView(d.buffer).getUint32(9, true) === tap.K) pick = tap.cands[i];
      }
      for (i = 0; i < tap.cands.length && pick === null; i++) { d = xor(new Uint8Array(u8), tap.cands[i]); if (CORE_OPS[d[0]]) pick = tap.cands[i]; }
      tap.key = pick === null ? tap.cands[0] : pick;
    }
    var key = tap.key;
    tap.key = rot(key);
    if (u8.length === 13 && zoom.applied !== 1) {
      var plain = xor(new Uint8Array(u8), key);
      if (plain[0] === 16) {
        var fixed = mouseFix(plain);
        if (fixed !== plain) return protoSend.call(ws, xor(fixed, key).buffer);
      }
    }
    return protoSend.apply(ws, args);
  }
  // What the server sends the core, with the colours every connection shares (see P.canonFood and
  // sharedColor): public servers give each connection its own colours for players and food, and
  // the full map's cells (from the spectators) were another colour than the same cells in the
  // core's view. The core's message handlers (onmessage, addEventListener, set before its first
  // send) get each message with its cell colours put right: decrypted with the key the core is at
  // (our translator's: its own listener runs after), recoloured, encrypted again. A compressed
  // cell update goes on as a plain one (same opcode: the key turns only at an 18). Once a message,
  // whatever number of handlers.
  var addEL = EventTarget.prototype.addEventListener, remEL = EventTarget.prototype.removeEventListener;
  var wrapped = typeof WeakMap !== "undefined" ? new WeakMap() : null, fixedEv = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  function tapOf(ws) { return taps ? taps.get(ws) : ws.__maplusTap; }
  function inbound(ws, e) {
    var tap = tapOf(ws);
    if (!tap || tap.injecting || !e || !(e.data instanceof ArrayBuffer) || !tap.t.ready || !fixedEv) return e;
    if (fixedEv.has(e)) return fixedEv.get(e);
    var out = e;
    try { var d = recolorIn(tap, e.data); if (d) out = new MessageEvent("message", { data: d, origin: e.origin }); } catch (err) {}
    fixedEv.set(e, out);
    return out;
  }
  function wrapHandler(ws, fn) {
    if (typeof fn !== "function" || !wrapped) return fn;
    var w = wrapped.get(fn);
    if (!w) { w = function (e) { return fn.call(this, inbound(ws, e)); }; wrapped.set(fn, w); }
    return w;
  }
  (function () {
    var d = Object.getOwnPropertyDescriptor(RealWS.prototype, "onmessage");
    if (d && d.set && d.configurable) Object.defineProperty(RealWS.prototype, "onmessage", {
      configurable: true, enumerable: d.enumerable,
      get: function () { var w = d.get.call(this); return w && w.__maplusFn || w; },
      set: function (fn) {
        var w = isGameUrl(this.url) ? wrapHandler(this, fn) : fn;
        if (w !== fn) w.__maplusFn = fn;
        d.set.call(this, w);
      }
    });
    RealWS.prototype.addEventListener = function (type, fn) {
      if (type === "message" && isGameUrl(this.url) && typeof fn === "function") {
        var a = [].slice.call(arguments); a[1] = wrapHandler(this, fn);
        return addEL.apply(this, a);
      }
      return addEL.apply(this, arguments);
    };
    RealWS.prototype.removeEventListener = function (type, fn) {
      if (type === "message" && typeof fn === "function" && wrapped && wrapped.has(fn)) {
        var a = [].slice.call(arguments); a[1] = wrapped.get(fn);
        return remEL.apply(this, a);
      }
      return remEL.apply(this, arguments);
    };
  })();
  function recolorIn(tap, buf) {
    var t = tap.t, u8 = xor(new Uint8Array(buf.slice(0)), t.inKey), plain = u8;
    if (u8[0] === 255) {
      if (u8.length < 6) return null;
      plain = P.lz4Block(u8.subarray(5), new DataView(u8.buffer).getUint32(1, true));
      if (!plain || plain[0] !== 16) return null;
      plain = new Uint8Array(plain);
    } else if (u8[0] !== 16) return null;
    if (!recolorCells(plain, tap) && plain === u8) return null;
    return xor(plain, t.inKey).buffer;
  }
  // a cell update's colours, in place: players by their id (sharedColor), their ejected mass by
  // what this connection's colour for them became, food by its place (P.canonFood); our own cells
  // as they are
  function recolorCells(u8, tap) {
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), n = u8.length, p = 3 + dv.getUint16(1, true) * 8;
    var own = tap.t.ownIds, map = tap.colorMap || (tap.colorMap = {}), changed = false;
    function str() { while (p < n && u8[p] !== 0) p++; p++; }
    while (p + 4 <= n) {
      var id = dv.getUint32(p, true); if (!id) break;
      var x = dv.getInt32(p + 4, true), y = dv.getInt32(p + 8, true), size = dv.getUint16(p + 12, true), fl = u8[p + 14], ex = 0;
      p += 15;
      if (fl & 0x80) ex = u8[p++];
      var at = -1;
      if (fl & 0x02) { at = p; p += 3; }
      if (fl & 0x04) str();
      var named = false;
      if (fl & 0x08) { named = u8[p] !== 0; str(); }
      var pid = 0;
      if (ex & 0x04) { pid = dv.getUint32(p, true); p += 4; }
      if (at < 0 || p > n) continue;
      var raw = u8.subarray(at, at + 3), rgb = null;
      if (pid) {
        if (own.indexOf(id) >= 0) continue;
        rgb = sharedColor(pid, raw.slice());
        map[raw[0] + "," + raw[1] + "," + raw[2]] = rgb;
      } else if (fl & 0x20) rgb = map[raw[0] + "," + raw[1] + "," + raw[2]] || null;
      else if (!(fl & 0x01) && size <= 25 && !named && P.canonFood) rgb = P.canonFood(x, y, size, raw.slice());
      if (rgb && (rgb[0] !== raw[0] || rgb[1] !== raw[1] || rgb[2] !== raw[2])) { raw[0] = rgb[0]; raw[1] = rgb[1]; raw[2] = rgb[2]; changed = true; }
    }
    return changed;
  }
  RealWS.prototype.send = function (data) {
    var tap = taps ? taps.get(this) : this.__maplusTap;
    if (!tap && isGameUrl(this.url) && fromCore()) { tap = openTap(this); if (!taps) this.__maplusTap = tap; }
    if (tap) return tapSend(tap, this, data, arguments);
    return protoSend.apply(this, arguments);
  };

  // the mouse with our zoom: the point under the cursor, from the scale and camera of the last frame
  var zoom = P.zoom = { extra: 1, goal: 1, cam: null, s: 1, natural: 0, applied: 1, canvas: null };
  var cursor = { x: 0, y: 0, at: 0 };
  window.addEventListener("mousemove", function (e) { cursor.x = e.clientX; cursor.y = e.clientY; cursor.at = performance.now(); }, true);
  function mouseFix(u8) {
    var e = zoom.applied, cv = zoom.canvas, cam = zoom.cam;
    if (e === 1 || !cv || !cam || !(zoom.s > 0) || !cursor.at) return u8;
    var r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return u8;
    var out = new Uint8Array(u8), dv = new DataView(out.buffer);
    var px = (cursor.x - r.left) * cv.width / r.width, py = (cursor.y - r.top) * cv.height / r.height;
    dv.setInt32(1, Math.round(cam[0] + (px - cv.width / 2) / zoom.s), true);
    dv.setInt32(5, Math.round(cam[1] + (py - cv.height / 2) / zoom.s), true);
    return out;
  }

  // skins for the full map's cells need the site's config
  function masterPost(path, body) {
    return fetch(CFG.master + "/" + path, { method: "POST", headers: { "Content-Type": "application/octet-stream", "x-client-version": String(CFG.clientVersion), "x-support-proto-version": CFG.supportProtoHeader }, body: body })
      .then(function (r) { return r.json(); });
  }
  P.beforeFrame = []; P.underCells = [];
