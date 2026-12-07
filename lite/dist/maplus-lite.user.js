// ==UserScript==
// @name         agar.io Full Map + Zoom
// @namespace    maplus-lite
// @version      0.1.19
// @description  agar.io as it is, with unlimited zoom out and the full map (Alt+M)
// @match        https://agar.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
/*
 * Modern Agar Plus: pure protocol parts (no DOM). Runs in the page and under Node (tests).
 *
 *   agar.io core (wasm)  <->  CoreLink (we play the server)  <->  Boxes (real connections)  <->  server
 *
 * Most of this comes from Late2016agar (github.com/melozito4/late2016agar, src shim.js): crypto,
 * LZ4, the Translator, frames (xf, fitFrames), World, mergeForCore, aliasIds, dedupeBoxes. What is
 * new: Translator.modern (output for today's core, not the 2016 one) and CoreLink.
 */
(function (root) {
  "use strict";

  var CFG = {
    version: "0.1.19", // shown next to the FPS counter; a test checks it matches package.json
    master: "https://webbouncer-live-v8-0.agario.miniclippt.com",
    protocolVersion: 23,
    clientVersion: 31129,
    supportProtoHeader: "15.0.3",
    debug: false
  };

  // ---------------------------------------------------------------- crypto
  var M = 0x5bd1e995;

  function murmur2(str, seed) {
    var l = str.length, h = (seed ^ l) >>> 0, i = 0, k;
    while (l >= 4) {
      k = (str.charCodeAt(i) & 255) | ((str.charCodeAt(i + 1) & 255) << 8) |
          ((str.charCodeAt(i + 2) & 255) << 16) | ((str.charCodeAt(i + 3) & 255) << 24);
      k = Math.imul(k, M); k ^= k >>> 24; k = Math.imul(k, M);
      h = Math.imul(h, M) ^ k;
      l -= 4; i += 4;
    }
    switch (l) {
      case 3: h ^= (str.charCodeAt(i + 2) & 255) << 16; // falls through
      case 2: h ^= (str.charCodeAt(i + 1) & 255) << 8;  // falls through
      case 1: h ^= str.charCodeAt(i) & 255; h = Math.imul(h, M);
    }
    h ^= h >>> 13; h = Math.imul(h, M); h ^= h >>> 15;
    return h >>> 0;
  }

  function rotateKey(e) {
    e = Math.imul(e, M);
    e = Math.imul(e >>> 24 ^ e, M) ^ 114296087;
    e = Math.imul(e >>> 13 ^ e, M);
    return (e >>> 15 ^ e) >>> 0;
  }

  function xorInPlace(u8, key) {
    var k0 = key & 255, k1 = (key >>> 8) & 255, k2 = (key >>> 16) & 255, k3 = (key >>> 24) & 255;
    for (var i = 0; i < u8.length; i++) {
      switch (i & 3) {
        case 0: u8[i] ^= k0; break;
        case 1: u8[i] ^= k1; break;
        case 2: u8[i] ^= k2; break;
        default: u8[i] ^= k3;
      }
    }
    return u8;
  }

  // ------------------------------------------------------------------- LZ4
  function lz4Block(src, outLen) {
    var out = new Uint8Array(outLen), i = 0, j = 0, n = src.length;
    while (i < n) {
      var token = src[i++], lit = token >>> 4, b;
      if (lit === 15) { do { b = src[i++]; lit += b; } while (b === 255 && i < n); }
      for (var x = 0; x < lit; x++) out[j++] = src[i++];
      if (i >= n) break;
      var off = src[i] | (src[i + 1] << 8); i += 2;
      if (!off) throw new Error("lz4: zero offset");
      var ml = token & 15;
      if (ml === 15) { do { b = src[i++]; ml += b; } while (b === 255 && i < n); }
      ml += 4;
      for (x = 0; x < ml; x++, j++) out[j] = out[j - off];
    }
    return j === outLen ? out : out.subarray(0, j);
  }

  // ----------------------------------------------------------- byte utils
  function Reader(u8, pos) { this.u = u8; this.p = pos || 0; this.v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
  Reader.prototype.u8 = function () { return this.u[this.p++]; };
  Reader.prototype.u16 = function () { var r = this.v.getUint16(this.p, true); this.p += 2; return r; };
  Reader.prototype.u32 = function () { var r = this.v.getUint32(this.p, true); this.p += 4; return r; };
  Reader.prototype.i32 = function () { var r = this.v.getInt32(this.p, true); this.p += 4; return r; };
  Reader.prototype.left = function () { return this.u.length - this.p; };
  Reader.prototype.strBytes = function () { // NUL-terminated, returns bytes without NUL
    var s = this.p;
    while (this.p < this.u.length && this.u[this.p] !== 0) this.p++;
    var r = this.u.subarray(s, this.p);
    if (this.p < this.u.length) this.p++;
    return r;
  };

  function Writer() { this.a = []; }
  Writer.prototype.u8 = function (v) { this.a.push(v & 255); return this; };
  Writer.prototype.u32 = function (v) { this.a.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return this; };
  Writer.prototype.bytes = function (b) { for (var i = 0; i < b.length; i++) this.a.push(b[i]); return this; };
  Writer.prototype.out = function () { return new Uint8Array(this.a); };

  var utf8enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  var utf8dec = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  // ------------------------------------------------------------ translator
  /**
   * Stateful protocol translator for one connection.
   * fromServer(u8) -> { toCore: [Uint8Array], toServer: [Uint8Array] }
   * fromCore(u8)   -> { toServer: [Uint8Array] }
   * `endpoint` is endpoints.https from findServer (host + path, no scheme).
   */
  function Translator(endpoint) {
    this.endpoint = endpoint;
    this.inKey = 0;          // decrypt key for server -> client
    this.outKey = 0;         // encrypt key for client -> server
    this.serverKey = 0;      // K from opcode 241, echoed in mouse packets
    this.ready = false;      // 241 received
    this.queue = [];         // core packets waiting for 241
    this.ownIds = [];
    this.namedOwn = {};      // own cell ids that already got our nick
    this.playerId = 0;       // our player id (ext & 0x04 bytes on our cells)
    this.nick = "";
    this.lbNames = {};       // leaderboard id -> name cache
    // Public servers give each player a different colour on each connection: with colorFor set
    // (pid, rgb) -> the colour all connections use, a player's cells get that one, and so does
    // its ejected mass (no player id; matched by this connection's colour for that player).
    this.colorFor = null;
    this.colorMap = {};      // "r,g,b" as this connection sees a player -> the shared colour
    this.border = null;      // [minX, minY, maxX, maxY], as the server sends it
    // Today's server moves the whole map by a random amount per connection (the border is
    // [-7071,-7071,7071,7071] plus an offset). With normalize on, everything goes to the core
    // centred on the map's middle (and the mouse goes back by the same amount), so two
    // connections to one server (multibox) share one frame. Cells before the border are dropped.
    this.normalize = false;
    this.off = null;         // { x, y }: map centre in this connection's coordinates
    // From this connection's frame to the common one (see xfPt). In parties the server only shifts
    // the map, so it comes from the border (centred). On public servers (FFA, Teams, Experimental)
    // it also mirrors it, per connection: a connection with calibrate set waits (its packets go
    // out in its own frame, xf null) until its frame is found by comparing what it sees with what
    // connections already in the common frame see (fitFrames), then setXf.
    this.xf = null;
    this.calibrate = false;
    this.camRaw = null; this.viewRaw = null;
    // modern: the packets go to today's core (not the 2016 one): leaderboard, teams pie, border and
    // the opcodes the 2016 core didn't know go through as they are; nothing is added to our cells.
    this.modern = false;
    this.injectNick = true;
    // (border) -> the frame of this connection from its border (normalize, not calibrate); default:
    // the map's centre at (0, 0)
    this.borderXf = null;
    this.stats = { in: {}, out: {}, dropIn: {}, dropOut: {} };
  }

  // A cell record after its flags: [ext] [rgb] [skin] [name] [player id: u32 when ext & 0x04].
  // Today's core takes the player id (it finds the player's skin by it: without it every cell got
  // the skin of the one playing); the 2016 core didn't. Returns the player id (or 0).
  function skipTail(r, fl) {
    var ext = fl & 0x80 ? r.u8() : 0;
    if (fl & 0x02) r.p += 3;
    if (fl & 0x04) r.strBytes();
    if (fl & 0x08) r.strBytes();
    if (ext & 0x04) return r.u32();
    return 0;
  }
  // shift the x/y of every cell in a 2016-format cell update (in place)
  function shiftCells(u8, dx, dy) {
    var r = new Reader(u8, 1), dv = r.v;
    var eat = r.u16();
    r.p += eat * 8;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      dv.setInt32(r.p, dv.getInt32(r.p, true) + dx, true);
      dv.setInt32(r.p + 4, dv.getInt32(r.p + 4, true) + dy, true);
      r.p += 10;
      var fl = r.u8();
      skipTail(r, fl);
    }
    return u8;
  }

  // A connection's frame -> the common one: X = sx*(a*x + b*y) + tx, Y = sy*(c*x + d*y) + ty, with
  // [a b; c d] one of the 8 flips / quarter turns, (sx, sy) a scale per axis and (tx, ty) the shift.
  // Today's public servers mirror the map per connection (seen: X and Y flipped, or one of them)
  // and stretch it a little (up to ~0.5% per axis: the border isn't 14142 wide there); parties only
  // shift it.
  function xfPt(xf, x, y) { var sx = xf.sx || 1, sy = xf.sy || 1; return [sx * (xf.a * x + xf.b * y) + xf.tx, sy * (xf.c * x + xf.d * y) + xf.ty]; }
  function xfInv(xf, X, Y) { var x = (X - xf.tx) / (xf.sx || 1), y = (Y - xf.ty) / (xf.sy || 1); return [xf.a * x + xf.c * y, xf.b * x + xf.d * y]; }
  function xfRect(xf, r) {
    var p = xfPt(xf, r[0], r[1]), q = xfPt(xf, r[2], r[3]);
    return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
  }
  // the x/y of every cell in a 2016-format cell update into the common frame (in place)
  function xfCells(u8, xf) {
    var r = new Reader(u8, 1), dv = r.v;
    var eat = r.u16();
    r.p += eat * 8;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var q = xfPt(xf, dv.getInt32(r.p, true), dv.getInt32(r.p + 4, true));
      dv.setInt32(r.p, Math.round(q[0]), true);
      dv.setInt32(r.p + 4, Math.round(q[1]), true);
      r.p += 10;
      var fl = r.u8();
      skipTail(r, fl);
    }
    return u8;
  }
  // a core packet from a connection's own frame into the common one, in place (16 cells,
  // 17 camera, 64 border); others are left alone
  function xfPacket(u8, xf) {
    var op = u8[0], dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (op === 16) xfCells(u8, xf);
    else if (op === 17 && u8.length >= 9) {
      var c = xfPt(xf, dv.getFloat32(1, true), dv.getFloat32(5, true));
      dv.setFloat32(1, c[0], true); dv.setFloat32(5, c[1], true);
    } else if (op === 64 && u8.length >= 33) {
      var r = xfRect(xf, [dv.getFloat64(1, true), dv.getFloat64(9, true), dv.getFloat64(17, true), dv.getFloat64(25, true)]);
      dv.setFloat64(1, r[0], true); dv.setFloat64(9, r[1], true); dv.setFloat64(17, r[2], true); dv.setFloat64(25, r[3], true);
    }
    return u8;
  }
  // The frame of a connection from what it sees: food (it doesn't move) seen by it, in its own
  // frame (raw), and by connections in the common frame (known), [{x, y, size}]. For each of the 8
  // orientations, the shifts that bring food of the same size together are counted (25-unit
  // bins): the right orientation puts hundreds in one bin, the others a handful. Taken when the
  // best has at least min matches and three times the next orientation's; the shift is then the
  // mean of those pairs. scale (optional): (a, b, c, d) -> [sx, sy], from the borders' sizes.
  // Returns an xf or null.
  var XF_MATS = [[1, 0, 0, 1], [-1, 0, 0, 1], [1, 0, 0, -1], [-1, 0, 0, -1], [0, 1, 1, 0], [0, -1, 1, 0], [0, 1, -1, 0], [0, -1, -1, 0]];
  function fitFrames(known, raw, min, scale) {
    var bySize = {}, i, k;
    for (i = 0; i < known.length; i++) (bySize[known[i].size] || (bySize[known[i].size] = [])).push(known[i]);
    var best = null, second = 0;
    for (var mi = 0; mi < XF_MATS.length; mi++) {
      var m = XF_MATS[mi], hist = new Map(), top = 0, topX = 0, topY = 0;
      var sc = scale ? scale(m[0], m[1], m[2], m[3]) : [1, 1];
      for (i = 0; i < raw.length; i++) {
        var p = raw[i], px = sc[0] * (m[0] * p.x + m[1] * p.y), py = sc[1] * (m[2] * p.x + m[3] * p.y);
        for (var ds = -1; ds <= 1; ds++) {
          var list = bySize[p.size + ds]; if (!list) continue;
          for (k = 0; k < list.length; k++) {
            var kx = Math.round((list[k].x - px) / 25), ky = Math.round((list[k].y - py) / 25), key = kx * 65536 + ky;
            var n = (hist.get(key) || 0) + 1; hist.set(key, n);
            if (n > top) { top = n; topX = kx; topY = ky; }
          }
        }
      }
      if (!best || top > best.n) { if (best) second = Math.max(second, best.n); best = { mi: mi, n: top, bx: topX, by: topY }; }
      else second = Math.max(second, top);
    }
    if (!best || best.n < (min || 20) || best.n < second * 3) return null;
    // the shift: mean of the pairs in the winning bin
    var bm = XF_MATS[best.mi], bx = best.bx, by = best.by, bs = scale ? scale(bm[0], bm[1], bm[2], bm[3]) : [1, 1];
    var sx = 0, sy = 0, cnt = 0;
    for (i = 0; i < raw.length; i++) {
      var q = raw[i], qx = bs[0] * (bm[0] * q.x + bm[1] * q.y), qy = bs[1] * (bm[2] * q.x + bm[3] * q.y);
      for (var d2 = -1; d2 <= 1; d2++) {
        var l2 = bySize[q.size + d2]; if (!l2) continue;
        for (k = 0; k < l2.length; k++) {
          var dx = l2[k].x - qx, dy = l2[k].y - qy;
          if (Math.abs(dx - bx * 25) <= 25 && Math.abs(dy - by * 25) <= 25) { sx += dx; sy += dy; cnt++; }
        }
      }
    }
    if (!cnt) return null;
    return { a: bm[0], b: bm[1], c: bm[2], d: bm[3], sx: bs[0], sy: bs[1], tx: Math.round(sx / cnt), ty: Math.round(sy / cnt), n: best.n, next: second };
  }

  Translator.prototype.setXf = function (xf) {
    this.xf = xf;
    if (this.camRaw) this.cam = xfPt(xf, this.camRaw[0], this.camRaw[1]);
    if (this.viewRaw) this.view = xfRect(xf, this.viewRaw);
  };
  // the map in the common frame (null until known)
  Translator.prototype.normBorder = function () { return this.border && this.xf ? xfRect(this.xf, this.border) : null; };

  Translator.handshake = function () {
    var a = new Uint8Array(5); a[0] = 254; new DataView(a.buffer).setUint32(1, CFG.protocolVersion, true);
    var b = new Uint8Array(9); b[0] = 255; new DataView(b.buffer).setUint32(1, CFG.clientVersion, true);
    return [a, b];
  };

  Translator.prototype._encrypt = function (u8) {
    var c = new Uint8Array(u8);
    // mouse packets carry the server key; set it here so queued ones get it too
    if (c[0] === 16 && c.length === 13) new DataView(c.buffer).setUint32(9, this.serverKey, true);
    xorInPlace(c, this.outKey);
    this.outKey = rotateKey(this.outKey);
    return c;
  };

  Translator.prototype._count = function (bucket, op) { bucket[op] = (bucket[op] || 0) + 1; };

  // ---- client (core 2016) -> server
  Translator.prototype.fromCore = function (u8) {
    var res = { toServer: [] };
    if (!u8.length) return res;
    var op = u8[0];
    switch (op) {
      case 254: case 255: // our own handshake already went out
      case 227:           // pong: we answer pings ourselves
        this._count(this.stats.dropOut, op);
        return res;
      case 0: { // spawn: 00 nick\0 (UTF-8)
        var body = u8.subarray(1);
        var end = body.indexOf(0); if (end < 0) end = body.length;
        var nb = body.subarray(0, end);
        try { this.nick = utf8dec ? utf8dec.decode(nb) : String.fromCharCode.apply(null, nb); } catch (e) { this.nick = ""; }
        if (this.modern) { u8 = new Uint8Array(u8); break; } // today's core: as it is
        var p = new Uint8Array(nb.length + 2); p.set(nb, 1); // p[0] = 0, last = 0
        u8 = p;
        break;
      }
      case 16: { // mouse: 10 i32 x i32 y u32 key
        if (u8.length < 13) return res;
        u8 = new Uint8Array(u8.subarray(0, 13)); // key filled in by _encrypt
        if (this.normalize && this.xf) { // back to this connection's frame
          var mv = new DataView(u8.buffer);
          var rp = xfInv(this.xf, mv.getInt32(1, true), mv.getInt32(5, true));
          mv.setInt32(1, Math.round(rp[0]), true);
          mv.setInt32(5, Math.round(rp[1]), true);
        }
        break;
      }
      case 1: case 17: case 18: case 19: case 21:
        u8 = new Uint8Array(u8);
        break;
      default:
        if (!this.modern) { this._count(this.stats.dropOut, op); return res; }
        u8 = new Uint8Array(u8); // today's core: whatever it sends, the server understands
    }
    this._count(this.stats.out, op);
    if (!this.ready) { this.queue.push(u8); return res; }
    res.toServer.push(this._encrypt(u8));
    return res;
  };

  // ---- server -> client (core 2016)
  Translator.prototype.fromServer = function (raw) {
    var res = { toCore: [], toServer: [] };
    var u8 = new Uint8Array(raw);
    if (!this.ready) {
      if (u8[0] === 241 && u8.length >= 5) this._onKey(u8, res);
      else this._count(this.stats.dropIn, "pre-key:" + u8[0]);
      return res;
    }
    xorInPlace(u8, this.inKey);
    this._handle(u8, res, true);
    return res;
  };

  Translator.prototype._onKey = function (u8, res) {
    var r = new Reader(u8, 1);
    this.serverKey = r.u32();
    var vb = r.strBytes(), ver = "";
    for (var i = 0; i < vb.length; i++) ver += String.fromCharCode(vb[i]);
    this.serverVersion = ver;
    this.inKey = (this.serverKey ^ CFG.clientVersion) >>> 0;
    this.outKey = murmur2(this.endpoint + ver, 255);
    this.ready = true;
    for (var q = 0; q < this.queue.length; q++) res.toServer.push(this._encrypt(this.queue[q]));
    this.queue = [];
    if (this.onReady) this.onReady(res);
  };

  // Account/app message (opcode 102, protobuf Envelope). Only valid once ready.
  Translator.prototype.sendApp = function (payload) {
    var p = new Uint8Array(payload.length + 1);
    p[0] = 102; p.set(payload, 1);
    this._count(this.stats.out, 102);
    return this._encrypt(p);
  };

  Translator.prototype._handle = function (u8, res, topLevel) {
    var op = u8[0];
    this._count(this.stats.in, op);
    switch (op) {
      case 255: { // LZ4 container
        var size = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(1, true);
        var inner;
        try { inner = lz4Block(u8.subarray(5), size); } catch (e) { this._count(this.stats.dropIn, "lz4err"); return; }
        if (inner.length) this._handle(inner, res, false);
        return;
      }
      case 16: {
        if (this.normalize && !this.xf && !this.calibrate) { this._count(this.stats.dropIn, "16noborder"); return; }
        var cu = this._cells(u8);
        if (this.normalize && this.xf) xfCells(cu, this.xf);
        res.toCore.push(cu);
        return;
      }
      case 18:
        if (topLevel) this.inKey = rotateKey(this.inKey);
        this.ownIds = []; this.namedOwn = {};
        res.toCore.push(new Uint8Array([18]));
        return;
      case 20: this.ownIds = []; this.namedOwn = {}; res.toCore.push(new Uint8Array([20])); return;
      case 32:
        if (u8.length >= 5) this.ownIds.push(new DataView(u8.buffer, u8.byteOffset).getUint32(1, true));
        res.toCore.push(new Uint8Array(u8));
        return;
      case 17: { // camera (spectating): f32 x, f32 y, f32 zoom
        var cam = new Uint8Array(u8);
        if (this.normalize && !this.xf && !this.calibrate) return;
        if (cam.length >= 9) {
          var cd = new DataView(cam.buffer);
          this.camRaw = [cd.getFloat32(1, true), cd.getFloat32(5, true)]; this.camAt = Date.now();
          if (this.normalize && this.xf) {
            var cp = xfPt(this.xf, this.camRaw[0], this.camRaw[1]);
            cd.setFloat32(1, cp[0], true); cd.setFloat32(5, cp[1], true);
            this.cam = cp;
          } else this.cam = this.normalize ? null : this.camRaw.slice();
        }
        res.toCore.push(cam);
        return;
      }
      case 50: res.toCore.push(this.modern ? new Uint8Array(u8) : this._teams(u8)); return;
      case 64: { // border (or, while playing, a view rect we don't need)
        if (u8.length < 33) return;
        var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        var b = [dv.getFloat64(1, true), dv.getFloat64(9, true), dv.getFloat64(17, true), dv.getFloat64(25, true)];
        var w = b[2] - b[0], h = b[3] - b[1];
        var isBorder = !this.border ? (w > 5000 && h > 5000 && Math.abs(w - h) < w * 0.05)
          : (Math.abs(w - (this.border[2] - this.border[0])) < 1 && Math.abs(h - (this.border[3] - this.border[1])) < 1);
        if (!isBorder) {
          // while playing: the part of the map this connection is sent (in our frame); the full
          // map mode leaves those cells to this connection
          this.viewRaw = b; this.viewAt = Date.now();
          this.view = !this.normalize ? b.slice() : this.xf ? xfRect(this.xf, b) : null;
          this._count(this.stats.dropIn, "64view");
          return;
        }
        this.border = b;
        this.off = { x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2) };
        if (this.normalize && !this.xf && !this.calibrate) this.xf = this.borderXf ? this.borderXf(b) : { a: 1, b: 0, c: 0, d: 1, tx: -this.off.x, ty: -this.off.y };
        var bo = new Uint8Array(this.modern ? u8 : u8.subarray(0, 33));
        if (this.normalize && this.xf) xfPacket(bo, this.xf);
        res.toCore.push(bo);
        return;
      }
      case 53: case 54:
        if (this.modern) { this._boardIds(u8); res.toCore.push(new Uint8Array(u8)); return; }
        res.toCore.push(this._leaderboard(u8)); return;
      case 226: { // ping -> pong with same payload
        var pong = new Uint8Array(u8.length); pong.set(u8); pong[0] = 227;
        res.toServer.push(this._encrypt(pong));
        return;
      }
      case 85: case 87:
        this._count(this.stats.dropIn, op);
        if (this.onCaptcha) this.onCaptcha(op);
        if (this.modern) res.toCore.push(new Uint8Array(u8)); // today's core asks for the captcha itself
        return;
      case 102: // account protobuf: handled by the shim, the 2016 UI can't parse today's schema
        if (this.onApp) this.onApp(u8.subarray(1));
        if (this.modern && this.appToCore) res.toCore.push(new Uint8Array(u8));
        return;
      default:
        if (this.modern) { res.toCore.push(new Uint8Array(u8)); return; } // minimap, quests…: today's core knows them
        this._count(this.stats.dropIn, op);
    }
  };

  // Cell update. Two differences with the 2016 core:
  // - it already skips the `ext` byte (flag 0x80) but not the 4 bytes (our
  //   player id) that follow the name when ext & 0x04: they're removed;
  // - today's server never sends our own name (the official client draws it
  //   locally): it's added to our cells, from the nick we spawned with.
  Translator.prototype._cells = function (u8) {
    var r = new Reader(u8, 1);
    var eat = r.u16();
    var needsRewrite = false, cellsStart = r.p + eat * 8, hook = this.onCell;
    var named = this.namedOwn;
    var nick = this.injectNick && this.nick && utf8enc ? utf8enc.encode(this.nick) : null;
    var own = this.ownIds;
    // scan first: most packets need no rewrite
    r.p = cellsStart;
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      r.p += 10;
      var fl = r.u8(), ext = 0, skin = null, name = null;
      if (fl & 0x80) ext = r.u8();
      if (fl & 0x02) r.p += 3;
      if (fl & 0x04) skin = r.strBytes();
      if (fl & 0x08) name = r.strBytes();
      if (ext & 0x04) {
        // the cell's player id: every player's cells carry it (in parties at least), so it's ours
        // only on our own cells; on the others it names that player on the leaderboard
        var pid = new DataView(u8.buffer, u8.byteOffset).getUint32(r.p, true);
        if (!this.modern || (this.colorFor && (fl & 0x02))) needsRewrite = true;
        r.p += 4;
        if (own.indexOf(id) >= 0) this.playerId = pid;
        else if (name && name.length) this.lbNames[pid] = name.slice();
      }
      if (nick && !name && !named[id] && own.indexOf(id) >= 0) needsRewrite = true;
      if (this.colorFor && (fl & 0x22) === 0x22) needsRewrite = true; // ejected mass with its colour
      if (hook && (skin || name)) hook(skin, name);
    }
    if (own.length) this._pruneOwn(u8, eat, r.p);
    if (!needsRewrite) return new Uint8Array(u8);

    var w = new Writer();
    w.bytes(u8.subarray(0, cellsStart));
    r.p = cellsStart;
    while (r.left() >= 4) {
      var start = r.p;
      var cid = r.u32();
      if (!cid) { w.u32(0); break; }
      r.p += 10;
      var flags = r.u8(), ex = 0;
      if (flags & 0x80) ex = r.u8();
      var mid = r.p;                       // rgb + skin start here
      if (flags & 0x02) r.p += 3;
      if (flags & 0x04) r.strBytes();
      var nameStart = r.p;
      if (flags & 0x08) r.strBytes();
      var end = r.p;
      if (ex & 0x04) r.p += 4;
      var isOwn = own.indexOf(cid) >= 0;
      var inject = nick && !(flags & 0x08) && !named[cid] && isOwn;
      if (isOwn && ((flags & 0x08) || inject)) named[cid] = 1;
      w.bytes(u8.subarray(start, start + 14));            // id, x, y, size
      w.u8(inject ? flags | 0x08 : flags);
      if (flags & 0x80) w.u8(this.modern ? ex : ex & ~0x04);
      var rgb = null;
      if (this.colorFor && (flags & 0x02)) {
        var raw = u8[mid] + "," + u8[mid + 1] + "," + u8[mid + 2];
        if (ex & 0x04) {
          var cpid = new DataView(u8.buffer, u8.byteOffset).getUint32(end, true);
          rgb = this.colorFor(cpid, u8.slice(mid, mid + 3));
          this.colorMap[raw] = rgb;
        } else if (flags & 0x20) rgb = this.colorMap[raw] || null;
      }
      if (rgb) { w.bytes(rgb); w.bytes(u8.subarray(mid + 3, nameStart)); } // the shared colour, skin
      else w.bytes(u8.subarray(mid, nameStart));                           // rgb, skin
      if (inject) { w.bytes(nick); w.u8(0); } else w.bytes(u8.subarray(nameStart, end));
      if (this.modern && (ex & 0x04)) w.bytes(u8.subarray(end, end + 4)); // the player id
    }
    w.bytes(u8.subarray(r.p)); // u16 removal count + ids
    return w.out();
  };

  // Own cells that were eaten (merges included) or removed aren't ours any more.
  // The 2016 leaderboard draws an entry in red when its id is one of our live cells.
  // removalPos: right after the cell list's 0 terminator (u16 count, u32 ids).
  Translator.prototype._pruneOwn = function (u8, eat, removalPos) {
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), gone = {}, any = false, i;
    for (i = 0; i < eat; i++) { gone[dv.getUint32(3 + i * 8 + 4, true)] = 1; any = true; }
    if (removalPos + 2 <= u8.length) {
      var n = dv.getUint16(removalPos, true);
      for (i = 0; i < n && removalPos + 2 + i * 4 + 4 <= u8.length; i++) { gone[dv.getUint32(removalPos + 2 + i * 4, true)] = 1; any = true; }
    }
    if (any) this.ownIds = this.ownIds.filter(function (id) { return !gone[id]; });
  };

  // Teams pie. Today: u32 count, then per team f32 share + 3 more bytes.
  // 2016 core: u32 count, then f32 share per team.
  Translator.prototype._teams = function (u8) {
    if (u8.length < 5) return new Uint8Array(u8);
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var n = dv.getUint32(1, true);
    if (n > 64) return new Uint8Array(u8);
    var stride = u8.length === 5 + n * 7 ? 7 : u8.length === 5 + n * 4 ? 4 : 0;
    if (!stride || stride === 4) return new Uint8Array(u8);
    var out = new Uint8Array(5 + n * 4), ov = new DataView(out.buffer);
    out[0] = 50; ov.setUint32(1, n, true);
    for (var i = 0; i < n; i++) ov.setFloat32(5 + i * 4, dv.getFloat32(5 + i * 7, true), true);
    return out;
  };

  // 53 -> 49: u32 count, then (u32 flags, name\0) per entry.
  // The 2016 core keeps that first word as it comes and draws the entry red when bit 0 is set
  // (agario.core: entry & 1): it's a "this is you" flag, not an id. Sending a cell id there made
  // our entry red only when the id happened to be odd.
  // 54 (party servers) is the same list after 2 more bytes (01 00); read from byte 1 they became two
  // empty entries ("An unnamed cell") on top and pushed everyone, our red entry too, two places down.
  Translator.prototype._leaderboard = function (u8) {
    var r = new Reader(u8, u8[0] === 54 ? 3 : 1), entries = [];
    while (r.left() > 0) {
      var fl = r.u8(), name = null, id = 0;
      if (fl & 0x02) name = r.strBytes();
      if (fl & 0x04) { if (r.left() < 4) break; id = r.u32(); }
      // us: flagged 0x08, or (seen on today's servers) just our player id (ext & 0x04 bytes on our cells)
      var me = (fl & 0x08) || (id && this.playerId && id === this.playerId);
      if (me) {
        name = utf8enc ? utf8enc.encode(this.nick) : [];
      } else if (fl & 0x04) {
        if (name) this.lbNames[id] = name; else name = this.lbNames[id];
        // multibox: the other connection's player is us too (its server flags it, this one doesn't)
        if (this.lbOther && this.lbOther(id)) me = true;
      }
      entries.push({ name: name || new Uint8Array(0), me: !!me });
    }
    // today's servers send up to 30 entries; the 2016 board showed 10
    entries = entries.slice(0, 10);
    var w = new Writer().u8(49).u32(entries.length);
    for (var i = 0; i < entries.length; i++) w.u32(entries[i].me ? 1 : 0).bytes(entries[i].name).u8(0);
    return w.out();
  };

  // Today's leaderboard (53, or 54 = 2 more bytes first): [{ name, id, me }]
  function readBoard(u8) {
    var r = new Reader(u8, u8[0] === 54 ? 3 : 1), out = [];
    while (r.left() > 0) {
      var fl = r.u8(), name = null, id = 0;
      if (fl & 0x02) name = r.strBytes();
      if (fl & 0x04) { if (r.left() < 4) break; id = r.u32(); }
      var s = "";
      if (name) { try { s = utf8dec ? utf8dec.decode(name) : String.fromCharCode.apply(null, name); } catch (e) { s = ""; } }
      out.push({ name: s, id: id, me: !!(fl & 0x08) });
    }
    return out;
  }
  Translator.prototype._boardIds = function (u8) {
    try { this.board = readBoard(u8); this.boardAt = Date.now(); } catch (e) { this.board = null; }
  };

  // -------------------------------------------------------------- protobuf
  // Minimal protobuf codec for the account messages (opcode 102).
  // encode: fields = [[num, "v"|"s"|"b"|"m", value], ...]  ("m" value = nested fields)
  function pbVarint(out, v) {
    v = Number(v);
    if (v < 0) { // negative int32: 10-byte two's complement
      var lo = v >>> 0, k;
      for (k = 0; k < 4; k++) { out.push((lo & 127) | 128); lo >>>= 7; }
      out.push((lo & 15) | 0x70 | 128);
      for (k = 0; k < 4; k++) out.push(255);
      out.push(1);
      return;
    }
    while (v > 127) { out.push((v % 128) | 128); v = Math.floor(v / 128); }
    out.push(v);
  }
  function pbEncode(fields) {
    var out = [];
    for (var i = 0; i < fields.length; i++) {
      var num = fields[i][0], t = fields[i][1], v = fields[i][2];
      if (v === null || v === undefined) continue;
      if (t === "v") { pbVarint(out, num * 8); pbVarint(out, v); continue; }
      var b = t === "s" ? (utf8enc ? utf8enc.encode(String(v)) : []) : t === "m" ? pbEncode(v) : v;
      pbVarint(out, num * 8 + 2); pbVarint(out, b.length);
      for (var j = 0; j < b.length; j++) out.push(b[j]);
    }
    return new Uint8Array(out);
  }
  // decode: { num: [value, ...] }, varints as Number, length-delimited as Uint8Array
  function pbDecode(u8) {
    var res = {}, p = 0, n = u8.length;
    function varint() {
      var v = 0, mul = 1, b;
      do { if (p >= n) throw new Error("pb: truncated varint"); b = u8[p++]; v += (b & 127) * mul; mul *= 128; } while (b & 128);
      return v;
    }
    while (p < n) {
      var tag = varint(), num = Math.floor(tag / 8), wt = tag & 7, val;
      if (wt === 0) val = varint();
      else if (wt === 2) { var len = varint(); if (p + len > n) throw new Error("pb: truncated field"); val = u8.subarray(p, p + len); p += len; }
      else if (wt === 1) { val = u8.subarray(p, p + 8); p += 8; }
      else if (wt === 5) { val = u8.subarray(p, p + 4); p += 4; }
      else throw new Error("pb: wire type " + wt);
      (res[num] = res[num] || []).push(val);
    }
    return res;
  }
  function pbStr(b) { return b ? (utf8dec ? utf8dec.decode(b) : "") : ""; }

  // Account protocol (today's schema, see PROTOCOL.md).
  var Account = {
    VERSION: "3.11.29",
    REALM: { facebook: 2, google: 4 },
    // Envelope{1 contentType=1, 2 Req{1 type, <type> payload}}
    envelope: function (type, payloadFields) {
      return pbEncode([[1, "v", 1], [2, "m", [[1, "v", type], [type, "m", payloadFields]]]]);
    },
    loginRequest: function (provider, token) {
      return Account.envelope(10, [
        [1, "v", Account.REALM[provider]],
        [2, "m", [[1, "v", 5], [2, "s", Account.VERSION], [3, "v", 0], [4, "v", 0]]],
        [3, "m", [[1, "s", token]]]
      ]);
    },
    pong: function (pingId) { return Account.envelope(31, [[1, "v", pingId]]); },
    // -> { type, req } where req is the decoded Req; compressed envelopes need inflate (async in browsers)
    openEnvelope: function (u8, inflate) {
      var env = pbDecode(u8);
      if (env[2]) return Promise.resolve(pbDecode(env[2][0]));
      if (env[3] && inflate) return inflate(env[3][0]).then(pbDecode);
      return Promise.resolve(null);
    },
    parseLoginResponse: function (req) {
      var lr = req[11] && pbDecode(req[11][0]);
      if (!lr || !lr[7]) return null;
      var ui = pbDecode(lr[7][0]);
      var realm = ui[8] ? pbDecode(ui[8][0]) : {};
      var wallet = {}, skin = null, boosts = [], timed = {};
      (lr[9] || []).forEach(function (b) { var w = Account.walletItem(b); if (w.productId) wallet[w.productId] = w.amount; });
      (lr[10] || []).forEach(function (b) {
        var s = pbDecode(b);
        if (s[2] && s[2][0] === 1) skin = pbStr(s[3] && s[3][0]); // key 1 = selected skin
      });
      (lr[11] || []).forEach(function (b) { boosts.push(Account.boostItem(b)); });
      (lr[12] || []).forEach(function (b) { var t = Account.timedEvent(b); timed[t.eventId] = t.seconds; });
      return {
        userId: pbStr(ui[1] && ui[1][0]),
        name: pbStr(ui[2] && ui[2][0]),
        xp: ui[3] ? ui[3][0] : 0,
        level: ui[4] ? ui[4][0] : 1,
        avatar: pbStr(realm[3] && realm[3][0]),
        wallet: wallet, skin: skin, boosts: boosts, timed: timed,
        stats: lr[8] ? Account.userStats(lr[8][0]) : null
      };
    },
    // User_wallet_item{1 type, 2 productId, 3 amount}
    walletItem: function (b) { var w = pbDecode(b); return { productId: pbStr(w[2] && w[2][0]), amount: w[3] ? w[3][0] : 0 }; },
    // User_boost_item{1 productId, 2 expiresInSeconds}
    boostItem: function (b) { var w = pbDecode(b); return { productId: pbStr(w[1] && w[1][0]), seconds: w[2] ? w[2][0] : 0 }; },
    // User_timed_event{1 eventId, 2 nextAvailableInSeconds}
    timedEvent: function (b) { var w = pbDecode(b); return { eventId: pbStr(w[1] && w[1][0]), seconds: w[2] ? w[2][0] : 0 }; },
    userStats: function (b) {
      var s = pbDecode(b), g = function (n) { return s[n] ? s[n][0] : 0; };
      return { gamesPlayed: g(1), massConsumed: g(2), allTimeScore: g(3), highestMass: g(4), longestTimeAlive: g(5), mostCellsEaten: g(6) };
    },
    // Wallet_updates{2 repeated Product_update{2 User_wallet_item}} -> [{productId, amount}]
    walletUpdates: function (b) {
      return (pbDecode(b)[2] || []).map(function (pu) { var p = pbDecode(pu); return p[2] ? Account.walletItem(p[2][0]) : null; })
        .filter(function (x) { return x && x.productId; });
    },
    equipSkin: function (productId) { // Update_user_settings_request{1 User_setting{1 type string, 2 key 1, 3 value}}
      return Account.envelope(80, [[1, "m", [[1, "v", 1], [2, "v", 1], [3, "s", productId]]]]);
    },
    claimTimed: function (eventId) { return Account.envelope(110, [[1, "s", eventId]]); },
    activateBoost: function (productId) { return Account.envelope(112, [[1, "s", productId]]); }
  };

  // ------------------------------------------------------- findServer body
  // Bouncer request: 1 regionInfo{1 region, 2 gamemode}, 3 getToken{1 token}
  function bouncerBody(region, mode, partyToken) {
    var f = [[1, "m", [[1, "s", region], [2, "s", mode]]]];
    if (partyToken) f.push([3, "m", [[1, "s", partyToken]]]);
    return pbEncode(f);
  }
  function findServerBody(region, mode) { return bouncerBody(region, mode); }

  // 2016 MC sends region+mode glued together, e.g. "EU-London" or "EU-London:teams"
  function splitRegionMode(q) {
    q = String(q || "");
    var i = q.indexOf(":");
    var region = i < 0 ? q : q.slice(0, i), mode = i < 0 ? "" : q.slice(i);
    if (!mode || mode === ":") mode = ":ffa";
    return { region: region || "EU-London", mode: mode };
  }

  // Skin registry: maps the skin strings servers send to image URLs from today's config.
  function SkinBook() { this.byName = {}; this.free = {}; this.byProduct = {}; }
  // Today's config writes colours as 0xRRGGBBAA; the 2016 core takes 0xRRGGBB.
  function skinColor(s) {
    var h = String(s || "").replace(/^0x|^#/i, "");
    var v = parseInt(h, 16) || 0;
    return h.length === 8 ? v >>> 8 : v;
  }
  // config: parsed GameConfiguration.json (gameConfig), base: ".../live/v15/" , manifest: {image -> base id}
  SkinBook.prototype.load = function (config, base, manifest, cid) {
    var url = function (img) { return base + (manifest[img] || cid) + "/" + img; };
    var eq = config["Gameplay - Equippable Skins"] || [];
    // animated skins: the spine file of their idle animation; its .png holds the frames, stage 1
    // first (at 0,0, 512x512, in every one of today's 64 files)
    var spineFile = {};
    (config["Visual - Prod. Spine Animations"] || []).forEach(function (a) {
      if (a && a.action === "idle" && a.productId && a.spineFileName && !spineFile[a.productId]) spineFile[a.productId] = a.spineFileName;
    });
    for (var i = 0; i < eq.length; i++) {
      var s = eq[i];
      if (!s.productId || s.productId === "skin_empty") continue;
      var spine = !s.image || s.image === "uses_spine";
      this.byProduct[s.productId] = { url: spine ? null : url(s.image), color: skinColor(s.cellColor), spine: spine,
        spinePng: spine && spineFile[s.productId] ? url(spineFile[s.productId] + ".png") : null };
      if (spine) continue;
      var reg = s.productId.indexOf("skin_") === 0 ? "%" + s.productId.slice(5) : s.productId;
      this.byName[reg] = { url: url(s.image), color: skinColor(s.cellColor) };
    }
    var fr = config["Gameplay - Free Skins"] || [];
    for (var k = 0; k < fr.length; k++) {
      if (!fr[k].id || !fr[k].image) continue;
      this.free[String(fr[k].id).toLowerCase()] = { url: url(fr[k].image), showName: fr[k].showName !== "NO" };
    }
  };

  // World: what one connection's 2016 core would know, built from the packets the translator
  // produces for the core (2016 format). Multibox uses it to hand the core the other
  // connection's world in one go when switching cells (the core only gets full cell data -
  // colour, skin, name - the first time it sees a cell).
  function World() { this.reset(); this.border = null; this.board = null; this.teams = null; this.tick = 0; }
  World.prototype.reset = function () { this.cells = {}; };
  World.prototype.apply = function (u8) {
    var op = u8[0];
    if (op === 18) { this.reset(); return; }
    if (op === 64) { this.border = new Uint8Array(u8); return; }
    if (op === 49) { this.board = new Uint8Array(u8); return; }
    if (op === 50) { this.teams = new Uint8Array(u8); return; }
    if (op !== 16) return;
    var tick = ++this.tick; // c.t: the last update a cell was in (findGhosts spots frozen ones)
    var r = new Reader(u8, 1), dv = r.v, cells = this.cells;
    var eat = r.u16();
    for (var i = 0; i < eat; i++) { r.p += 4; delete cells[r.u32()]; }
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var c = cells[id] || (cells[id] = { flags: 0, rgb: null, skin: null, name: null });
      // the two updates before this one (multibox matches cells across connections by tick)
      c.ppx = c.px; c.ppy = c.py; c.px = c.x; c.py = c.y; c.t = tick;
      c.x = dv.getInt32(r.p, true); c.y = dv.getInt32(r.p + 4, true); c.size = dv.getUint16(r.p + 8, true);
      r.p += 10;
      var fl = r.u8(), ext = fl & 0x80 ? r.u8() : 0;
      c.flags = fl & 0x31; // virus, agitated, ejected mass
      if (fl & 0x02) { c.rgb = u8.slice(r.p, r.p + 3); r.p += 3; }
      if (fl & 0x04) c.skin = r.strBytes().slice();
      if (fl & 0x08) c.name = r.strBytes().slice();
      if (ext & 0x04) c.pid = r.u32();
      c.ext = ext & ~0x04; // its other ext bits (0x01 on some food: no bytes of its own), given back as they came
    }
    if (r.left() >= 2) {
      var n = r.u16();
      for (var k = 0; k < n && r.left() >= 4; k++) delete cells[r.u32()];
    }
  };
  // packets that rebuild this world in a core that was just cleared (op 18): border, every
  // cell with its colour/skin/name, then our cells (32), leaderboard / teams pie
  World.prototype.snapshot = function (ownIds) {
    var out = [];
    if (this.border) out.push(new Uint8Array(this.border));
    var w = new Writer().u8(16).u8(0).u8(0), cells = this.cells;
    for (var id in cells) {
      cellRecord(w, +id, cells[id], true);
    }
    w.u32(0).u8(0).u8(0);
    out.push(w.out());
    (ownIds || []).forEach(function (oid) { if (cells[oid]) out.push(new Writer().u8(32).u32(oid).out()); });
    if (this.board) out.push(new Uint8Array(this.board));
    if (this.teams) out.push(new Uint8Array(this.teams));
    return out;
  };
  // a cell record (2016 layout plus the player id): full (colour, skin, name) or position/size only
  function cellRecord(w, id, c, full) {
    var ext = full ? ((c.ext || 0) & ~0x04) | (c.pid ? 0x04 : 0) : 0;
    var fl = (c.flags || 0) | (full ? 0x02 | (c.skin && c.skin.length ? 0x04 : 0) | (c.name && c.name.length ? 0x08 : 0) : 0) | (ext ? 0x80 : 0);
    w.u32(id).u32(c.x | 0).u32(c.y | 0).u8(c.size & 255).u8((c.size >> 8) & 255).u8(fl);
    if (!full) return w;
    if (ext) w.u8(ext);
    w.bytes(c.rgb || [128, 128, 128]);
    if (fl & 0x04) w.bytes(c.skin).u8(0);
    if (fl & 0x08) w.bytes(c.name).u8(0);
    if (ext & 0x04) w.u32(c.pid);
    return w;
  }
  // where our cells are (average weighted by size), to keep an idle cell still
  World.prototype.center = function (ownIds) {
    var sx = 0, sy = 0, sw = 0;
    for (var i = 0; i < ownIds.length; i++) {
      var c = this.cells[ownIds[i]]; if (!c) continue;
      sx += c.x * c.size; sy += c.y * c.size; sw += c.size;
    }
    return sw ? { x: Math.round(sx / sw), y: Math.round(sy / sw) } : null;
  };

  // Multibox view: both connections' cell updates go to the one 2016 core. Every cell is shown from
  // one connection only (its "owner"): our cells from the connection they belong to, other cells
  // from whichever connection saw them first, until it stops seeing them. With both sending the
  // same cell at their own moments, the core got positions from two clocks: cells jumped back and
  // forth and the mouse felt off. A cell update (2016 format, already applied to worlds[idx]) is
  // rewritten so that:
  // - updates of cells another connection owns are dropped;
  // - a cell the core doesn't know yet goes with its colour/skin/name (from either world: the
  //   server only sends those once per connection);
  // - a cell one connection stops seeing stays while the other connection still sees it.
  // - a cell that died (eaten, or one of ours removed) never goes back to the core: op 32 puts ids on
  //   the core's own-id list for good (until op 20/18), so a late update from the other connection,
  //   or one held back on this one, brought an eaten piece of ours back as ours, frozen, pulling
  //   the camera.
  // known (id -> 1): what the core has; owner (id -> connection): both are updated here.
  // opts (optional): { dead: id -> 1, ownEver: id -> 1 (ids the core got in op 32) }.
  function mergeForCore(u8, idx, worlds, owns, known, owner, opts) {
    var r = new Reader(u8, 1), w = new Writer().u8(16), i, other = worlds[1 - idx];
    var dead = opts && opts.dead, ownEver = (opts && opts.ownEver) || {};
    function ownerOf(id) {
      if (owns[idx] && owns[idx].indexOf(id) >= 0) return (owner[id] = idx);
      if (owns[1 - idx] && owns[1 - idx].indexOf(id) >= 0) return (owner[id] = 1 - idx);
      var o = owner[id];
      if (o === undefined || !worlds[o] || !worlds[o].cells[id]) o = owner[id] = idx;
      return o;
    }
    var eat = r.u16();
    w.u8(eat & 255).u8(eat >> 8);
    for (i = 0; i < eat; i++) {
      var eater = r.u32(), eaten = r.u32();
      w.u32(eater).u32(eaten);
      delete known[eaten]; delete owner[eaten];
      if (dead) dead[eaten] = 1;
    }
    while (r.left() >= 4) {
      var start = r.p, id = r.u32();
      if (!id) break;
      r.p += 10;
      var fl = r.u8();
      var extAt = r.p, recPid = skipTail(r, fl), recExt = fl & 0x80 ? u8[extAt] & ~0x04 : 0;
      var mine = ownerOf(id) === idx;
      if (known[id]) { if (mine) w.bytes(u8.subarray(start, r.p)); continue; }
      if (dead && dead[id]) continue; // gone: not back
      var a = worlds[idx].cells[id] || {}, b = (other && other.cells[id]) || {};
      var rgb = a.rgb || b.rgb, skin = a.skin || b.skin, name = a.name || b.name, pid = recPid || a.pid || b.pid;
      var ext = (recExt || a.ext || b.ext || 0) | (pid ? 0x04 : 0);
      var nf = (fl & 0x31) | 0x02 | (skin && skin.length ? 0x04 : 0) | (name && name.length ? 0x08 : 0) | (ext ? 0x80 : 0);
      w.bytes(u8.subarray(start, start + 14)).u8(nf);
      if (ext) w.u8(ext);
      w.bytes(rgb || [128, 128, 128]);
      if (nf & 0x04) w.bytes(skin).u8(0);
      if (nf & 0x08) w.bytes(name).u8(0);
      if (pid) w.u32(pid);
      known[id] = 1;
    }
    w.u32(0);
    var keep = [];
    if (r.left() >= 2) {
      var n = r.u16();
      for (i = 0; i < n && r.left() >= 4; i++) {
        var rid = r.u32();
        if (other && other.cells[rid]) { if (owner[rid] === idx) owner[rid] = 1 - idx; continue; } // still seen
        keep.push(rid); delete known[rid]; delete owner[rid];
        if (dead && ownEver[rid]) dead[rid] = 1;
      }
    }
    w.u8(keep.length & 255).u8(keep.length >> 8);
    keep.forEach(function (k) { w.u32(k); });
    return w.out();
  }

  // How far a cell seen at (x, y) is from cell o of the other connection's World, taken at the same
  // server tick. Both connections get the same ticks a few ms apart, so the other one may be one or
  // two updates ahead (compare with where o was) or one behind (compare with where o is heading).
  // The same cell at the same tick is ~3 units off; a different one, even the other half of a
  // split, is a diameter away. A fast cell compared at different ticks is 100-200 off.
  function tickDistance(o, x, y) {
    var d = Math.abs(o.x - x) + Math.abs(o.y - y);
    if (o.px !== undefined) {
      d = Math.min(d, Math.abs(o.px - x) + Math.abs(o.py - y),
        Math.abs(2 * o.x - o.px - x) + Math.abs(2 * o.y - o.py - y));
      if (o.ppx !== undefined) d = Math.min(d, Math.abs(o.ppx - x) + Math.abs(o.ppy - y));
    }
    return d;
  }
  function sameKind(a, b) {
    return (a.flags & 0x31) === (b.flags & 0x31) && Math.abs(a.size - b.size) <= 1 + a.size * 0.03;
  }

  // Multibox ids: each connection also numbers the cells its own way (the same virus is
  // 2131856813 on one and 1957264192 on the other). A cell one connection sees for the first time
  // takes the id the other connection already shows it under (same place, same size), so the core
  // gets one cell, not two on top of each other. me: { alias: local id -> core id, claimed: core
  // id -> local id }; other: the other connection's World (core ids). Rewrites 16 and 32 in place.
  // A cell that still misses (usually a split, before the other connection has it) is merged later
  // by dedupeBoxes.
  function aliasIds(u8, me, other) {
    var op = u8[0], dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var alias = me.alias, claimed = me.claimed;
    function forget(local) { var c = alias[local]; if (c !== undefined) { delete alias[local]; if (claimed[c] === local) delete claimed[c]; } }
    function core(local, x, y, size, flags) {
      var c = alias[local];
      if (c !== undefined) return c;
      c = local;
      if (other && x !== undefined) {
        // strict (same tick): a looser limit matched small split pieces with the other half; one id
        // then stood for two cells and a ghost stayed behind. What misses here dedupeBoxes merges.
        var best = -1, bestD = 6 + size * 0.02, cells = other.cells, me0 = { flags: flags, size: size };
        for (var id in cells) {
          var o = cells[id];
          if (claimed[id] !== undefined || !sameKind(me0, o)) continue;
          var d = tickDistance(o, x, y);
          if (d <= bestD) { bestD = d; best = +id; }
        }
        if (best >= 0) c = best;
      }
      if (claimed[c] !== undefined) c = local; // already one of ours under that id
      alias[local] = c; claimed[c] = local;
      return c;
    }
    function put(pos, v) { dv.setUint32(pos, v >>> 0, true); }
    if (op === 32) { if (u8.length >= 5) put(1, core(dv.getUint32(1, true))); return u8; }
    if (op === 18) { me.alias = {}; me.claimed = {}; return u8; }
    if (op !== 16) return u8;
    var r = new Reader(u8, 1), i, eaten = [];
    var eat = r.u16();
    for (i = 0; i < eat; i++) {
      put(r.p, core(dv.getUint32(r.p, true))); r.p += 4;
      var e = dv.getUint32(r.p, true); put(r.p, core(e)); eaten.push(e); r.p += 4;
    }
    while (r.left() >= 4) {
      var at = r.p, id = r.u32(); if (!id) break;
      put(at, core(id, dv.getInt32(r.p, true), dv.getInt32(r.p + 4, true), dv.getUint16(r.p + 8, true), u8[r.p + 10]));
      r.p += 10;
      var fl = r.u8();
      skipTail(r, fl);
    }
    if (r.left() >= 2) {
      var n = r.u16();
      for (i = 0; i < n && r.left() >= 4; i++) { var rid = dv.getUint32(r.p, true); put(r.p, core(rid)); eaten.push(rid); r.p += 4; }
    }
    eaten.forEach(forget);
    return u8;
  }

  // Multibox: cells both connections show under different ids. A fast cell (a split) can miss its
  // match on first sight; the core then had two cells on top of each other and the 2016 jelly
  // physics squashed them ("bitten" cells after a split). Pairs are looked for among the cells only
  // one world has under that id, compared at the same tick (tight: ~3 units apart is the same cell),
  // and only when each is the other's closest. Of a pair, the id kept is:
  // - an own cell's: the core's camera and alive state follow the ids it got in op 32, so those are
  //   never removed (v0.9.3 removed them: camera broken, cells gone);
  // - else one the core already shows (so nothing on screen disappears);
  // - else the first connection's.
  // The connection whose id goes has its local id pointed at the kept one and its world entry
  // moved; its next updates then come under the kept id (and mergeForCore leaves them to the
  // cell's owner). A pair whose kept id the core doesn't show yet waits for the next update.
  // boxes: [{ ids, world, own() }, ...]; known: core id -> 1. Returns the ids to remove from the core.
  function dedupeBoxes(boxes, known) {
    var a = boxes[0], b = boxes[1];
    if (!a || !b) return [];
    var wa = a.world.cells, wb = b.world.cells, sa = [], sb = [], id;
    for (id in wa) if (!wb[id]) sa.push(+id);
    for (id in wb) if (!wa[id]) sb.push(+id);
    if (!sa.length || !sb.length) return [];
    function dist(p, q) { return Math.min(tickDistance(p, q.x, q.y), tickDistance(q, p.x, p.y)); }
    function closest(list, cells, c) {
      var best = -1, bestD = Infinity;
      for (var i = 0; i < list.length; i++) {
        var o = cells[list[i]];
        if (!o || !sameKind(c, o)) continue;
        var d = dist(c, o);
        if (d < bestD) { bestD = d; best = list[i]; }
      }
      return { id: best, d: bestD };
    }
    function rename(box, from, to) {
      var ids = box.ids, local = ids.claimed[from];
      if (local === undefined) local = from;
      ids.alias[local] = to; delete ids.claimed[from]; ids.claimed[to] = local;
      var c = box.world.cells[from];
      delete box.world.cells[from];
      if (c) box.world.cells[to] = c;
    }
    var ownA = a.own(), ownB = b.own(), drops = [];
    for (var i = 0; i < sa.length; i++) {
      var ia = sa[i], ca = wa[ia];
      var m = closest(sb, wb, ca);
      if (m.id < 0 || m.d > 6 + ca.size * 0.02) continue;
      if (closest(sa, wa, wb[m.id]).id !== ia) continue; // not each other's closest
      var ib = m.id, aOwn = ownA.indexOf(ia) >= 0, bOwn = ownB.indexOf(ib) >= 0;
      if (aOwn && bOwn) continue;
      var keepA = aOwn || (!bOwn && (!!known[ia] || !known[ib]));
      var keep = keepA ? ia : ib, drop = keepA ? ib : ia;
      if (!known[keep] && known[drop]) continue; // the kept one isn't on screen yet
      if (keepA) rename(b, ib, ia); else rename(a, ia, ib);
      sb.splice(sb.indexOf(ib), 1);
      drops.push(drop);
    }
    return drops;
  }

  // Multibox safety net for the camera: the core centres on the cells it got in op 32 until it's
  // told they're gone. An id it has as ours that is no longer ours on either connection, or that no
  // connection shows any more, gets no updates: it stays frozen where it was and drags the camera
  // (a small leftover of a split). After a second like that it's removed from the core.
  // Also frozen: one of our pieces (not a connection's biggest cell) that hasn't been in an update
  // for 50 ticks (2 s) while that connection's other cells were in the last 5: the server no longer
  // has it, even if a removal got lost somewhere. Removed right away.
  // coreOwn: id -> 1 (what the core has as ours); since: id -> when it was first seen orphaned;
  // why (optional): id -> reason, for the log. Returns the ids to remove (and forgets them in coreOwn).
  function findGhosts(coreOwn, since, boxes, now, why) {
    var own = {}, seen = {}, frozen = {}, out = [], id;
    why = why || {};
    boxes.forEach(function (b) {
      if (!b) return;
      var mine = b.own(), cells = b.world.cells, newest = -1, biggest = null;
      mine.forEach(function (o) {
        own[o] = 1;
        var c = cells[o];
        if (!c) return;
        if (c.t > newest) newest = c.t;
        if (!biggest || c.size > biggest.size) biggest = c;
      });
      for (var c in cells) seen[c] = 1;
      if (newest >= 0 && b.world.tick - newest <= 5) mine.forEach(function (o) {
        var c = cells[o];
        if (c && c !== biggest && c.t !== undefined && newest - c.t >= 50) frozen[o] = 1;
      });
    });
    for (id in coreOwn) {
      if (frozen[id]) { why[id] = "frozen"; out.push(+id); delete since[id]; delete coreOwn[id]; continue; }
      if (own[id] && seen[id]) { delete since[id]; continue; }
      if (since[id] === undefined) { since[id] = now; continue; }
      if (now - since[id] >= 1000) { why[id] = own[id] ? "not shown" : "not ours"; out.push(+id); delete since[id]; delete coreOwn[id]; }
    }
    for (id in since) if (!coreOwn[id]) delete since[id];
    return out;
  }
  // ids a cell update takes away (eaten, then the removal list)
  function cellsGone(u8) {
    var r = new Reader(u8, 1), out = [], i;
    var eat = r.u16();
    for (i = 0; i < eat; i++) { r.p += 4; out.push(r.u32()); }
    while (r.left() >= 4) {
      if (!r.u32()) break;
      r.p += 10;
      var fl = r.u8();
      skipTail(r, fl);
    }
    if (r.left() >= 2) { var n = r.u16(); for (i = 0; i < n && r.left() >= 4; i++) out.push(r.u32()); }
    return out;
  }
  // a cell update for the core: { cells: [{id, x, y}], gone: [ids eaten or removed] }
  function cellUpdates(u8) {
    var r = new Reader(u8, 1), cells = [], gone = [], i;
    var eat = r.u16();
    for (i = 0; i < eat; i++) { r.p += 4; gone.push(r.u32()); }
    while (r.left() >= 4) {
      var id = r.u32(); if (!id) break;
      var x = r.i32(), y = r.i32(); r.p += 2;
      var fl = r.u8(), rgb = null, ext = fl & 0x80 ? r.u8() : 0;
      if (fl & 0x02) { rgb = u8.slice(r.p, r.p + 3); r.p += 3; }
      if (fl & 0x04) r.strBytes();
      if (fl & 0x08) r.strBytes();
      if (ext & 0x04) r.p += 4;
      cells.push({ id: id, x: x, y: y, rgb: rgb });
    }
    if (r.left() >= 2) { var n = r.u16(); for (i = 0; i < n && r.left() >= 4; i++) gone.push(r.u32()); }
    return { cells: cells, gone: gone };
  }
  // Stuck pieces: what the core holds as ours (track: id -> {x, y, changed}, the last place sent and
  // when it last moved), grouped by connection (groups: [[ids]]). A piece that hasn't moved for 1 s
  // while another of the same connection moved in the last 200 ms is stuck: the server no longer
  // has it, whatever got lost on the way (a cell that stops with the rest of its connection, at the
  // mouse, is left alone). Returns the ids.
  function stuckOwn(track, groups, now) {
    var out = [];
    groups.forEach(function (ids) {
      var moving = false, i;
      for (i = 0; i < ids.length; i++) { var t = track[ids[i]]; if (t && now - t.changed < 200) { moving = true; break; } }
      if (!moving) return;
      for (i = 0; i < ids.length; i++) { var s = track[ids[i]]; if (s && !s.muted && now - s.changed >= 1000) out.push(ids[i]); }
    });
    return out;
  }

  // ---------------------------------------------------------- core link
  // Today's core (agario.core.wasm) does its own crypto, with the same scheme as the server's other
  // clients (PROTOCOL.md): it sends FE/FF in the clear, waits for 241 <u32 K> <version>\0, then
  // decrypts what it gets with K ^ 31129 and encrypts what it sends with murmur2(url + version, 255),
  // the key rotating after every packet, and puts K at the end of its mouse packets. CoreLink plays
  // the server for it with a K of our own, so we can hand it any packet we like (the merged cells
  // of two connections). url: what the core dialled; its key is murmur2 of that url without
  // "wss://" (checked live: host + path); with a query (?party_id=) both spellings are tried on the
  // first packet and the one that decrypts to a mouse packet carrying K (or a known opcode) is kept.
  var CORE_OPS = { 0: 1, 1: 1, 16: 1, 17: 1, 18: 1, 19: 1, 20: 1, 21: 1, 22: 1, 23: 1, 24: 1, 25: 1, 26: 1, 102: 1, 227: 1 };
  function CoreLink(url, key) {
    this.url = String(url || "");
    this.K = (key === undefined ? (Math.random() * 4294967296) : key) >>> 0;
    this.ver = null; this.inKey = 0; this.outKey = null; this.cands = []; this.ready = false;
    this.which = null; // the url spelling that matched
  }
  // extra: more spellings to try (the page adds MC.getHost(): the core keys on the host the site's UI
  // stored, which is the url it was given unless something else called core.connect)
  CoreLink.prototype.hello = function (ver, extra) {
    this.ver = String(ver || "");
    this.inKey = (this.K ^ CFG.clientVersion) >>> 0;
    var bare = this.url.replace(/^wss?:\/\//, ""), noQuery = bare.replace(/\?.*$/, ""), seen = {}, self = this;
    [bare, noQuery].concat((extra || []).map(function (x) { return String(x || "").replace(/^wss?:\/\//, ""); })).forEach(function (u) { if (u && !seen[u]) { seen[u] = 1; self.cands.push({ u: u, key: murmur2(u + self.ver, 255) }); } });
    this.ready = true;
    var w = new Writer().u8(241).u32(this.K);
    for (var i = 0; i < this.ver.length; i++) w.u8(this.ver.charCodeAt(i));
    return w.u8(0).out();
  };
  // a packet for the core (plain -> encrypted). No rotation: the server-side key only turns on a
  // top-level 18, which we never send (a reset goes as a removal of every cell, see the page code).
  CoreLink.prototype.toCore = function (u8) { return xorInPlace(new Uint8Array(u8), this.inKey); };
  // what the core sent -> plain, or null for its handshake (FE/FF, before our 241)
  CoreLink.prototype.fromCore = function (raw) {
    var u8 = new Uint8Array(raw instanceof ArrayBuffer ? raw : raw.buffer ? raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) : raw);
    if (!this.ready) return null;
    if (this.outKey === null) {
      var pick = null, i, d;
      for (i = 0; i < this.cands.length && !pick; i++) {
        d = xorInPlace(new Uint8Array(u8), this.cands[i].key);
        if (d[0] === 16 && d.length === 13 && new DataView(d.buffer).getUint32(9, true) === this.K) pick = this.cands[i];
      }
      for (i = 0; i < this.cands.length && !pick; i++) {
        d = xorInPlace(new Uint8Array(u8), this.cands[i].key);
        if (CORE_OPS[d[0]]) pick = this.cands[i];
      }
      pick = pick || this.cands[0];
      this.which = pick.u; this.outKey = pick.key;
    }
    xorInPlace(u8, this.outKey);
    this.outKey = rotateKey(this.outKey);
    return u8;
  };
  // the other side, for tests: what the core would do with our 241 (encrypts like it, decrypts our packets)
  function FakeCore(url) { this.url = url; this.inKey = 0; this.outKey = 0; this.K = 0; }
  FakeCore.prototype.on241 = function (p) {
    var r = new Reader(p, 1); this.K = r.u32();
    var vb = r.strBytes(), ver = ""; for (var i = 0; i < vb.length; i++) ver += String.fromCharCode(vb[i]);
    this.inKey = (this.K ^ CFG.clientVersion) >>> 0;
    this.outKey = murmur2(this.url.replace(/^wss?:\/\//, "") + ver, 255);
  };
  FakeCore.prototype.send = function (u8) {
    var c = new Uint8Array(u8);
    if (c[0] === 16 && c.length === 13) new DataView(c.buffer).setUint32(9, this.K, true);
    xorInPlace(c, this.outKey); this.outKey = rotateKey(this.outKey);
    return c;
  };
  FakeCore.prototype.recv = function (u8) { return xorInPlace(new Uint8Array(u8), this.inKey); };

  // a cell update that takes ids off the core (as removals)
  function removalPacket(ids) {
    var w = new Writer().u8(16).u8(0).u8(0).u32(0).u8(ids.length & 255).u8((ids.length >> 8) & 255);
    ids.forEach(function (g) { w.u32(g); });
    return w.out();
  }

  var api = {
    CFG: CFG, CoreLink: CoreLink, FakeCore: FakeCore, removalPacket: removalPacket, readBoard: readBoard, murmur2: murmur2, rotateKey: rotateKey, xorInPlace: xorInPlace, lz4Block: lz4Block,
    Translator: Translator, findServerBody: findServerBody, bouncerBody: bouncerBody, splitRegionMode: splitRegionMode,
    pbEncode: pbEncode, pbDecode: pbDecode, Account: Account, SkinBook: SkinBook, World: World, mergeForCore: mergeForCore, shiftCells: shiftCells,
    xfPt: xfPt, xfInv: xfInv, xfRect: xfRect, xfCells: xfCells, xfPacket: xfPacket, fitFrames: fitFrames, aliasIds: aliasIds,
    dedupeBoxes: dedupeBoxes, tickDistance: tickDistance, findGhosts: findGhosts, cellsGone: cellsGone,
    cellUpdates: cellUpdates, cellRecord: cellRecord, skipTail: skipTail, stuckOwn: stuckOwn, XF_MATS: XF_MATS, Reader: Reader, Writer: Writer, pbStr: pbStr
  };
  root.MAPlus = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : this);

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

  // ---------------------------------------------------------------- skins (cell 2's panel)
  var CONFIG_BASE = "https://configs-web.agario.miniclippt.com/live/v15/";
  var CUSTOM_SKINS = "https://configs.agario.miniclippt.com/live/custom_skins/";
  var skins = { book: new P.SkinBook(), names: {}, xpTable: null, ready: false };
  var skinsP = null;
  function loadSkins() {
    if (skinsP) return skinsP;
    skinsP = fetch(CFG.master + "/getLatestID").then(function (r) { return r.text(); }).then(function (cid) {
      cid = String(cid).trim().split("\n")[0];
      return Promise.all([
        fetch(CONFIG_BASE + cid + "/GameConfiguration.json").then(function (r) { return r.json(); }),
        fetch(CONFIG_BASE + cid + "/checksums/_manifestBase.json").then(function (r) { return r.json(); }).catch(function () { return { assets: [] }; }),
        fetch(CONFIG_BASE + cid + "/en_client_text.json").then(function (r) { return r.json(); }).catch(function () { return null; }),
        cid
      ]);
    }).then(function (v) {
      var manifest = {};
      (v[1].assets || []).forEach(function (a) { manifest[a.id] = a.base; });
      var gc = v[0].gameConfig || {};
      skins.book.load(gc, CONFIG_BASE, manifest, v[3]);
      skins.xpTable = gc["Gameplay - XP to Level"] || null;
      var t = v[2] && (v[2].texts || v[2]);
      if (t && typeof t === "object") for (var k in t) if (typeof t[k] === "string") skins.names[k] = t[k];
      skins.ready = true;
    }).catch(function (e) { warn("skin config", e); });
    return skinsP;
  }


  // frames on public servers (Late2016agar): every 300 ms a connection still waiting for its frame
  // is compared with those in the core's frame by the food both see
  function foodOf(worlds, max) {
    var out = [];
    worlds.forEach(function (w) { if (!w) return; for (var id in w.cells) { var c = w.cells[id]; if (c.size <= 40 && !(c.flags & 1)) out.push({ x: c.x, y: c.y, size: c.size }); } });
    if (out.length <= max) return out;
    var step = out.length / max, pick = [];
    for (var i = 0; i < max; i++) pick.push(out[Math.floor(i * step)]);
    return pick;
  }
  // a connection that doesn't see what ours see (Z on a public server): free roam, its camera taken
  // to our other cell for each of the 8 orientations in turn
  function seekFrame(s, b, scale) {
    var now = Date.now(), out = b.send || function (u8) { s._sendTo(b, u8); };
    if (!b.t.border || now - (b.calSince || now) < 2500) return;
    var Pt = null;
    s.boxes.forEach(function (o) {
      if (Pt || !o || o.cal) return;
      var own = o.own();
      if (own.length) Pt = o.world.center(own);
      if (!Pt && o.t.cam) Pt = { x: o.t.cam[0], y: o.t.cam[1] };
      // dead, not spectating: where it last looked (the food it knows is there)
      if (!Pt && o.t.view) Pt = { x: (o.t.view[0] + o.t.view[2]) / 2, y: (o.t.view[1] + o.t.view[3]) / 2 };
    });
    if (!Pt) return;
    var sk = b.seek;
    if (!sk) { sk = b.seek = { h: -1, since: 0, near: 0, wait: 0, tried: {} }; if (!b.roam) out(new Uint8Array([18])); b.roam = true; log("frame: looking for it in free roam"); }
    var Bk = b.t.border, cx = (Bk[0] + Bk[2]) / 2, cy = (Bk[1] + Bk[3]) / 2;
    var C = s.coreBorder, ccx = C ? (C[0] + C[2]) / 2 : 0, ccy = C ? (C[1] + C[3]) / 2 : 0;
    function hyp(h) {
      var m = XF_MATS[h], sc = scale(m[0]);
      return { a: m[0], b: m[1], c: m[2], d: m[3], sx: sc[0], sy: sc[1], tx: ccx - sc[0] * (m[0] * cx + m[1] * cy), ty: ccy - sc[1] * (m[2] * cx + m[3] * cy) };
    }
    var target = sk.h >= 0 ? xfInv(hyp(sk.h), Pt.x, Pt.y) : null;
    var cam = b.t.camRaw, close = !!(target && cam && Math.abs(cam[0] - target[0]) + Math.abs(cam[1] - target[1]) < 1200);
    if (close && !sk.near) sk.near = now;
    if (sk.h < 0 || (sk.near && now - sk.near > 1500) || now - sk.since > sk.wait) {
      if (sk.h >= 0) sk.tried[sk.h] = 1;
      var best = -1, bestD = Infinity, from = cam || [cx, cy];
      for (var h = 0; h < XF_MATS.length; h++) {
        if (sk.tried[h]) continue;
        var q = xfInv(hyp(h), Pt.x, Pt.y), d = Math.abs(q[0] - from[0]) + Math.abs(q[1] - from[1]);
        if (d < bestD) { bestD = d; best = h; }
      }
      if (best < 0) { sk.tried = {}; best = 0; bestD = 14000; }
      sk.h = best; sk.since = now; sk.near = 0; sk.wait = 4000 + bestD / 0.35;
      target = xfInv(hyp(sk.h), Pt.x, Pt.y);
    }
    var a = new Uint8Array(13), dv = new DataView(a.buffer);
    a[0] = 16; dv.setInt32(1, Math.round(target[0]), true); dv.setInt32(5, Math.round(target[1]), true);
    out(a);
  }
  var calibTurn = 0;
  setInterval(function () {
    var s = state.socket;
    if (!s || s.readyState !== 1 || !s.coreBorder) return;
    var pend = s.boxes.filter(function (b) { return b && b.cal; }).concat(fullmap.pending());
    if (!pend.length) return;
    var worlds = s.boxes.filter(function (b) { return b && !b.cal; }).map(function (b) { return b.world; });
    // against ours and the spectators already in our frame (they cover the map: a spectator still
    // looking matches one of them wherever it is); up to 3 a round, cell 2 first (fitFrames groups
    // food by size: cheap)
    var known = foodOf(worlds.concat(fullmap.framedWorlds()), 2000);
    var cell2 = pend.filter(function (p) { return p.idx !== undefined; }), specs = pend.filter(function (p) { return p.idx === undefined; });
    var round = cell2.slice(0, 1);
    for (var i = 0; i < specs.length && round.length < 3; i++) round.push(specs[(calibTurn + i) % specs.length]);
    calibTurn += 2;
    // matches needed: 20, fewer when ours see less (a small cell sees ~15 pieces of food: the
    // frame was never found then); still at least 8, and 3 times the next orientation's
    var need = Math.min(20, Math.max(8, Math.floor(known.length * 0.5)));
    round.forEach(function (p) {
      var raw = foodOf([p.cal], 350), B0 = s.coreBorder, Bk = p.t.border;
      if (!Bk) return;
      var W0 = B0[2] - B0[0], H0 = B0[3] - B0[1], Wk = Bk[2] - Bk[0], Hk = Bk[3] - Bk[1];
      var scale = function (a) { return a ? [W0 / Wk, H0 / Hk] : [W0 / Hk, H0 / Wk]; };
      var xf = known.length >= 12 && raw.length >= 12 ? fitFrames(known, raw, need, scale) : null;
      if (!xf) { seekFrame(s, p, scale); return; }
      if (p.seek) { p.seek = null; if (!p.send) { p.roam = false; s._sendTo(p, new Uint8Array([19])); } } // a spectator stays in free roam
      log("frame found for " + (p.send ? "spectator " + (p.k + 1) : "cell " + (p.idx + 1)) + ": [" + [xf.a, xf.b, xf.c, xf.d].join(",") + "] +(" + xf.tx + "," + xf.ty + "), " + xf.n + " food (next " + xf.next + ")");
      p.calibrated(xf);
    });
  }, 300);


  // ---------------------------------------------------------------- full map
  // Late2016agar's: in a party, 18 more connections spectate in free roam, each parked over its part
  // of the map (3 columns x 6 rows of 4714 x 2357: a spectator is sent about 5000 x 2900 of the
  // 14142 x 14142 map). Each one hands the core the cells of its part that our own connections
  // aren't sent, under ids of its own (from 0xF0000000): the whole map on screen with the zoom out.
  // Only what the core can show goes to it (the screen and half a screen around): it draws every
  // cell it has. Parties only (on public servers each connection's map is mirrored and found by
  // its food, and many connections from one IP get dropped).
  var fullmap = P.fullmap = (function () {
    var COLS = 3, ROWS = 6, SID0 = 0xF0000000;
    var specs = [], sock = null, border = null, nextSid = SID0, sweepTimer = null;
    function active() { return !!settings.fullmap; }
    // the map in our frame (the core's: cell 1's first connection's border)
    function mapRect() { return border; }
    function tileRect(R, k) {
      var w = (R[2] - R[0]) / COLS, h = (R[3] - R[1]) / ROWS, c = k % COLS, r = Math.floor(k / COLS);
      return [R[0] + c * w, R[1] + r * h, R[0] + (c + 1) * w, R[1] + (r + 1) * h];
    }
    function inRect(v, x, y) { return x >= v[0] && x < v[2] && y >= v[1] && y < v[3]; }
    // our connections' cells on a grid (rebuilt when they update), to find one near a point. Asked
    // for once per batch of cells (it was once per cell: a string built each time, ~20k a sweep)
    var GRID = 200, ownGrid = null, ownT0 = -2, ownT1 = -2, ownB0 = null, ownB1 = null;
    function gridOfOwn() {
      var b0 = sock ? sock.boxes[0] : null, b1 = sock ? sock.boxes[1] : null;
      var t0 = b0 ? b0.world.tick : -1, t1 = b1 ? b1.world.tick : -1;
      if (ownGrid && t0 === ownT0 && t1 === ownT1 && b0 === ownB0 && b1 === ownB1) return ownGrid;
      ownT0 = t0; ownT1 = t1; ownB0 = b0; ownB1 = b1;
      var g = new Map();
      if (sock) sock.boxes.forEach(function (b) {
        if (!b) return;
        for (var id in b.world.cells) {
          var c = b.world.cells[id], k = Math.floor(c.x / GRID) * 100000 + Math.floor(c.y / GRID);
          var l = g.get(k); if (!l) g.set(k, l = []);
          l.push(c);
        }
      });
      ownGrid = g;
      return g;
    }
    // Does one of our connections have this cell? Only a cell close by of the same size counts (a
    // party's frames match to the unit: food is where it is, a moving cell a tick ahead). Hiding
    // everything inside the rectangle our cells take up (Late2016agar's, for public servers' frames
    // a few units off) left its corners empty: the server sends a connection less than that
    // rectangle, and food around our cell came and went as it moved.
    function mainSees(g, party, x, y, size) {
      var tol = 40 + size * 0.5, ds = Math.max(3, size * 0.15), n = Math.ceil(tol / GRID), i;
      if (size <= 25) { tol = party ? 3 : 15; ds = 3; n = 1; } // food: where it is (public servers' frames: a few units off)
      var gx = Math.floor(x / GRID), gy = Math.floor(y / GRID);
      for (var a = gx - n; a <= gx + n; a++) for (var b = gy - n; b <= gy + n; b++) {
        var l = g.get(a * 100000 + b); if (!l) continue;
        for (i = 0; i < l.length; i++) {
          var c = l[i];
          if (Math.abs(c.x - x) <= tol && Math.abs(c.y - y) <= tol && Math.abs(c.size - size) <= ds) return true;
        }
      }
      return false;
    }
    // A cell one of ours just stopped having stays hidden HOLD ms more (eaten by us: the
    // spectator still has it for a tick or two); one of ours got it: hidden at once (no copy on top)
    // Cells one of ours just ate (and its pieces merging): the spectators still have them for a
    // tick or two, they stay hidden 600 ms. A cell one of ours just stopped seeing (it left its
    // view) is shown by the spectator at once: holding every change back 150 ms (or 300) left a gap
    // there, food at the edge of our view came and went.
    var eaten = [];
    // before one of our connections' updates is applied: what it ate (kept hidden a moment), and
    // where cells left it (the spectators show theirs there at once); null with the full map off
    function onBoxCells(world, u8) {
      if (!sock || !specs.length) return null;
      var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), n = dv.getUint16(1, true), now = performance.now(), pts = [], ate = {};
      for (var i = 0; i < n; i++) {
        var eid = dv.getUint32(3 + i * 8 + 4, true), c = world.cells[eid];
        ate[eid] = 1;
        if (c) eaten.push({ x: c.x, y: c.y, size: c.size, at: now });
      }
      while (eaten.length && now - eaten[0].at > 600) eaten.shift();
      cellUpdates(u8).gone.forEach(function (g) { var c = world.cells[g]; if (c && !ate[g]) pts.push({ x: c.x, y: c.y, r: c.size }); });
      return pts;
    }
    // after it: where cells came to it (the spectators hide theirs at once), then every spectator
    // cell near those places is looked at again
    function syncAround(pts, world, u8) {
      cellUpdates(u8).cells.forEach(function (c) { if (c.rgb) { var w = world.cells[c.id]; pts.push({ x: c.x, y: c.y, r: w ? w.size : 50 }); } });
      var R = mapRect();
      if (!pts.length || !R) return;
      specs.forEach(function (sp) {
        if (!sp || sp.cal) return;
        var tile = tileRect(R, sp.k), ps = pts.filter(function (p) { return p.x >= tile[0] - 400 && p.x <= tile[2] + 400 && p.y >= tile[1] - 400 && p.y <= tile[3] + 400; });
        if (!ps.length) return;
        // the places' box (and the biggest reach): most of a spectator's cells are far from all of
        // them, one comparison each (every cell against every place was ~300 ms a second)
        var bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity, j;
        for (j = 0; j < ps.length; j++) { var q = ps[j], m = 60 + q.r; bx0 = Math.min(bx0, q.x - m); bx1 = Math.max(bx1, q.x + m); by0 = Math.min(by0, q.y - m); by1 = Math.max(by1, q.y + m); }
        var near = [];
        for (var id in sp.w.cells) {
          var c = sp.w.cells[id];
          if (c.x + c.size < bx0 || c.x - c.size > bx1 || c.y + c.size < by0 || c.y - c.size > by1) continue;
          for (var i = 0; i < ps.length; i++) {
            var d = 60 + c.size + ps[i].r;
            if (Math.abs(c.x - ps[i].x) <= d && Math.abs(c.y - ps[i].y) <= d) { near.push(+id); break; }
          }
        }
        if (near.length) push(sp, near, null, true);
      });
    }
    // the box of what was just eaten (made again when the list changes): a spectator cell outside it
    // isn't one of them (it was looked for in the whole list, for every cell of every sweep)
    var eatenBox = null, eatenBoxN = -1, eatenBoxAt = -1;
    function justEaten(x, y, size, now) {
      if (!eaten.length) return false;
      if (eatenBoxN !== eaten.length || eatenBoxAt !== eaten[0].at) {
        var b = [Infinity, Infinity, -Infinity, -Infinity];
        for (var k = 0; k < eaten.length; k++) { var q = eaten[k], m = 40 + q.size * 0.6; b[0] = Math.min(b[0], q.x - m); b[1] = Math.min(b[1], q.y - m); b[2] = Math.max(b[2], q.x + m); b[3] = Math.max(b[3], q.y + m); }
        eatenBox = b; eatenBoxN = eaten.length; eatenBoxAt = eaten[0].at;
      }
      var r = 40 + size * 0.5;
      if (x + r < eatenBox[0] || x - r > eatenBox[2] || y + r < eatenBox[1] || y - r > eatenBox[3]) return false;
      for (var i = eaten.length - 1; i >= 0; i--) {
        var e = eaten[i];
        if (now - e.at > 600) break;
        if (Math.abs(e.x - x) <= 40 + size * 0.5 && Math.abs(e.y - y) <= 40 + size * 0.5 && Math.abs(e.size - size) <= Math.max(3, size * 0.15)) return true;
      }
      return false;
    }
    function seenByUs(X, c) { return mainSees(X.g, X.party, c.x, c.y, c.size) || justEaten(c.x, c.y, c.size, X.now); }
    function ownPlayer(pid) {
      if (!pid || !sock) return false;
      for (var i = 0; i < sock.boxes.length; i++) { var b = sock.boxes[i]; if (b && b.t && b.t.playerId === pid) return true; }
      return false;
    }
    // a cell record for the core: full the first time (with its player id: its skin), position and size after
    function record(w, sid, c, full) { P.cellRecord(w, sid, c, full); }
    // The core's view (the last frame drawn) and a quarter screen around it. The core draws every
    // cell it has, on screen or not: half a screen each side (as before) was 4x the screen's cells.
    // The sweep (50 ms) brings in what the view moves over well before it's on screen.
    var VIEW_MARGIN = 1.5;
    function coreView() {
      var cv = zoom.canvas, cam = zoom.cam, s = zoom.s;
      if (!cv || !cam || !(s > 0) || performance.now() - (zoom.at || 0) > 1000) return null;
      return { x: cam[0], y: cam[1], hw: cv.width / 2 / s * VIEW_MARGIN, hh: cv.height / 2 / s * VIEW_MARGIN, s: s };
    }
    function inView(v, c) { return !v || (Math.abs(c.x - v.x) <= v.hw + c.size && Math.abs(c.y - v.y) <= v.hh + c.size); }
    // Food layer. The core draws each pellet on its own (save, beginPath, arc, closePath, fill,
    // restore: measured), and zoomed out over the whole map the spectators' pellets were most of
    // what it drew, thousands a frame. They don't go to the core any more: we draw them, right after
    // the core sets the world's camera (before any cell, so they're under everything), one fill()
    // per colour from Path2Ds made when the set changes (food doesn't move). Colours are rounded to
    // 16 steps a channel (~100 colours instead of ~1500), not something the eye tells apart on a
    // pellet. Under ~1.5 px they're squares of the same area (cheaper than circles).
    var layer = new Map(), layerDirty = false, layerPaths = null, layerRects = null, builtAt = 0;
    var CRC2 = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
    function isFood(c) { return c.size <= 25 && !(c.flags & 0x21) && !c.pid && !(c.name && c.name.length); }
    // One colour per pellet for every connection: public servers give each connection its own
    // colours (players and food), so the same pellet changed colour as it went from a spectator's
    // part of the map to our view. The first connection to see a pellet gives its colour, the
    // others take it (found by its place: frames are a unit or two apart). P.canonFood: also for
    // the game's own connection (the lite extension recolours what the core gets).
    var foodReg = new Map(), foodRegN = 0, foodRegFor = null, FG = 64;
    function canonFood(x, y, size, rgb) {
      if (foodRegFor !== state.socket) { foodReg.clear(); foodRegN = 0; foodRegFor = state.socket; }
      var gx = Math.floor(x / FG), gy = Math.floor(y / FG);
      for (var a = gx - 1; a <= gx + 1; a++) for (var b = gy - 1; b <= gy + 1; b++) {
        var l = foodReg.get(a * 100000 + b); if (!l) continue;
        for (var i = 0; i < l.length; i++) { var f = l[i]; if (Math.abs(f.x - x) <= 4 && Math.abs(f.y - y) <= 4 && Math.abs(f.size - size) <= 2) return f.rgb; }
      }
      if (foodRegN > 60000) { foodReg.clear(); foodRegN = 0; }
      var k = gx * 100000 + gy, L = foodReg.get(k), e = { x: x, y: y, size: size, rgb: rgb };
      if (L) L.push(e); else foodReg.set(k, [e]);
      foodRegN++;
      return rgb;
    }
    P.canonFood = canonFood;
    function canonCell(c) {
      if (!c.rgb || c._canonOf === c.rgb) return;
      var cr = canonFood(c.x, c.y, c.size, c.rgb);
      c._canonOf = cr;
      if (cr !== c.rgb) { c.rgb = cr; c._fc = null; }
    }
    // (rounded to 4 steps a channel for the batches: not something the eye tells apart)
    function foodColor(c) {
      var r = c.rgb, q = function (v) { v = Math.min(255, Math.round(v / 4) * 4); return (v < 16 ? "0" : "") + v.toString(16); };
      return r ? "#" + q(r[0]) + q(r[1]) + q(r[2]) : "#888888";
    }
    function layerSet(sid, c) { if (layer.get(sid) !== c) { layer.set(sid, c); layerDirty = true; } }
    function layerDel(sid) { if (layer.delete(sid)) layerDirty = true; }
    function buildLayer() {
      var groups = new Map();
      layer.forEach(function (c) {
        var k = c._fc || (c._fc = foodColor(c)), g = groups.get(k);
        if (!g) groups.set(k, g = []);
        g.push(c);
      });
      var out = [];
      groups.forEach(function (list, col) {
        var p = new Path2D();
        // (the core draws a pellet 5 units wider than its size: measured)
        for (var i = 0; i < list.length; i++) { var c = list[i], rr = c.size + 5; p.moveTo(c.x + rr, c.y); p.arc(c.x, c.y, rr, 0, 6.283185307179586); }
        out.push({ col: col, p: p, list: list });
      });
      layerPaths = out; layerRects = null; layerDirty = false; builtAt = performance.now();
    }
    function rectPaths() {
      if (layerRects) return layerRects;
      layerRects = layerPaths.map(function (g) {
        var p = new Path2D();
        for (var i = 0; i < g.list.length; i++) { var c = g.list[i], h = (c.size + 5) * 0.886; p.rect(c.x - h, c.y - h, 2 * h, 2 * h); }
        return { col: g.col, p: p };
      });
      return layerRects;
    }
    function drawFood(ctx) {
      if (!CRC2 || (!layer.size && !layerPaths)) return;
      if (layerDirty && (!layerPaths || performance.now() - builtAt > 33)) buildLayer();
      if (!layerPaths || !layerPaths.length) return;
      var list = zoom.s * 15 < 1.5 ? rectPaths() : layerPaths;
      CRC2.save.call(ctx);
      for (var i = 0; i < list.length; i++) { ctx.fillStyle = list[i].col; CRC2.fill.call(ctx, list[i].p); }
      CRC2.restore.call(ctx);
    }
    (P.underCells = P.underCells || []).push(drawFood);
    // What goes to the core is gathered and sent as one cell update per frame (P.beforeFrame), right
    // before the core draws: each spectator's update (18 x 25 a second) and each sweep (18 x 20)
    // was a message of its own the core decrypted and parsed. Shown on screen it's the same: the
    // core only draws at frames, and our connections' updates still go at once.
    var pendRec = new Map(), pendGone = new Set();
    function show(sid, c, full) { var p = pendRec.get(sid); if (p) p.c = c; else pendRec.set(sid, { c: c, full: full }); pendGone.delete(sid); }
    function hide(sid) { pendRec.delete(sid); pendGone.add(sid); }
    function flush() {
      if (!pendRec.size && !pendGone.size) return;
      var s = sock;
      if (!s || s.readyState !== 1 || state.socket !== s) { pendRec.clear(); pendGone.clear(); return; }
      var w = new Writer().u8(16).u8(0).u8(0);
      pendRec.forEach(function (p, sid) { record(w, sid, p.c, p.full); });
      w.u32(0).u8(pendGone.size & 255).u8((pendGone.size >> 8) & 255);
      pendGone.forEach(function (sid) { w.u32(sid); });
      pendRec.clear(); pendGone.clear();
      s._toCore(w.out());
    }
    // Spectator cells that aren't food are candidates (sp.shown); which of them the core gets is
    // decided once a frame (verify): not one our connections have now (their update can come after
    // the spectator's, between its updates), nor one another spectator already shows (public
    // servers' frames are a few units apart, both take a cell on their tiles' border). Two copies
    // pushed into each other in the core: dented cells, sizes that can't be read.
    // Small on screen (zoomed out), they aren't the core's at all: drawn by us under its cells
    // (drawBig), round, at their real size. The core makes every cell a jelly polygon of ~100 points
    // whatever its size on screen: the full map's ~170 big cells were 17k of a frame's 21k lineTo
    // and most of its 17 ms (4k and 5 ms without them), and the jelly is what squashed them.
    var big = new Map(), vGrid = new Map(), lastVerify = 0, SMALL_IN = 22, SMALL_OUT = 28;
    function cand(sp, sid, c, sweep) {
      var e = big.get(sid);
      if (!e) { big.set(sid, { c: c, sp: sp, on: false }); sp.shown[sid] = 1; return; } // in at the next verify
      e.c = c;
      if (e.on && !sweep) show(sid, c, false);
    }
    function uncand(sp, sid) {
      var e = big.get(sid);
      if (e) { big.delete(sid); if (e.on) hide(sid); }
      delete sp.shown[sid];
    }
    // Skins of the cells drawn here: the site's list ("%name" -> picture, SkinBook; old free skins by
    // name), each picture cut round once (then one drawImage a cell, no clip). A cell whose skin
    // isn't one of those (animated, custom) or isn't loaded yet is the core's, drawn as it draws it.
    var skinCut = {}, skinDec = typeof TextDecoder !== "undefined" ? new TextDecoder() : null, SKIN_PX = 128;
    function skinKey(e, c) {
      if (e.skinRef === c.skin && e.nameRef === c.name && e.skinReady === skins.ready) return e.skinKey;
      e.skinRef = c.skin; e.nameRef = c.name; e.skinReady = skins.ready;
      var k = "";
      try {
        if (c.skin && c.skin.length) k = skinDec.decode(c.skin);
        else if (c.name && c.name.length && skins.ready) { var n = skinDec.decode(c.name).toLowerCase(); if (skins.book.free[n]) k = "free:" + n; }
      } catch (err) {}
      return (e.skinKey = k);
    }
    // a skin's round picture: null while it loads, false if there's none to have
    function skinPic(k) {
      var p = skinCut[k];
      if (p !== undefined) return p;
      if (!skins.ready) { loadSkins(); return null; }
      var ent = k.indexOf("free:") === 0 ? skins.book.free[k.slice(5)] : skins.book.byName[k];
      // a skin made by a player (%custom_…): its picture is on the custom skins' server
      if (!ent && /^%custom_/.test(k)) ent = { url: CUSTOM_SKINS + "skin_" + k.slice(1) + ".png" };
      if (!ent || !ent.url || !skinDec) return (skinCut[k] = false);
      skinCut[k] = null;
      var img = new Image();
      img.crossOrigin = "anonymous"; // (their server allows it: the page's canvas stays readable)
      img.onload = function () {
        try {
          var cv = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(SKIN_PX, SKIN_PX) : document.createElement("canvas");
          cv.width = cv.height = SKIN_PX;
          var x = cv.getContext("2d"), h = SKIN_PX / 2;
          x.beginPath(); x.arc(h, h, h, 0, Math.PI * 2); x.clip();
          x.drawImage(img, 0, 0, SKIN_PX, SKIN_PX);
          skinCut[k] = cv;
        } catch (err) { skinCut[k] = false; }
      };
      img.onerror = function () { skinCut[k] = false; };
      img.src = ent.url;
      return null;
    }
    P.skinPic = skinPic;
    function verify() {
      if (!big.size) return;
      var now = performance.now();
      if (now - lastVerify < 8) return; // a few ms late is nothing (and ~250 cells a pass)
      lastVerify = now;
      var g = gridOfOwn(), party = !!(sock && sock.isParty()), zs = zoom.s > 0 ? zoom.s : 1;
      vGrid.clear();
      big.forEach(function (e, sid) {
        var c = e.c, dup = mainSees(g, party, c.x, c.y, c.size);
        var gx = Math.floor(c.x / GRID), gy = Math.floor(c.y / GRID);
        if (!dup) {
          var tol = 16 + c.size * 0.08, ds = Math.max(4, c.size * 0.1);
          for (var a = gx - 1; a <= gx + 1 && !dup; a++) for (var b = gy - 1; b <= gy + 1 && !dup; b++) {
            var l = vGrid.get(a * 100000 + b); if (!l) continue;
            for (var i = 0; i < l.length; i++) {
              var o = l[i];
              if (o.sp !== e.sp && Math.abs(o.c.x - c.x) <= tol && Math.abs(o.c.y - c.y) <= tol && Math.abs(o.c.size - c.size) <= ds) { dup = true; break; }
            }
          }
        }
        if (dup) { e.lay = false; if (e.on) { e.on = false; hide(sid); } return; }
        // Big enough on screen to be seen as a cell (name, skin, border, badges): the core's, drawn
        // exactly as it draws its own. Only a few pixels wide: ours (drawBig), round, no jelly, one
        // arc (the core's ~100 outline points a cell were most of its frame zoomed out). Few cells
        // are big on screen at once, so the core gets few.
        var px = c.size * 2 * zs;
        if (e.lay ? px < SMALL_OUT : px < SMALL_IN) {
          var k = skinKey(e, c), pic = k ? skinPic(k) : null;
          e.pic = pic || null;
          e.lay = true; if (e.on) { e.on = false; hide(sid); }
        } else { e.lay = false; if (!e.on) { e.on = true; show(sid, c, true); } }
        var gk = gx * 100000 + gy, L = vGrid.get(gk);
        if (L) L.push(e); else vGrid.set(gk, [e]);
      });
    }
    (P.beforeFrame = P.beforeFrame || []).push(function () { noJelly(); verify(); flush(); });
    // With the full map on, the core draws at its "Very Low" quality (core.setQuality(4), without
    // the site's lower resolution that goes with it): cells are round, no jelly. With the jelly,
    // pieces next to each other (from different spectators, a few ms apart) squashed each other's
    // outline (dents), and every cell was a polygon of ~1 point per unit of radius (~24k points a
    // frame zoomed out, ~400 without). The site's own choice is kept and put back when it's off.
    var siteQ = null, forcedQ = false;
    function qHook() {
      var c = window.core;
      if (!c || typeof c.setQuality !== "function") return null;
      if (!c.__maplusSetQuality) {
        var orig = c.__maplusSetQuality = c.setQuality;
        c.setQuality = function (q) { siteQ = q; return orig.call(c, forcedQ ? 4 : q); };
      }
      return c;
    }
    // (in place as soon as the core is: the site sets its quality once it's loaded)
    var qTimer = setInterval(function () { if (qHook()) clearInterval(qTimer); }, 20);
    function noJelly() {
      var c = qHook();
      if (!c) return;
      // (the lite extension rounds only the full map's cells itself: P.fullmapRound; the core keeps
      // the site's quality, jelly on our cells)
      var want = !!settings.fullmap && !P.fullmapRound;
      if (want === forcedQ) return;
      forcedQ = want;
      try { c.__maplusSetQuality.call(c, want ? 4 : siteQ === null ? 1 : siteQ); } catch (e) {}
    }
    // where a cell is now: between its last two updates (the core moves its cells smoothly; a
    // spectator's come 25 times a second)
    var bigArr = [];
    // names and mass: each text made once into a small canvas (white, black outline), then one
    // drawImage a cell (fillText + strokeText a cell a frame was the core's most expensive part)
    var sprites = new Map(), SPR_PX = 64;
    function sprite(str) {
      var sp = sprites.get(str);
      if (sp) return sp;
      if (sprites.size > 3000) sprites.clear();
      var cv = document.createElement("canvas"), x = cv.getContext("2d"), font = "bold " + SPR_PX + "px Ubuntu, Arial, sans-serif";
      x.font = font;
      var w = Math.ceil(x.measureText(str).width) + 12;
      cv.width = Math.max(1, w); cv.height = SPR_PX + 16;
      x.font = font; x.textAlign = "center"; x.textBaseline = "middle";
      x.lineWidth = 8; x.strokeStyle = "#000"; x.lineJoin = "round"; x.fillStyle = "#fff";
      x.strokeText(str, cv.width / 2, cv.height / 2); x.fillText(str, cv.width / 2, cv.height / 2);
      sprites.set(str, cv);
      return cv;
    }
    function nameOfCell(e, c) {
      if (e.nameRef2 === c.name) return e.nameStr;
      e.nameRef2 = c.name; e.nameStr = "";
      try { if (c.name && c.name.length && skinDec) e.nameStr = skinDec.decode(c.name); } catch (err) {}
      return e.nameStr;
    }
    function drawLabel(ctx, str, x, y, h) {
      var sp = sprite(str), w = sp.width / sp.height * h;
      CRC2.drawImage.call(ctx, sp, x - w / 2, y - h / 2, w, h);
    }
    function drawBig(ctx) {
      if (!CRC2 || !big.size) return;
      bigArr.length = 0;
      big.forEach(function (e) { if (e.lay) bigArr.push(e); });
      if (!bigArr.length) return;
      bigArr.sort(function (a, b) { return a.c.size - b.c.size; });
      var now = performance.now(), zs = zoom.s > 0 ? zoom.s : 1, TAU = Math.PI * 2;
      CRC2.save.call(ctx);
      for (var i = 0; i < bigArr.length; i++) {
        var e = bigArr[i], c = e.c, sp = e.sp, x = c.x, y = c.y, r = c.size;
        if (c.px !== undefined && c.t === sp.w.tick && sp.at && Math.abs(c.x - c.px) + Math.abs(c.y - c.py) < 400) {
          var k = Math.min(1, (now - sp.at) / (sp.dt || 40));
          x = c.px + (c.x - c.px) * k; y = c.py + (c.y - c.py) * k;
        }
        // as the core draws a cell (measured): round, 5 units wider than its size, the border the
        // colour x 0.9 over those 5 units; a skin over all of it; the name's picture 0.8 x the size
        // high; no mass (the core shows only ours)
        if (e.rgb !== c.rgb) {
          e.rgb = c.rgb;
          var q = c.rgb || [136, 136, 136];
          e.col = "rgb(" + q[0] + "," + q[1] + "," + q[2] + ")";
          e.dark = "rgb(" + (q[0] * 0.9 | 0) + "," + (q[1] * 0.9 | 0) + "," + (q[2] * 0.9 | 0) + ")";
        }
        var ro = r + 5;
        ctx.fillStyle = e.dark; CRC2.beginPath.call(ctx); CRC2.arc.call(ctx, x, y, ro, 0, TAU); CRC2.fill.call(ctx);
        if (5 * zs > 0.5) { ctx.fillStyle = e.col; CRC2.beginPath.call(ctx); CRC2.arc.call(ctx, x, y, r, 0, TAU); CRC2.fill.call(ctx); }
        if (e.pic && r * zs > 3) CRC2.drawImage.call(ctx, e.pic, x - ro, y - ro, ro * 2, ro * 2);
        if (r * zs > 8 && !(c.flags & 1)) { var nm = nameOfCell(e, c); if (nm) drawLabel(ctx, nm, x, y, r * 0.8); }
      }
      CRC2.restore.call(ctx);
    }
    P.underCells.push(drawBig);
    // what a batch of one spectator's cells is checked against (worked out once, not per cell)
    function batchCtx(sp) {
      if (!sock || sock.readyState !== 1 || state.socket !== sock) return null;
      var R = mapRect(); if (!R) return null;
      return { tile: tileRect(R, sp.k), v: coreView(), g: gridOfOwn(), party: sock.isParty(), now: performance.now() };
    }
    // sweep: only cells that come or go (moving ones go with their updates)
    function check(sp, id, c, X, sweep) {
      var sid = sp.sids[id];
      if (sid === undefined) sid = sp.sids[id] = (nextSid++ >>> 0);
      if (isFood(c)) { // the food layer's (the whole tile: it costs nothing off screen)
        canonCell(c);
        if (sp.shown[sid]) uncand(sp, sid);
        if (inRect(X.tile, c.x, c.y) && !seenByUs(X, c)) layerSet(sid, c); else layerDel(sid);
        return;
      }
      // (our own player's cells never come from a spectator: split pieces flying fast weren't always
      // matched with ours, and a copy a tick behind was drawn where the piece wasn't)
      if (inRect(X.tile, c.x, c.y) && inView(X.v, c) && !seenByUs(X, c) && !ownPlayer(c.pid)) cand(sp, sid, c, sweep);
      else if (sp.shown[sid]) uncand(sp, sid);
    }
    // what spectator sp hands the core for these of its cells (ids), and the ones it lost (gone)
    function push(sp, ids, gone, sweep) {
      var X = batchCtx(sp); if (!X) return;
      var i, id, sid, cells = sp.w.cells;
      if (gone) for (i = 0; i < gone.length; i++) {
        id = gone[i]; sid = sp.sids[id];
        if (sid !== undefined) { if (sp.shown[sid]) uncand(sp, sid); delete sp.held[sid]; layerDel(sid); }
        delete sp.sids[id];
      }
      for (i = 0; i < ids.length; i++) { var c = cells[ids[i]]; if (c) check(sp, ids[i], c, X, sweep); }
    }
    // every cell of a spectator again (no arrays built: 18 of ~1000 ids every 50 ms before)
    // (food only every 10th time: ~800 of a spectator's ~1000 cells, and nothing about it changes
    // but where our views are; what comes and goes is in the updates)
    function sweep(sp, food) {
      var X = batchCtx(sp); if (!X) return;
      var cells = sp.w.cells;
      for (var id in cells) { var c = cells[id]; if (food || !isFood(c)) check(sp, id, c, X, true); }
    }
    function removeAll(sp) {
      for (var sid in sp.shown) uncand(sp, +sid);
      for (var id in sp.sids) layerDel(sp.sids[id]);
      sp.shown = {}; sp.held = {};
    }
    // every cell the spectators show the core now (debugging): [{ id, src, c }]
    function shownList() {
      var out = [];
      specs.forEach(function (sp) {
        if (!sp) return;
        for (var id in sp.sids) { var sid = sp.sids[id], e = big.get(sid); if (e && e.on && sp.w.cells[id]) out.push({ id: sid, src: "spectator " + (sp.k + 1), c: sp.w.cells[id] }); }
      });
      return out;
    }
    function send(sp, u8) {
      if (!sp.ws || sp.ws.readyState !== 1) return;
      var out = sp.t.fromCore(u8);
      for (var i = 0; i < out.toServer.length; i++) sp.ws.send(out.toServer[i]);
    }
    function mouseTo(x, y) {
      var a = new Uint8Array(13), dv = new DataView(a.buffer);
      a[0] = 16; dv.setInt32(1, Math.round(x), true); dv.setInt32(5, Math.round(y), true);
      return a;
    }
    // parts of the map left without a spectator (the server's connection limit): tried again later
    var resting = {}, fails = {};
    function rest(k, s) {
      resting[k] = Date.now();
      log("full map: spectator", k + 1, "makes room for cell 2: its part waits 2 min");
      setTimeout(function () { if (resting[k] && sock === s) { delete resting[k]; if (!specs[k]) open(k, s); } }, 120000);
    }
    // room for one of our own connections: the spectator farthest from the view goes (and rests)
    function makeRoom() {
      if (!sock || !specs.some(function (sp) { return sp; })) return;
      var v = coreView(), R = mapRect(), best = -1, bestD = -1;
      specs.forEach(function (sp, k) {
        if (!sp) return;
        var t = R ? tileRect(R, k) : null, d = v && t ? Math.abs((t[0] + t[2]) / 2 - v.x) + Math.abs((t[1] + t[3]) / 2 - v.y) : k;
        if (d > bestD) { bestD = d; best = k; }
      });
      if (best < 0) return;
      var sp = specs[best];
      specs[best] = null;
      clearInterval(sp.timer); removeAll(sp);
      sp.ws.onclose = sp.ws.onmessage = null;
      try { sp.ws.close(); } catch (e) {}
      rest(best, sock);
    }
    function open(k, s) {
      if (!active() || sock !== s || state.socket !== s || s.readyState !== 1 || !border || resting[k]) return;
      var t = new Translator(state.endpoint), w = new World();
      var party = s.isParty() && !P.fullmapCalibrate; // (tests: a party found like a public server)
      var sp = { k: k, t: t, w: w, ws: null, sids: {}, shown: {}, held: {}, timer: null, cam: null, cal: null, roam: false };
      sp.send = function (u8) { send(sp, u8); };
      t.modern = true; t.injectNick = false; t.normalize = true; t.colorFor = sharedColor;
      // a party only shifts the map: the frame from the border, like cell 2's; public servers also
      // mirror and stretch it per connection: found from the food it sees (the calibrator above),
      // its packets kept in its own frame until then
      if (party) t.borderXf = function (b) {
        return { a: 1, b: 0, c: 0, d: 1, sx: 1, sy: 1, tx: Math.round((border[0] + border[2]) / 2 - (b[0] + b[2]) / 2), ty: Math.round((border[1] + border[3]) / 2 - (b[1] + b[3]) / 2) };
      };
      else { t.calibrate = true; sp.cal = new World(); sp.calSince = Date.now(); }
      t.onApp = function (payload) { // account pings: answered, or the server drops the connection
        Account.openEnvelope(payload, inflate).then(function (req) {
          if (req && req[1] && req[1][0] === 30 && req[30]) {
            var ping = pbDecode(req[30][0]);
            if (sp.ws && sp.ws.readyState === 1) sp.ws.send(t.sendApp(Account.pong(ping[1] ? ping[1][0] : 0)));
          }
        }).catch(function () {});
      };
      // spectate, free roam, then park over its part of the map (the mouse in our frame: the
      // translator turns it into this connection's)
      function park() {
        if (sp.timer) return;
        if (!sp.roam) { sp.roam = true; setTimeout(function () { send(sp, new Uint8Array([18])); }, 1000); }
        sp.timer = setInterval(function () {
          var R = mapRect(sock); if (!R) return;
          var tr = tileRect(R, k);
          send(sp, mouseTo((tr[0] + tr[2]) / 2, (tr[1] + tr[3]) / 2));
        }, 250);
      }
      // spectate (the top player, like our connections at first: where frames are found), then park
      t.onReady = function () {
        setTimeout(function () { send(sp, new Uint8Array([1])); }, 300);
        if (!sp.cal) park();
      };
      sp.calibrated = function (xf) {
        var w0 = sp.cal;
        if (!w0) return;
        sp.cal = null;
        t.setXf(xf);
        w0.snapshot([]).forEach(function (p) {
          xfPacket(p, xf);
          w.apply(p);
          if (p[0] === 16) { var up = cellUpdates(p); push(sp, up.cells.map(function (c) { return c.id; }), up.gone); }
        });
        park();
      };
      var ws = sp.ws = new RealWS("wss://" + state.endpoint + (party ? "?party_id=" + encodeURIComponent(state.party) : ""));
      ws.__scarz = true; // (bots: not the game's socket)
      ws.binaryType = "arraybuffer";
      ws.onopen = function () { sp.openedAt = Date.now(); Translator.handshake().forEach(function (p) { ws.send(p); }); };
      ws.onmessage = function (e) {
        var out;
        try { out = t.fromServer(e.data); } catch (err) { return; }
        for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
        for (var j = 0; j < out.toCore.length; j++) {
          var b = out.toCore[j];
          if (sp.cal) { sp.cal.apply(b); continue; } // its own frame: kept until it's found
          if (b[0] === 18) { removeAll(sp); sp.sids = {}; }
          if (b[0] === 17 && b.length >= 9) { var cv = new DataView(b.buffer, b.byteOffset); sp.cam = [cv.getFloat32(1, true), cv.getFloat32(5, true)]; }
          w.apply(b);
          if (b[0] === 16) {
            var tn = performance.now(); // (its updates' pace: drawBig moves its cells between them)
            if (sp.at) { var gap = Math.min(200, tn - sp.at); sp.dt = sp.dt ? sp.dt * 0.8 + gap * 0.2 : gap; }
            sp.at = tn;
            var up = cellUpdates(b);
            push(sp, up.cells.map(function (c) { return c.id; }), up.gone);
          }
        }
      };
      ws.onclose = function () {
        clearInterval(sp.timer);
        removeAll(sp);
        if (specs[k] !== sp) return;
        specs[k] = null;
        // turned away at once (the server's limit of connections from one IP, the bots' and ours
        // together): this part of the map goes without a spectator for a while (trying again and
        // again only took turns with our other connections, cell 2's too)
        // turned away at once (the server takes so many connections from one IP, and so many a
        // moment): again later and later (3, 6, 12… 60 s), not every 3 s against our other ones
        var quick = !t.ready && (!sp.openedAt || Date.now() - sp.openedAt < 3000);
        fails[k] = quick ? (fails[k] || 0) + 1 : 0;
        var wait = quick ? Math.min(60000, 3000 * Math.pow(2, fails[k] - 1)) : 3000;
        setTimeout(function () { if (!specs[k] && sock === s) open(k, s); }, wait); // dropped: again in a moment
      };
      specs[k] = sp;
      log("full map: spectator", k + 1, "of", COLS * ROWS);
    }
    function start(s) {
      stop();
      sock = s; border = s.coreBorder;
      loadSkins(); // (the skins of the cells drawn by us)
      for (var k = 0; k < COLS * ROWS; k++) (function (k) { setTimeout(function () { open(k, s); }, k * 150); })(k);
      // cells that don't move (food) aren't in updates: every 50 ms each spectator checks all of its
      // cells again (our views and the screen move over them)
      var n = 0;
      sweepTimer = setInterval(function () {
        var food = ++n % 10 === 0;
        specs.forEach(function (sp) { if (sp && !sp.cal) sweep(sp, food); });
        verify(); flush(); // frames not running (hidden tab): still goes
      }, 50);
    }
    function stop() {
      clearInterval(sweepTimer); sweepTimer = null;
      resting = {}; fails = {};
      var old = specs; specs = [];
      old.forEach(function (sp) {
        if (!sp) return;
        clearInterval(sp.timer);
        removeAll(sp);
        sp.ws.onclose = sp.ws.onmessage = null;
        try { sp.ws.close(); } catch (e) {}
      });
      flush(); big.clear();
      layer.clear(); layerPaths = layerRects = null; layerDirty = false;
      sock = null; border = null;
    }
    // on in a party once cell 1 has its frame; again when that frame changes (a new cell-1
    // connection: Z with no other cell alive)
    setInterval(function () {
      var s = state.socket, want = active() && s && s.readyState === 1 && s.coreBorder ? s : null;
      if (!want) { if (sock) stop(); return; }
      if (sock !== want || border !== want.coreBorder) start(want);
    }, 500);
    // the core was cleared: what the spectators showed is gone
    function onCoreReset() { pendRec.clear(); pendGone.clear(); big.clear(); specs.forEach(function (sp) { if (sp) { sp.shown = {}; sp.held = {}; } }); }
    function set(on) { settings.fullmap = !!on; saveSettings(); ui.refresh(); }
    return { active: active, set: set, stop: stop, makeRoom: makeRoom, resting: function () { return Object.keys(resting).length; }, onCoreReset: onCoreReset, onBoxCells: onBoxCells, syncAround: syncAround, COLS: COLS, ROWS: ROWS, shownList: shownList, foodCount: function () { return layer.size; },
      candidates: function () { var n = 0, on = 0, lay = 0; big.forEach(function (e) { n++; if (e.on) on++; if (e.lay) lay++; }); return { candidates: n, core: on, drawnByUs: lay, hiddenCopies: n - on - lay }; },
      pending: function () { return specs.filter(function (sp) { return sp && sp.cal && sp.t.border; }); },
      framedWorlds: function () { return specs.filter(function (sp) { return sp && !sp.cal; }).map(function (sp) { return sp.w; }); },
      count: function () { return specs.filter(function (sp) { return sp && sp.ws.readyState === 1; }).length; },
      debug: function () {
        var R = mapRect(sock);
        return specs.map(function (sp) { return sp && { k: sp.k, cam: sp.cam, tile: R && tileRect(R, sp.k), cells: Object.keys(sp.w.cells).length, shown: Object.keys(sp.shown).length }; });
      } };
  })();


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
