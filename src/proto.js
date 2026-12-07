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
    version: "0.1.18", // shown next to the FPS counter; a test checks it matches package.json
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
