/*
 * Modern Agar Plus: the page part. Needs src/proto.js (window.MAPlus) first.
 *
 * Today's core (agario.core.wasm) opens its game socket with `new WebSocket(url)`. That socket is
 * ours (GameSocket): behind it are one or two real connections to the server ("boxes": cell 1 and,
 * with multibox, cell 2), and we play the server for the core (CoreLink): our own 241 and key, the
 * packets of both connections merged into one stream (Late2016agar's mergeForCore, aliasIds,
 * dedupeBoxes, frames), re-encrypted for the core. What the core sends goes to the cell being played.
 */
(function () {
  "use strict";
  var P = window.MAPlus, boot = window.__maplusBoot;
  if (!P || !boot || window.__maplusPage) return;
  window.__maplusPage = true;

  var CFG = P.CFG, Translator = P.Translator, CoreLink = P.CoreLink, World = P.World, Writer = P.Writer;
  var Account = P.Account, pbDecode = P.pbDecode, pbStr = P.pbStr;
  var xfPacket = P.xfPacket, xfInv = P.xfInv, fitFrames = P.fitFrames, XF_MATS = P.XF_MATS;
  var aliasIds = P.aliasIds, mergeForCore = P.mergeForCore, dedupeBoxes = P.dedupeBoxes, findGhosts = P.findGhosts;
  var cellUpdates = P.cellUpdates, removalPacket = P.removalPacket, readBoard = P.readBoard;

  var DEBUG = /[?&]maplus_debug=1/.test(location.search);
  var log = function () { if (DEBUG) console.log.apply(console, ["[maplus]"].concat([].slice.call(arguments))); };
  var warn = function () { console.warn.apply(console, ["[maplus]"].concat([].slice.call(arguments))); };
  var RealWS = boot.RealWS;
  var state = P.state = { socket: null, region: null, mode: null, endpoint: null, party: null, pick: null, coreUrl: null };

  // the core's memory (unlimited zoom writes the core's scale there), from boot.js
  var wasm = P.wasm = { get memory() { return boot.memory; } };

  // ---------------------------------------------------------------- settings
  // Own keys only (maplus_*): nothing of agar.io's own storage is touched.
  var KEY = "maplus_settings", UNCAPPED = 100000;
  var settings = P.settings = {
    multibox: false, account2: "guest", zoom: true, fps: UNCAPPED, ring: true, fullmap: false, grid: true, bots: false, autoZoom: false,
    keys: { macro: "KeyE", double: "KeyR", quad: "KeyT", swap: "Tab", respawn: "KeyZ" }
  };
  try {
    var saved = JSON.parse(localStorage.getItem(KEY) || "null");
    if (saved) for (var k in saved) {
      if (k === "keys" && saved.keys) { for (var kk in saved.keys) if (kk in settings.keys) settings.keys[kk] = saved.keys[kk]; }
      else if (k in settings) settings[k] = saved[k];
    }
  } catch (e) {}
  function saveSettings() { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (e) {} }

  // ---------------------------------------------------------------- master
  function masterPost(path, body) {
    return fetch(CFG.master + "/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "x-client-version": String(CFG.clientVersion), "x-support-proto-version": CFG.supportProtoHeader },
      body: body
    }).then(function (r) { return r.text().then(function (t) { if (!r.ok) throw new Error(path + " HTTP " + r.status); return JSON.parse(t); }); });
  }
  function endpointOf(j) {
    if (!j || !j.endpoints || !j.endpoints.https || j.endpoints.https === "0.0.0.0:0") throw new Error("no endpoint");
    return j.endpoints.https;
  }

  // The site's own findServer / getToken (XHR): region and mode come from their bodies; a server
  // picked in our list answers findServer while region and mode stay the same.
  function onBouncer(entry) {
    try {
      var f = pbDecode(entry.body), ri = f[1] && pbDecode(f[1][0]);
      if (!ri) return;
      // createToken sends "EU-London:party" as the region
      var rg = pbStr(ri[1] && ri[1][0]), md = pbStr(ri[2] && ri[2][0]);
      if (rg.indexOf(":") >= 0) { var sp = P.splitRegionMode(rg); rg = sp.region; md = md || sp.mode; }
      if (rg) state.region = rg;
      // the site asks for a party token on its own at start: that isn't the mode being played
      if (md && !/createToken$/.test(entry.url)) state.mode = md;
      if (md && /findServer/.test(entry.url)) state.findMode = md;
    } catch (e) {}
  }
  boot.bouncer.forEach(onBouncer); // asked before this script was there
  boot.onBouncer = function (xhr, url) {
    onBouncer(boot.bouncer[boot.bouncer.length - 1]);
    var pk = state.pick;
    if (!/findServer/.test(url) || !pk || pk.region !== state.region || pk.mode !== state.mode) return false;
    log("findServer answered with the picked server", pk.ep);
    var resp = JSON.stringify({ endpoints: { http: pk.ep, https: pk.ep }, status: "ok" });
    Object.defineProperty(xhr, "readyState", { value: 4, configurable: true });
    Object.defineProperty(xhr, "status", { value: 200, configurable: true });
    Object.defineProperty(xhr, "responseText", { value: resp, configurable: true });
    Object.defineProperty(xhr, "response", { value: resp, configurable: true });
    setTimeout(function () {
      try { if (xhr.onreadystatechange) xhr.onreadystatechange(new Event("readystatechange")); } catch (e) {}
      xhr.dispatchEvent(new Event("load")); xhr.dispatchEvent(new Event("loadend"));
    }, 0);
    return true;
  };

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

  // ---------------------------------------------------------------- the core's socket

  function bareEndpoint(url) { return String(url).replace(/^wss?:\/\//, "").replace(/\?.*$/, ""); }
  function partyOf(url) { var m = /[?&]party_id=([^&]+)/.exec(url); return m ? decodeURIComponent(m[1]) : null; }
  function uiHost() { try { return window.MC && MC.getHost ? MC.getHost() : null; } catch (e) { return null; } }
  function sharedColor(pid, rgb) { var tb = state.pidColors || (state.pidColors = {}); return tb[pid] || (tb[pid] = rgb); }
  var IDENTITY = function () { return { a: 1, b: 0, c: 0, d: 1, sx: 1, sy: 1, tx: 0, ty: 0 }; };

  function GameSocket(url) {
    var self = this;
    this.url = url; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0;
    this.binaryType = "arraybuffer"; this.readyState = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this._ls = {};
    this.link = new CoreLink(url);
    this.boxes = []; this.active = 0;
    this.coreBorder = null;   // the core's frame: the first cell-1 connection's (raw border)
    this.coreCells = {};      // ids the core has now (for a reset)
    this.coreOwn = {}; this.ownEver = {}; this.dead = {};
    this.known = null; this.owner = null;
    this.login1 = null;       // the core's last login (102 type 10): sent again on a new cell-1 connection
    state.socket = this; state.coreUrl = url; state.endpoint = bareEndpoint(url); state.party = partyOf(url);
    state.pidColors = {};
    if (state.party) state.mode = ":party";
    else if (state.mode === ":party" || !state.mode) state.mode = state.findMode || ":ffa";
    this._newBox(0);
  }
  GameSocket.CONNECTING = 0; GameSocket.OPEN = 1; GameSocket.CLOSING = 2; GameSocket.CLOSED = 3;
  GameSocket.prototype.isParty = function () { return !!state.party; };
  GameSocket.prototype.fullUrl = function () {
    // a second connection doesn't carry the first one's captcha token
    return "wss://" + state.endpoint + (state.party ? "?party_id=" + encodeURIComponent(state.party) : "");
  };

  // a connection to the server: socket + translator + its world (core frame)
  GameSocket.prototype._newBox = function (idx, opts) {
    var self = this, t = new Translator(state.endpoint), world = new World();
    opts = opts || {};
    t.modern = true; t.injectNick = false; t.normalize = true; t.colorFor = sharedColor;
    var box = { idx: idx, t: t, world: world, ws: null, wasAlive: false, ids: { alias: {}, claimed: {} }, born: Date.now() };
    box.own = function () { return t.ownIds.map(function (id) { var c = box.ids.alias[id]; return c === undefined ? id : c; }); };
    t.lbOther = function (pid) { var ob = self.boxes[1 - idx]; return !!(ob && ob.t.playerId && ob.t.playerId === pid); };
    // its frame: the first cell-1 connection's frame is the core's; in a party the others only
    // shift (border centres); on public servers they mirror too and wait for theirs (fitFrames)
    t.borderXf = function (b) {
      if (!self.coreBorder) { self.coreBorder = b.slice(); return IDENTITY(); }
      var c = self.coreBorder;
      return { a: 1, b: 0, c: 0, d: 1, sx: 1, sy: 1, tx: Math.round((c[0] + c[2]) / 2 - (b[0] + b[2]) / 2), ty: Math.round((c[1] + c[3]) / 2 - (b[1] + b[3]) / 2) };
    };
    if (this.coreBorder && !this.isParty()) { t.calibrate = true; box.cal = new World(); box.calSince = Date.now(); }
    if (idx === 0) { t.appToCore = true; t.onApp = function () {}; }
    t.onCaptcha = function () { warn("the server asked for a captcha (cell " + (idx + 1) + ")"); };
    t.onReady = function (res) {
      if (t.calibrate) t.fromCore(new Uint8Array([1])).toServer.forEach(function (p) { res.toServer.push(p); }); // look at the top player, like the others
      if (idx === 0 && !self.link.ready) self._fire("message", { type: "message", data: self.link.hello(t.serverVersion, [uiHost()]).buffer });
      if (idx === 0 && self.login1 && opts.restart) res.toServer.push(t.sendApp(self.login1));
      if (opts.onReady) opts.onReady(t, res);
    };
    var full = idx === 0 && !opts.restart ? this.url : this.fullUrl();
    log("connect cell " + (idx + 1), full);
    var ws = box.ws = new RealWS(full);
    if (idx !== 0) ws.__scarz = true; // (bots: see P.bots)
    ws.binaryType = "arraybuffer";
    ws.onopen = function () {
      box.openedAt = Date.now();
      Translator.handshake().forEach(function (p) { ws.send(p); });
      if (idx === 0 && self.readyState === 0) { self.readyState = 1; self._fire("open", { type: "open" }); multibox.attach(self); }
    };
    ws.onerror = function () { if (idx === 0 && self.readyState !== 1) self._fire("error", { type: "error" }); };
    ws.onclose = function (e) {
      if (self.boxes[idx] !== box) return;
      log("cell " + (idx + 1) + " connection closed", e.code, e.reason);
      if (idx === 0) {
        // cell 1's connection went: with cell 2 alive it plays on (a new cell-1 connection comes with Z / Tab)
        var other = self.boxes[1];
        if (other && multibox.alive(other) && self.readyState === 1) { self._closeBox(0); return; }
        self._shut(e.code, e.reason, e.wasClean);
      } else {
        self._closeBox(1);
        // turned away at once: the server takes only so many connections from one IP. Cell 2 comes
        // before the full map's spectators: one of them makes room.
        // (only a connection the server shut before its 241: a refused login closes it after)
        if (!t.ready && (!box.openedAt || Date.now() - box.openedAt < 3000)) fullmap.makeRoom();
        setTimeout(function () { if (state.socket === self && self.readyState === 1) multibox.attach(self); }, 3000);
      }
    };
    box.calibrated = function (xf) {
      var w0 = box.cal; if (!w0) return;
      box.cal = null; t.setXf(xf);
      w0.snapshot(t.ownIds).forEach(function (p) { handle(xfPacket(p, xf)); });
    };
    ws.onmessage = function (e) {
      if (self.boxes[idx] !== box) return;
      var out;
      try { out = t.fromServer(e.data); } catch (err) { warn("rx error", err); return; }
      for (var i = 0; i < out.toServer.length; i++) ws.send(out.toServer[i]);
      for (var j = 0; j < out.toCore.length; j++) {
        if (box.cal) { box.cal.apply(out.toCore[j]); continue; }
        handle(out.toCore[j]);
      }
    };
    function handle(b) { self._handle(box, b); }
    this.boxes[idx] = box;
    return box;
  };

  // a packet from a connection (core frame) -> the core
  GameSocket.prototype._handle = function (box, b) {
    var self = this, idx = box.idx, op = b[0], t = box.t;
    var other = this.boxes[1 - idx];
    if (op === 16 || op === 32 || op === 18) aliasIds(b, box.ids, other ? other.world : null);
    var fmPts = op === 16 && state.socket === this ? fullmap.onBoxCells(box.world, b) : null;
    box.world.apply(b);
    // the spectators' copies where cells of ours just went or came: shown / hidden before this
    // update reaches the core (left to the next 50 ms sweep, a cell leaving our view was gone for
    // 25-50 ms: measured 10 of 31)
    if (fmPts) fullmap.syncAround(fmPts, box.world, b);
    var merged = !!(other && this.boxes[idx] === box && this.known);
    if (op === 16) {
      this._toCore(merged ? mergeForCore(b, idx, [this.boxes[0] && this.boxes[0].world, this.boxes[1] && this.boxes[1].world],
        [this.boxes[0] && this.boxes[0].own(), this.boxes[1] && this.boxes[1].own()], this.known, this.owner,
        { dead: this.dead, ownEver: this.ownEver }) : b);
      if (merged) this._drop(dedupeBoxes(this.boxes, this.known));
      var now = Date.now();
      if (merged && now - (this._ghostAt || 0) >= 250) {
        this._ghostAt = now;
        var coreOwn = {};
        for (var id in this.ownEver) if (this.coreCells[id]) coreOwn[id] = 1;
        var ghosts = findGhosts(coreOwn, this.ghostSince || (this.ghostSince = {}), this.boxes, now);
        if (ghosts.length) { log("multibox: ghost cells", ghosts.join(",")); this._drop(ghosts, true); }
      }
      this._ownFix(now);
    } else if (op === 32) this._toCore(b);
    else if (op === 20) {
      this._toCore(b);
      if (merged) other.own().forEach(function (oid) { self._toCore(new Writer().u8(32).u32(oid).out()); });
    } else if (op === 18) this._resetCore(merged ? other : null);
    else if (op === 64) { if (idx === 0 || !merged) this._toCore(b); }
    else if (op === 69) { if (idx === 0 && isIdentity(t.xf)) { var m69 = this._party69(b); if (m69) this._toCore(m69); } } // party members: only in the core's own frame
    else if (op === 102) { if (idx === 0) this._app1(b); } // account 1
    else if (idx === 0 || !merged) this._toCore(b);  // leaderboard, quests…
    if ((op === 53 || op === 54) && idx === 0) servers.onBoard(t.board);
    if (op === 16 || op === 32 || op === 18 || op === 20) {
      var alive = t.ownIds.length > 0;
      if (box.wasAlive && !alive && this.active === idx) multibox.onDeath(this, idx);
      box.wasAlive = alive;
      // cell 1's game over, held back while cell 2 played: shown once both are dead, dropped when
      // cell 1 plays again
      if (this._held62 && this.boxes[0] && this.boxes[0].wasAlive) this._held62 = null;
      if (this._held62 && !this.boxes.some(function (x) { return x && x.wasAlive; })) { var g = this._held62; this._held62 = null; this._toCore(g); }
    }
    if (op === 16) this._camFix();
  };
  // 69: where the other members of the party are (x, y i32, u32, a string), drawn by the core as
  // an arrow at the screen's edge. Our other cell is one of them: not to the core.
  GameSocket.prototype._party69 = function (b) {
    var other = this.boxes[1], pts = [];
    if (!other) return b;
    other.own().forEach(function (id) { var c = other.world.cells[id]; if (c) pts.push(c); });
    // cell 2 just spawned, its cells not here yet: can't tell its entry apart, none goes (an
    // arrow the core got then stayed, pointing at where cell 2 had been)
    if (other.t.ownIds.length && !pts.length) return null;
    try {
      var out = new Uint8Array(b), dv = new DataView(out.buffer), r = new P.Reader(out, 1), n = r.u16(), cam = zoom.cam;
      for (var i = 0; i < n; i++) {
        var st = r.p, x = r.i32(), y = r.i32(); r.u32(); r.strBytes();
        if (r.p > out.length) return b;
        var ours = pts.some(function (c) { return Math.abs(c.x - x) + Math.abs(c.y - y) < 800 + c.size; });
        if (ours && cam) { dv.setInt32(st, Math.round(cam[0]), true); dv.setInt32(st + 4, Math.round(cam[1]), true); }
      }
      return r.p === out.length ? out : b;
    } catch (e) { return b; }
  };
  // account 1's messages go to the core, but its game over (62: stats, potions) not while cell 2
  // plays on: the site put up its death screen over the game
  GameSocket.prototype._app1 = function (b) {
    var self = this, raw = new Uint8Array(b);
    this._appQ = (this._appQ || Promise.resolve()).then(function () {
      return Account.openEnvelope(raw.subarray(1), inflate).catch(function () { return null; });
    }).then(function (req) {
      if (state.socket !== self || self.readyState !== 1) return;
      var type = req && req[1] ? req[1][0] : 0, b1 = self.boxes[1];
      if (type === 62 && b1 && b1.wasAlive) { self._held62 = raw; log("multibox: cell 1's game over held back (cell 2 plays on)"); return; }
      self._toCore(raw);
    });
  };
  // Safety net for the camera: the core centres on the cells it holds as ours (the plain mean,
  // measured); if its camera stays far from where our live cells are for 1.5 s, something it holds
  // as ours isn't (seen: the camera well above both cells, nothing there). Its list is cleared (20)
  // and our live cells given to it again (32).
  GameSocket.prototype._camFix = function () {
    var cam = zoom.cam, now = Date.now(), pts = [], self = this;
    if (!cam || !this.boxes[1] || !zoom.at || performance.now() - zoom.at > 1000) return;
    this.boxes.forEach(function (b) {
      if (!b || b.cal) return;
      b.own().forEach(function (id) { var c = b.world.cells[id]; if (c && self.coreCells[id]) pts.push({ id: id, c: c }); });
    });
    if (!pts.length) { this._camOff = 0; return; }
    var x = 0, y = 0, r = 0;
    pts.forEach(function (p) { x += p.c.x; y += p.c.y; r = Math.max(r, p.c.size); });
    x /= pts.length; y /= pts.length;
    var d = Math.abs(cam[0] - x) + Math.abs(cam[1] - y);
    if (d < 200 + r / 4) { this._camOff = 0; return; } // (seen: ~500 off, the biggest cell 330 across)
    if (!this._camOff) { this._camOff = now; return; }
    if (now - this._camOff < 1500) return;
    this._camOff = 0;
    log("multibox: the camera was " + Math.round(d) + " off our cells: the core's list of our cells made again (" + pts.length + ")");
    this._toCore(new Uint8Array([20]));
    pts.forEach(function (p) { self._toCore(new Writer().u8(32).u32(p.id).out()); });
  };
  // The core's camera centres on the cells it holds as ours (op 32). A cell of ours taken off the
  // core (a duplicate, a ghost check) and sent again later comes back as anyone's cell: the camera
  // then followed only the other one, far from both (measured: 2900 units off; op 32 again put it
  // back between them at once). Every 100 ms, our live cells the core has get op 32 again if it
  // doesn't hold them as ours.
  GameSocket.prototype._ownFix = function (now) {
    if (now - (this._ownFixAt || 0) < 100) return;
    this._ownFixAt = now;
    var self = this;
    this.boxes.forEach(function (b) {
      if (!b || b.cal) return;
      b.own().forEach(function (id) {
        if (!self.coreCells[id] || self.coreOwn[id] || self.dead[id]) return;
        log("multibox: cell", id, "of cell " + (b.idx + 1) + " is ours again for the core's camera");
        self._toCore(new Writer().u8(32).u32(id).out());
      });
    });
  };
  function isIdentity(xf) { return !xf || (xf.a === 1 && xf.d === 1 && !xf.b && !xf.c && !xf.tx && !xf.ty && (xf.sx || 1) === 1 && (xf.sy || 1) === 1); }

  GameSocket.prototype._toCore = function (b) {
    var op = b[0];
    if (op === 16) {
      var up = cellUpdates(b), cc = this.coreCells, co = this.coreOwn;
      up.gone.forEach(function (g) { delete cc[g]; delete co[g]; });
      up.cells.forEach(function (c) { cc[c.id] = 1; });
    } else if (op === 32 && b.length >= 5) {
      var oid = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(1, true);
      this.coreOwn[oid] = 1; this.ownEver[oid] = 1;
    } else if (op === 20) { this.coreOwn = {}; this.ownEver = {}; }
    if (!this.link.ready || this.readyState !== 1) return;
    var enc = this.link.toCore(b);
    this._fire("message", { type: "message", data: enc.buffer });
  };
  // everything off the core (instead of 18, whose key turn we'd have to guess), then the other
  // connection's world back if there is one
  GameSocket.prototype._resetCore = function (keep) {
    var ids = Object.keys(this.coreCells).map(Number);
    for (var i = 0; i < ids.length; i += 4000) this._toCore(removalPacket(ids.slice(i, i + 4000)));
    this._toCore(new Uint8Array([20]));
    this.coreCells = {}; this.dead = {}; this.ownEver = {}; this.coreOwn = {};
    if (state.socket === this) fullmap.onCoreReset();
    if (this.known) { this.known = {}; this.owner = {}; }
    if (!keep) return;
    var self = this;
    keep.world.snapshot(keep.own()).forEach(function (p) { if (p[0] === 16 || p[0] === 32) self._toCore(p); });
    for (var id in keep.world.cells) { this.known[id] = 1; this.owner[id] = keep.idx; }
  };
  // take cells off the core: duplicates (only ids it shows) or ghosts of ours (always, and not back)
  GameSocket.prototype._drop = function (ids, ghosts) {
    var known = this.known, owner = this.owner, gone = [];
    for (var i = 0; i < ids.length; i++) {
      if (ghosts || (known && known[ids[i]])) gone.push(ids[i]);
      if (known) delete known[ids[i]];
      if (owner) delete owner[ids[i]];
      if (ghosts) this.dead[ids[i]] = 1;
    }
    if (gone.length) this._toCore(removalPacket(gone));
  };
  GameSocket.prototype._startMerge = function () {
    var known = this.known = {}, owner = this.owner = {}, b0 = this.boxes[0];
    if (b0) for (var id in b0.world.cells) { known[id] = 1; owner[id] = 0; }
  };
  GameSocket.prototype._closeBox = function (idx) {
    var box = this.boxes[idx];
    if (!box) return;
    this.boxes[idx] = null;
    box.ws.onmessage = box.ws.onclose = box.ws.onerror = null;
    try { box.ws.close(); } catch (e) {}
    var rest = this.boxes[1 - idx], gone = [];
    for (var id in box.world.cells) if (!rest || !rest.world.cells[id]) gone.push(+id);
    if (gone.length) this._toCore(removalPacket(gone));
    this.known = null;
    if (this.active === idx && rest) { this.active = 1 - idx; multibox.onSwitch(); }
  };
  // Z: only the cell being played gets a new connection and spawns again; the other plays on.
  // Without a second cell alive, the core is cleared and the new connection's frame is the core's.
  GameSocket.prototype.restartBox = function (idx) {
    var self = this, old = this.boxes[idx], other = this.boxes[1 - idx];
    if (this.readyState !== 1 || !old) return false;
    if (other && other.cal) return false;
    var spawn = multibox.spawnPacket(), keepOther = !!(other && multibox.alive(other)), wasActive = this.active === idx;
    log("restart cell", idx + 1, keepOther ? "(the other plays on)" : "");
    this._closeBox(idx);
    if (!keepOther) {
      if (other) this._closeBox(1 - idx);
      this._resetCore(null);
      this.coreBorder = null;
      this.active = 0;
      idx = 0;
    } else this._startMerge();
    var nb = this._newBox(idx, { restart: true });
    if (keepOther) this._startMerge();
    var t0 = Date.now();
    (function wait() {
      if (state.socket !== self || self.boxes[idx] !== nb || Date.now() - t0 > 15000) return;
      if (nb.ws.readyState !== 1 || !nb.t.ready || nb.cal) { setTimeout(wait, 100); return; }
      if (spawn) self._sendTo(nb, spawn);
      if (wasActive || !keepOther) self.switchTo(idx);
      if (!keepOther && multibox.active()) multibox.attach(self);
    })();
    return true;
  };
  // another server, same region and mode (server list): new connections, the core never notices
  GameSocket.prototype.moveTo = function (ep) {
    if (this.readyState !== 1) return false;
    var self = this;
    this._closeBox(1); this._closeBox(0);
    this._resetCore(null);
    this.coreBorder = null; this.active = 0; state.pidColors = {};
    state.endpoint = ep;
    this._toCore(new Uint8Array([20]));
    this._newBox(0, { restart: true, onReady: function () { if (multibox.active()) setTimeout(function () { multibox.attach(self); }, 300); } });
    return true;
  };
  GameSocket.prototype._sendTo = function (box, u8) {
    if (!box || !box.ws || box.ws.readyState !== 1) return;
    var out = box.t.fromCore(u8);
    for (var i = 0; i < out.toServer.length; i++) box.ws.send(out.toServer[i]);
  };
  GameSocket.prototype.switchTo = function (idx) {
    if (!this.boxes[idx] || idx === this.active) return false;
    this.active = idx; multibox.onSwitch(); return true;
  };
  GameSocket.prototype.framesPending = function () { return !!(this.boxes[1] && this.boxes[1].cal); };
  GameSocket.prototype.send = function (data) {
    if (this.readyState !== 1) return;
    var u8 = this.link.fromCore(data instanceof ArrayBuffer ? data : new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength));
    if (!u8 || !u8.length) return; // its FE/FF: ours went out already
    var op = u8[0];
    if (op === 102) {
      try { var env = pbDecode(u8.subarray(1)), req = env[2] && pbDecode(env[2][0]); if (req && req[1] && req[1][0] === 10) { this.login1 = new Uint8Array(u8.subarray(1)); log("cell 1 login (the site's)", P.loginShape ? P.loginShape(this.login1) : ""); } } catch (e) {}
      this._sendTo(this.boxes[0], u8);
      return;
    }
    if (op === 0) { this._spawn(new Uint8Array(u8)); return; }
    this._sendPlain(u8);
  };
  // Play: right after connecting on a public server, a moment more (up to 4.5 s) for cell 2's frame
  GameSocket.prototype._spawn = function (u8) {
    var self = this;
    if (this._holdUntil && Date.now() < this._holdUntil && this.framesPending()) { setTimeout(function () { self._spawn(u8); }, 100); return; }
    multibox.onSpawn(this, u8);
    this._sendPlain(u8);
  };
  // a plain packet from the core to the cell being played
  GameSocket.prototype._sendPlain = function (u8) {
    var box = this.boxes[this.active] || this.boxes[0];
    if (u8[0] === 16 && u8.length >= 13) u8 = mouseFix(u8);
    if (u8[0] === 16 && box && u8.length >= 13) box.lastMouse = new Uint8Array(u8.subarray(0, 13));
    this._sendTo(box, u8);
  };
  GameSocket.prototype._shut = function (code, reason, clean) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this._closeBox(1); this._closeBox(0);
    this._fire("close", { type: "close", code: code || 1000, reason: reason || "", wasClean: !!clean });
  };
  GameSocket.prototype.close = function (c, r) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    var self = this;
    this._closeBox(1); this._closeBox(0);
    setTimeout(function () { self._shut(c || 1000, r, true); }, 0);
  };
  GameSocket.prototype.addEventListener = function (tp, fn) { (this._ls[tp] = this._ls[tp] || []).push(fn); };
  GameSocket.prototype.removeEventListener = function (tp, fn) { var a = this._ls[tp]; if (!a) return; var i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); };
  GameSocket.prototype._fire = function (tp, ev) {
    var h = this["on" + tp];
    if (typeof h === "function") { try { h.call(this, ev); } catch (e) { console.error(e); } }
    var a = this._ls[tp]; if (a) for (var i = 0; i < a.length; i++) { try { a[i].call(this, ev); } catch (e2) { console.error(e2); } }
  };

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

  // a socket the core opened before this script was there (boot.js held it): it becomes ours
  GameSocket.adopt = function (p) {
    var keep = { onopen: p.onopen, onmessage: p.onmessage, onclose: p.onclose, onerror: p.onerror, _ls: p._ls };
    Object.setPrototypeOf(p, GameSocket.prototype);
    GameSocket.call(p, p.url);
    for (var k in keep) if (keep[k]) p[k] = keep[k];
    return p;
  };
  boot.GameSocket = GameSocket;
  (function () { var list = boot.pending; boot.pending = []; list.forEach(function (p) { if (!p._closed) GameSocket.adopt(p); }); })();
  P.GameSocket = GameSocket;

  function inflate(u8) {
    var ds = new DecompressionStream("deflate");
    return new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  // ---------------------------------------------------------------- multibox
  // Late2016agar's: cell 2 on a second connection, Tab switches (and spawns a dead cell), the cell
  // not played heads for the last point the mouse gave it, Play is cell 1.
  var multibox = P.multibox = (function () {
    var spawnPacket = null, token2 = null, user2 = null, kicked2 = false, refused2 = null;
    var LOGIN_REFUSED = { 9: "unreachable realm", 11: "not authorized by realm", 12: "bad request" };
    function active() { return !!settings.multibox; }
    function sock() { var s = state.socket; return s && s.readyState === 1 ? s : null; }
    function alive(box) { return !!(box && box.t.ownIds.length); }
    function getToken(interactive) {
      var p = settings.account2;
      if (p === "facebook") {
        // A fresh token from Facebook every time (getLoginStatus with force): the one the SDK keeps
        // (getAuthResponse) can be expired, which the server refuses as "not authorized by realm".
        // The site's own login: FB.login with this scope, the access token, realm 2.
        if (!window.FB) return Promise.resolve(null);
        var known = FB.getAuthResponse && FB.getAuthResponse();
        // no session: the login window, right away (still inside the click, or it's blocked)
        if (interactive && !(known && known.accessToken)) {
          return new Promise(function (res) { FB.login(function (r2) { res(r2 && r2.authResponse ? r2.authResponse.accessToken : null); }, { scope: "public_profile,email,user_friends", auth_type: "rerequest" }); });
        }
        return new Promise(function (res) {
          var done = false, t = setTimeout(function () { if (!done) { done = true; res(null); } }, 8000);
          FB.getLoginStatus(function (r) { if (done) return; done = true; clearTimeout(t); res(r && r.status === "connected" && r.authResponse ? r.authResponse.accessToken : null); }, true);
        });
      }
      if (p === "google") {
        var auth2 = window.gapi && gapi.auth2 && gapi.auth2.getAuthInstance && gapi.auth2.getAuthInstance();
        if (!auth2) return Promise.resolve(null);
        var signed = auth2.isSignedIn.get();
        var go = signed ? Promise.resolve(auth2.currentUser.get()) : interactive ? auth2.signIn() : Promise.resolve(null);
        return go.then(function (u) { return u ? u.reloadAuthResponse().then(function (a) { return a.id_token; }) : null; }).catch(function () { return null; });
      }
      return Promise.resolve(null);
    }
    // maplus_debug: what a login request holds, the token left out (its length only), to compare
    // the site's (cell 1) with ours (cell 2)
    function loginShape(p) {
      try {
        var env = pbDecode(p), req = pbDecode(env[2][0]), l = pbDecode(req[10][0]), out = { env: Object.keys(env), req: Object.keys(req) };
        Object.keys(l).forEach(function (k) {
          out[k] = l[k].map(function (v) {
            if (typeof v === "number") return v;
            if (k === "3") { var tk = pbDecode(v), o = {}; Object.keys(tk).forEach(function (j) { o[j] = tk[j].map(function (x) { return typeof x === "number" ? x : "len " + x.length; }); }); return o; }
            var d = pbDecode(v), o2 = {}; Object.keys(d).forEach(function (j) { o2[j] = d[j].map(function (x) { return typeof x === "number" ? x : pbStr(x); }); }); return o2;
          });
        });
        return JSON.stringify(out);
      } catch (e) { return "?"; }
    }
    P.loginShape = loginShape;
    function sendLogin2(box) {
      if (!token2 || kicked2 || refused2 || !box || !box.t.ready || box.ws.readyState !== 1) return;
      var lr = Account.loginRequest(settings.account2, token2);
      box.ws.send(box.t.sendApp(lr));
      log("cell 2 login sent (" + settings.account2 + ")", loginShape(lr));
    }
    function onApp2(box) {
      return function (payload) {
        Account.openEnvelope(payload, inflate).then(function (req) {
          if (!req || !req[1]) return;
          var type = req[1][0];
          if (type === 30 && req[30]) {
            var ping = pbDecode(req[30][0]);
            if (box.ws.readyState === 1) box.ws.send(box.t.sendApp(Account.pong(ping[1] ? ping[1][0] : 0)));
          } else if (type === 11) {
            var u = Account.parseLoginResponse(req);
            if (u) { u.boostsAt = u.timedAt = Date.now(); user2 = u; log("cell 2 logged in as", u.name); ui.refresh(); }
          } else if (type === 20) {
            var d = req[20] ? pbDecode(req[20][0]) : {}, why = d[1] ? d[1][0] : 0;
            if (why === 3) { kicked2 = true; warn("cell 2: that account logged in elsewhere; cell 2 plays as a guest"); }
            else if (LOGIN_REFUSED[why]) { refused2 = LOGIN_REFUSED[why]; warn("cell 2: login refused (" + refused2 + ")"); }
            ui.refresh();
          } else if (account2.update(user2, type, req)) ui.refresh();
        }).catch(function () {});
      };
    }
    function attach(s) {
      if (!active() || !s || s.boxes[1] || s.readyState !== 1 || !s.boxes[0]) return;
      // cell 2's frame is found from cell 1's: wait for cell 1's border
      if (!s.coreBorder) { if (!s._attachWait) s._attachWait = setTimeout(function () { s._attachWait = null; if (state.socket === s) attach(s); }, 300); return; }
      // on public servers both look at the top player at first, so they see the same food
      if (!s.isParty() && !alive(s.boxes[0])) s._sendTo(s.boxes[0], new Uint8Array([1]));
      var box = s._newBox(1, { onReady: function (t, res) {
        if (token2 && !kicked2 && !refused2) { var lr2 = Account.loginRequest(settings.account2, token2); res.toServer.push(t.sendApp(lr2)); log("cell 2 login sent", loginShape(lr2)); }
      } });
      box.t.onApp = onApp2(box);
      s._startMerge();
      if (!s.isParty()) s._holdUntil = Date.now() + 4500;
      if (settings.account2 !== "guest" && !token2) getToken(false).then(function (tk) { token2 = tk; sendLogin2(box); ui.refresh(); });
      ui.refresh();
    }
    function onSpawn(s, u8) {
      spawnPacket = new Uint8Array(u8);
      if (s.active !== 0 && s.boxes[0] && !alive(s.boxes[0]) && !alive(s.boxes[1])) s.switchTo(0);
      // cell 1's connection was dropped while cell 2 played: a new one for Play
      if (!s.boxes[0] && s.boxes[1]) { s._newBox(0, { restart: true }); s._startMerge(); s.switchTo(0); }
    }
    function onDeath(s, idx) {
      var other = s.boxes[1 - idx];
      if (!active() || !alive(other)) return false;
      s.switchTo(1 - idx);
      return true;
    }
    function swap() {
      var s = sock(); if (!s || !active()) return;
      var other = s.boxes[1 - s.active];
      if (!other) { if (s.active === 1 && !s.boxes[0]) { s._newBox(0, { restart: true }); s._startMerge(); } return; }
      if (other.cal) { log("multibox: cell " + (other.idx + 1) + " is still finding its frame"); return; }
      if (!alive(other)) {
        if (!spawnPacket || !alive(s.boxes[s.active])) return;
        s._sendTo(other, spawnPacket);
      }
      s.switchTo(other.idx);
    }
    function set(on, account, interactive, force) {
      var changed = account && account !== settings.account2;
      if (account) settings.account2 = account;
      settings.multibox = !!on; saveSettings();
      if (changed || force) { token2 = null; kicked2 = false; refused2 = null; user2 = null; }
      var s = sock();
      if (settings.account2 !== "guest" && !token2) {
        getToken(!!interactive).then(function (tk) {
          token2 = tk;
          if (!tk && interactive) alert("Cell 2 couldn't log in with " + settings.account2 + " (window closed or blocked). It plays as a guest.");
          var b = state.socket && state.socket.boxes[1];
          if (b) sendLogin2(b);
          ui.refresh();
        });
      }
      if (s) {
        if (active() && !s.boxes[1]) attach(s);
        else if (!active() && s.boxes[1]) s._closeBox(1);
        else if (changed && s.boxes[1]) { s._closeBox(1); attach(s); }
      }
      ui.refresh();
    }
    // the cell nobody controls keeps heading for the last point the mouse gave it
    setInterval(function () {
      var s = sock(); if (!s || !active()) return;
      for (var i = 0; i < 2; i++) {
        var box = s.boxes[i];
        if (!box || i === s.active || !alive(box) || !box.lastMouse) continue;
        s._sendTo(box, box.lastMouse);
      }
    }, 500);
    function onSwitch() { ui.refresh(); }
    function send2(payload) {
      var s = state.socket, b = s && s.boxes && s.boxes[1];
      if (!b || !b.ws || b.ws.readyState !== 1 || !b.t.ready) return false;
      b.ws.send(b.t.sendApp(payload));
      return true;
    }
    function status() {
      return settings.account2 === "guest" ? "guest" : refused2 ? "refused by agar.io: " + refused2 : kicked2 ? "logged in elsewhere" :
        user2 ? user2.name : token2 ? "logging in…" : "not logged in";
    }
    return { active: active, alive: alive, attach: attach, onSpawn: onSpawn, onDeath: onDeath, swap: swap, set: set, onSwitch: onSwitch,
      spawnPacket: function () { return spawnPacket ? new Uint8Array(spawnPacket) : null; },
      user2: function () { return kicked2 ? null : user2; }, send2: send2, status: status,
      testUser2: function (u) { user2 = u; ui.refresh(); } };
  })();

  // cell 2's account data, kept up to date from its server's messages
  var account2 = P.account2 = {
    update: function (u, type, req) {
      var b = req[type] && req[type][0];
      if (!u || !b) return false;
      if (type === 75) Account.walletUpdates(b).forEach(function (w) { u.wallet[w.productId] = w.amount; });
      else if (type === 81) (pbDecode(b)[1] || []).forEach(function (x) { var s = pbDecode(x); if (s[2] && s[2][0] === 1) u.skin = pbStr(s[3] && s[3][0]); });
      else if (type === 111) { var te = pbDecode(b); if (te[1]) { var ev = Account.timedEvent(te[1][0]); u.timed[ev.eventId] = ev.seconds; u.timedAt = Date.now(); } }
      else if (type === 113) {
        var br = pbDecode(b);
        if (br[1]) { var bi = Account.boostItem(br[1][0]); syncBoosts(u); u.boosts = u.boosts.filter(function (x) { return x.productId !== bi.productId; }); if (bi.seconds > 0) u.boosts.push(bi); }
      } else if (type === 62) { var go = pbDecode(b); if (go[5]) u.stats = Account.userStats(go[5][0]); }
      else return false;
      return true;
    }
  };
  function syncBoosts(u) {
    if (!u) return;
    var now = Date.now(), dt = (now - (u.boostsAt || now)) / 1000;
    u.boosts = u.boosts.map(function (b) { return { productId: b.productId, seconds: b.seconds - dt }; }).filter(function (b) { return b.seconds > 0; });
    u.boostsAt = now;
  }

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
        // (the lite extension draws them all: P.fullmapOurs, the core keeps the site's quality)
        var px = c.size * 2 * zs;
        if (P.fullmapOurs || (e.lay ? px < SMALL_OUT : px < SMALL_IN)) {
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
      // (the lite extension hands the core none of the full map's cells, P.fullmapOurs: the core
      // keeps the site's quality, jelly on our cells)
      var want = !!settings.fullmap && !P.fullmapOurs;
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

  // Debugging dented cells (the core squashes a cell's outline where another cell it has lies on
  // it): MAPlus.overlaps(10) watches for 10 s and lists, once each, pairs of big cells the core has
  // under different ids that sit on top of each other, with where each came from.
  P.overlaps = function (sec) {
    var dec = typeof TextDecoder !== "undefined" ? new TextDecoder() : null, found = {}, rows = [], t0 = Date.now();
    function nm(c) { try { return c.name && c.name.length && dec ? dec.decode(c.name) : ""; } catch (e) { return ""; } }
    var timer = setInterval(function () {
      var s = state.socket;
      if (!s || Date.now() - t0 > (sec || 10) * 1000) {
        clearInterval(timer);
        if (rows.length) console.table(rows); else console.log("[maplus] overlaps: none found");
        return;
      }
      var all = [];
      s.boxes.forEach(function (b) {
        if (!b) return;
        var own = b.own();
        for (var id in b.world.cells) if (s.coreCells[id]) all.push({ id: +id, src: "cell " + (b.idx + 1) + (own.indexOf(+id) >= 0 ? " (ours)" : ""), c: b.world.cells[id] });
      });
      fullmap.shownList().forEach(function (e) { all.push(e); });
      var big = all.filter(function (e) { return e.c.size >= 40; });
      for (var i = 0; i < big.length; i++) for (var j = i + 1; j < big.length; j++) {
        var A = big[i], B = big[j];
        if (A.id === B.id) continue;
        var d = Math.hypot(A.c.x - B.c.x, A.c.y - B.c.y), lo = Math.min(A.c.size, B.c.size), hi = Math.max(A.c.size, B.c.size);
        if (d > hi + lo * 0.4 || d < hi - lo) continue; // not cutting into each other, or one inside the other (being eaten)
        var key = Math.min(A.id, B.id) + "-" + Math.max(A.id, B.id);
        if (found[key]) continue;
        found[key] = 1;
        rows.push({ a: A.id, aFrom: A.src, aName: nm(A.c), aSize: A.c.size, b: B.id, bFrom: B.src, bName: nm(B.c), bSize: B.c.size, dist: Math.round(d) });
      }
    }, 100);
    return "watching for " + (sec || 10) + " s…";
  };

  // ---------------------------------------------------------------- bots (ScarzBots)
  // Bots on their own connections to our server want where the played cell is heading: the mouse
  // the core sends for it, in the core's frame, made relative to the map's centre (each bot adds its
  // own map's centre: in a party every connection's map is only shifted). null while not playing.
  P.bots = window.__maplusBots = {
    mouse: function () {
      var s = state.socket, b = s && s.readyState === 1 ? (s.boxes[s.active] || s.boxes[0]) : null, B = s && s.coreBorder;
      if (!b || !b.lastMouse || !B) return null;
      var dv = new DataView(b.lastMouse.buffer, b.lastMouse.byteOffset, 13);
      return { x: dv.getInt32(1, true) - (B[0] + B[2]) / 2, y: dv.getInt32(5, true) - (B[1] + B[3]) / 2 };
    },
    server: function () { var s = state.socket; return s && s.readyState === 1 ? s.fullUrl() : null; },
    mode: function () { return state.mode; }
  };

  // ---------------------------------------------------------------- bottom ad's space
  // The site keeps the bottom 90 px for an ad (#canvas height: 100% - --bottom-banner-height). With
  // the ad blocked (or not there) that was a black bar: the game goes down to the bottom then.
  (function () {
    var css = null;
    function adShown() {
      var el = document.getElementById("agar-io_970x90");
      if (!el) return false;
      var r = el.getBoundingClientRect();
      return r.height > 20 && r.width > 100 && getComputedStyle(el).visibility !== "hidden";
    }
    setInterval(function () {
      if (!document.head) return;
      var free = !adShown();
      if (free && !css) {
        css = document.createElement("style");
        css.textContent = "html{--bottom-banner-height:0px!important}";
        document.head.appendChild(css);
        window.dispatchEvent(new Event("resize")); // the core sizes its canvas again
      } else if (!free && css) { css.remove(); css = null; window.dispatchEvent(new Event("resize")); }
    }, 1000);
  })();

  // ---------------------------------------------------------------- bots: loaded when turned on
  // src/bots.js comes with this script's files; a loader from before v0.1.16 only brings proto.js and
  // plus.js, so with Bots on and no bots in the page, this release's bots.js is fetched.
  (function () {
    var loading = false;
    setInterval(function () {
      if (!settings.bots || window.__scarzBotsLoaded || loading) return;
      loading = true;
      fetch("https://cdn.jsdelivr.net/gh/melozito4/modern-agar-plus@v" + CFG.version + "/src/bots.js")
        .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
        .then(function (code) {
          if (window.__scarzBotsLoaded || code.toLowerCase().indexOf("</" + "script") >= 0) return;
          var el = document.createElement("script"); el.textContent = code; document.head.appendChild(el); el.remove();
        })
        .catch(function (e) { warn("bots not loaded", e); setTimeout(function () { loading = false; }, 10000); });
    }, 1000);
  })();

  // ---------------------------------------------------------------- server list
  var servers = P.servers = (function () {
    var list = [], key = "", scanning = false, probeQ = [], probing = false, note = "";
    function curKey() { return (state.region || "") + (state.mode || ""); }
    function scan() {
      if (scanning || !state.region || !state.mode) return;
      key = curKey();
      if (state.mode === ":party") { list = []; note = "A party plays on its own server: friends join it with the party code."; ui.refresh(); return; }
      note = ""; scanning = true;
      var region = state.region, mode = state.mode, found = {}, asks = 0;
      ui.refresh();
      function batch() {
        var ps = [];
        for (var i = 0; i < 6; i++) ps.push(masterPost("v4/findServer", P.bouncerBody(region, mode)).then(function (j) { var ep = endpointOf(j); found[ep] = 1; }).catch(function () {}));
        asks += 6;
        return Promise.all(ps).then(function () { return asks < 24 ? batch() : null; });
      }
      batch().then(function () {
        scanning = false;
        if (curKey() !== region + mode) { scan(); return; }
        var old = {};
        list.forEach(function (e) { old[e.ep] = e; });
        list = Object.keys(found).sort().map(function (ep) { return old[ep] || { ep: ep, top: null }; });
        ui.refresh();
        probeQ = list.slice(); probeNext();
      });
    }
    // a server's top 3: connect, read the first leaderboard, close (one at a time)
    function probeNext() {
      if (probing) return;
      var e = probeQ.shift(); if (!e) return;
      if (e.ep === state.endpoint && state.socket && state.socket.readyState === 1) { probeNext(); return; }
      probing = true;
      var t = new Translator(e.ep), ws, done = false;
      t.modern = true;
      function finish() {
        if (done) return; done = true; probing = false; e.tried = true;
        try { ws.onmessage = ws.onclose = ws.onerror = null; ws.close(); } catch (er) {}
        ui.refresh(); setTimeout(probeNext, 200);
      }
      try { ws = new RealWS("wss://" + e.ep); ws.__scarz = true; } catch (er) { finish(); return; }
      ws.binaryType = "arraybuffer";
      ws.onopen = function () { Translator.handshake().forEach(function (p) { ws.send(p); }); };
      ws.onmessage = function (m) {
        var out; try { out = t.fromServer(m.data); } catch (er) { return; }
        out.toServer.forEach(function (p) { if (ws.readyState === 1) ws.send(p); });
        if (t.board) { e.top = t.board.slice(0, 10).map(function (x) { return x.name || "An unnamed cell"; }); e.at = Date.now(); finish(); }
      };
      ws.onclose = ws.onerror = finish;
      setTimeout(finish, 3500);
    }
    function onBoard(board) {
      if (!board) return;
      var e = list.filter(function (x) { return x.ep === state.endpoint; })[0];
      if (!e) return;
      var now = Date.now();
      if (e.at && now - e.at < 2000) return;
      e.top = board.slice(0, 10).map(function (x) { return x.name || (x.me ? "(you)" : "An unnamed cell"); }); e.at = now; ui.refresh();
    }
    function pick(ep) {
      state.pick = { region: state.region, mode: state.mode, ep: ep };
      ui.refresh();
      var s = state.socket;
      if (ep === state.endpoint && s && s.readyState === 1) return;
      log("server list: playing on", ep);
      if (s && s.readyState === 1) s.moveTo(ep);
      else if (window.core && window.core.connect) window.core.connect("wss://" + ep);
    }
    setInterval(function () { if (state.region && state.mode && curKey() !== key) scan(); }, 1000);
    return { scan: scan, pick: pick, onBoard: onBoard, list: function () { return list; }, scanning: function () { return scanning; }, note: function () { return note; } };
  })();

  // ---------------------------------------------------------------- canvas: frame rate, zoom, ring
  var fps = P.fps = { frames: 0, value: 0, rings: 0 };
  // applied: our zoom factor in the last frame drawn (1 = the core's own view); s, cam: the scale
  // and camera the world was drawn with; canvas: the core's
  var zoom = P.zoom = { extra: 1, goal: 1, cam: null, s: 1, natural: 0, applied: 1, canvas: null };

  // The mouse with our zoom. The core turns the cursor into a point of the map with its own scale
  // (measured: at zoom 0.2 the point it sent was 5x closer to the centre than the cursor), so far
  // from the centre the cell went somewhere else. Like the 2016 client: the point under the cursor,
  // from the scale and camera the last frame was drawn with.
  var cursor = P.cursor = { x: 0, y: 0, at: 0 };
  window.addEventListener("mousemove", function (e) { cursor.x = e.clientX; cursor.y = e.clientY; cursor.at = performance.now(); }, true);
  function mouseFix(u8) {
    var e = zoom.applied, cv = zoom.canvas, cam = zoom.cam;
    if (e === 1 || !cv || !cam || !(zoom.s > 0)) return u8;
    var out = new Uint8Array(u8), dv = new DataView(out.buffer), p;
    if (cursor.at) {
      var r = cv.getBoundingClientRect();
      if (!r.width || !r.height) return u8;
      var px = (cursor.x - r.left) * cv.width / r.width, py = (cursor.y - r.top) * cv.height / r.height;
      p = [cam[0] + (px - cv.width / 2) / zoom.s, cam[1] + (py - cv.height / 2) / zoom.s];
    } else { // no cursor yet: the core's point, at our scale
      p = [cam[0] + (dv.getInt32(1, true) - cam[0]) / e, cam[1] + (dv.getInt32(5, true) - cam[1]) / e];
    }
    dv.setInt32(1, Math.round(p[0]), true); dv.setInt32(5, Math.round(p[1]), true);
    return out;
  }
  P.mouseFix = mouseFix;
  var ring = P.ring = { targets: null, matched: 0 };
  var PINK = "#ff4fb4";
  P.beforeFrame = P.beforeFrame || [];
  (function () {
    var rAF = boot.rAF, pending = null, next = 0, drew = false, idle = null;
    // The site caps the core at 25 fps in the menu (core.setFpsCap(25)): its loop then returns
    // without drawing most of the time. Only frames it drew count, and after one it didn't draw the
    // next try waits a millisecond (a MessageChannel loop would spin a CPU core for nothing).
    function frame(cb, t) {
      drew = false;
      ring.targets = ringTargets();
      ring.matched = 0;
      ringHooks(!!ring.targets);
      for (var hi = 0; hi < P.beforeFrame.length; hi++) { try { P.beforeFrame[hi](); } catch (er) {} }
      zoomFrame = true;
      try { cb(t); } finally { fps.rings = ring.targets ? ring.matched : 0; ring.targets = null; zoomFrame = false; zoomRestore(); }
      if (drew) fps.frames++;
      return drew;
    }
    var chan = new MessageChannel();
    chan.port1.onmessage = function () {
      var cb = pending; if (!cb) return;
      var now = performance.now(), cap = +settings.fps || 0;
      if (cap < UNCAPPED && now < next) { chan.port2.postMessage(0); return; }
      pending = null;
      if (cap < UNCAPPED) next = Math.max(next + 1000 / cap, now - 1000 / cap);
      idle = !frame(cb, now);
    };
    function kick() { if (idle) setTimeout(function () { chan.port2.postMessage(0); }, 1); else chan.port2.postMessage(0); }
    // the core's loop (boot.js tells it apart): uncapped or capped on a MessageChannel, or vsync
    boot.onFrame = function (cb) {
      if (!+settings.fps || document.hidden) return rAF(function (t) { frame(cb, t); });
      pending = cb; kick();
      return 0;
    };

    // Unlimited zoom. The core zooms out only so far (its scale stays >= canvas width / 1920) and
    // only draws what that view holds. Its scale lives in its memory (two f64 copies, found by value:
    // the scale it hands ctx.scale): at the first ctx.scale of a frame (the HUD's, after the core
    // worked the scale out, before it draws the world and picks what's in view) both copies get
    // natural x e; at the end of the frame the natural value goes back, so it never compounds. The
    // core then draws and picks cells for that scale, and maps the mouse with it (measured: the
    // mouse it sends is the point under the cursor as shown).
    var mainCtx = null, zoomFrame = false, zoomAddr = null, zoomNat = null, zoomSet = false;
    // each hooked context's switch for the pink ring's hooks (see hook)
    var hooked = [];
    function ringHooks(on) { for (var i = 0; i < hooked.length; i++) hooked[i](on); }
    function zoomNow() { return settings.zoom ? zoom.extra : 1; }
    // the wheel sets zoom.goal; zoom.extra follows it smoothly, frame by frame (like the core's own)
    var zoomT = 0, outCheck = null;
    function zoomStep() {
      var now = performance.now(), dt = Math.min(0.1, (now - (zoomT || now)) / 1000);
      zoomT = now;
      if (!settings.autoZoom) return; // (zoomStart: a fixed view, the wheel's)
      if (!settings.zoom) { zoom.goal = zoom.extra = 1; return; }
      var g = zoom.goal, x = zoom.extra;
      if (x === g) return;
      x += (g - x) * (1 - Math.exp(-dt * 12));
      zoom.extra = Math.abs(x - g) < 0.0005 ? g : x;
    }
    // where to look for the scale: its block sat at 36552 every time; the first MB is scanned often
    // (cheap), the whole memory only now and then (~30 ms)
    // (now: right away, after the block was lost)
    function scan(F, now) {
      var t = performance.now();
      if (!zoom.s || !zoom.cam || (!now && t - (zoom.scanAt || 0) < 250)) return null;
      zoom.scanAt = t;
      var full = !now && t - (zoom.fullAt || 0) > 10000;
      if (full) zoom.fullAt = t;
      // the core's own scale now: the one last drawn, without our zoom in it (the last one read from
      // the block went stale once it was lost: a cell that grew, died or respawned changed the
      // scale, and the block was never found again: no more zoom out)
      var sv = zoom.s / (zoom.sApplied || 1);
      return findZoomAddr(full ? F : F.subarray(0, Math.min(F.length, 131072)), sv, zoom.cam);
    }
    function f64() { var m = wasm.memory; return m ? (zoom.F && zoom.F.buffer === m.buffer ? zoom.F : (zoom.F = new Float64Array(m.buffer))) : null; }
    // [target scale, target camera x, y, scale, camera x, y] (measured: at 36552 in today's core).
    // Found by the camera (the current one is close to where the core drew last frame) and the
    // scale (close to the core's own: it changes every frame while zooming or growing). The target
    // camera can be thousands of units off the current one for a moment: the centre of our cells
    // jumps when one of them spawns or dies (asking for both close together lost the block then,
    // and the frames went without our zoom until it was found again: sudden zoom-ins).
    function camDist(a, b, cam) { return Math.min(Math.abs(a - cam[0]) + Math.abs(b - cam[1]), Math.abs(a + cam[0]) + Math.abs(b + cam[1])); }
    function onMap(v) { return v === v && Math.abs(v) < 50000; }
    // still the core's view: sane scales (the current one near the last read: it moves smoothly)
    // and cameras on the map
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
        // not near the map's centre: there the camera matches tables of small numbers
        if (d > 1500 || Math.abs(x) + Math.abs(y) < 50 || !(F[i - 3] > sv * 0.25 && F[i - 3] < sv * 4)) continue;
        if (d < bestD) { bestD = d; best = [i - 3, i]; }
      }
      return best;
    }
    function okScale(v) { return v > 0.001 && v < 100; }
    // A block that isn't the core's view (any more), where our zoom written did nothing: its camera
    // far from the one the world is drawn at (3 frames running), or frozen while that one moves
    // (60 frames). Close isn't enough to say it is: with two cells the drawn camera is a unit or two
    // off the block's, and right after a spawn 1600 (an exact match dropped it every few frames).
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
      log("zoom: the block at " + zoomAddr[0] * 8 + " isn't the core's view (camera " + Math.round(d) + " off, frozen " + frozen + ")");
      badCam = frozen = 0;
      zoomAddr = null; zoom.scanAt = 0;
    }
    function zoomStart() {
      zoomFrame = false;
      zoom.applied = 1;
      var F = f64();
      if (!F) return;
      zoomStep();
      if (zoomAddr && !zoomAddrOk(F)) {
        zoomAddr = null;
        if (settings.zoom) { zoomAddr = scan(F, true); log("zoom: the core's scale lost, " + (zoomAddr ? "found again at " + zoomAddr[0] * 8 : "not found")); }
      }
      // found ahead of time (while playing), so the wheel's hand-over doesn't wait for it
      if (!zoomAddr && (settings.zoom || !settings.autoZoom)) { zoomAddr = scan(F); if (zoomAddr) log("zoom: the core's scale at", zoomAddr[0] * 8); }
      if (!zoomAddr) return;
      // the core's own zoom at its limit: its target scale didn't move a few frames after the wheel
      if (outCheck && fps.frames >= outCheck.frame) {
        if (F[zoomAddr[0]] >= outCheck.t0 * 0.99 && zoom.goal === 1) zoom.goal = Math.max(0.03, Math.pow(0.9, outCheck.n));
        outCheck = null;
      }
      var e = zoomNow();
      zoom.natural = F[zoomAddr[1]];
      // Auto zoom off (the default): the core zooms out on its own as a cell grows; here the view's
      // scale stays where it is (zoom.view), and only the wheel moves it (zoom.viewGoal, reached
      // smoothly). The core's own scale is put back by the factor between the two, every frame.
      if (!settings.autoZoom) {
        var nat = zoom.natural, now = performance.now(), dt = Math.min(0.1, (now - (zoom.viewT || now)) / 1000);
        zoom.viewT = now;
        if (!(zoom.view > 0)) zoom.view = zoom.viewGoal = nat;
        if (zoom.view !== zoom.viewGoal) {
          zoom.view += (zoom.viewGoal - zoom.view) * (1 - Math.exp(-dt * 12));
          if (Math.abs(zoom.view - zoom.viewGoal) < zoom.viewGoal * 0.0005) zoom.view = zoom.viewGoal;
        }
        e = zoom.extra = zoom.goal = zoom.view / nat;
      }
      if (e === 1) return;
      zoomNat = [F[zoomAddr[0]], F[zoomAddr[1]]];
      F[zoomAddr[0]] = zoomNat[0] * e; F[zoomAddr[1]] = zoomNat[1] * e;
      zoomSet = zoomAddr; zoom.applied = e;
    }
    // The background grid: the core draws it before the world, in screen space (scale(natural),
    // translate(-its phase), fillRect with a 50-unit pattern over the screen plus one square), so
    // it kept the core's own scale. With our zoom: the same, scaled by it around the screen's
    // centre (where the camera is), over the whole screen. Squares under 8 px fade, under 2.5 px
    // there's no grid (a grey wash). The pattern is the background too: under the faded lines goes
    // the inside of one square, blown up over the screen (a see-through canvas showed the site's
    // menu background, pale circles). With the grid off (Settings): only that background.
    function gridFill(ctx, fr, w) {
      var e = zoomSet ? zoom.applied : 1, m = ctx.getTransform(), W = ctx.canvas.width, H = ctx.canvas.height;
      var G = w - W / m.a;
      if (!(G > 1 && G < 1000)) G = 50;
      var px = settings.grid ? G * m.a * e : 0;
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
      var M = ctx.getTransform();
      fr.call(ctx, -M.e / M.a, -M.f / M.d, W / M.a, H / M.d);
      ctx.restore();
    }
    function zoomRestore() {
      if (!zoomSet) return;
      var at = zoomSet, F = f64(); // where it was written (the block may have been dropped since)
      zoomSet = false;
      if (F) { F[at[0]] = zoomNat[0]; F[at[1]] = zoomNat[1]; }
    }
    // The cells the canvas hooks look for, with two cells: the played one's (pink ring) and cell 2's.
    // The core paints every cell it has as ours with the skin of the site's account (cell 1's): a
    // cell of cell 2 gets its own skin instead (the one its server sends, or its account's), or none.
    var latin = function (b) { var t = ""; for (var i = 0; i < b.length; i++) t += String.fromCharCode(b[i]); return t; };
    function ringTargets() {
      var s = state.socket;
      if (!s || s.readyState !== 1 || !s.boxes[1] || !s.boxes[0]) return null;
      var out = [];
      s.boxes.forEach(function (box) {
        if (!box || box.cal) return;
        var ringIt = settings.ring && box.idx === s.active, two = box.idx === 1;
        if (!ringIt && !two) return;
        var u2 = two ? multibox.user2() : null, acc = u2 && u2.skin && u2.skin !== "skin_empty" ? "%" + u2.skin.replace(/^skin_/, "") : null;
        box.own().forEach(function (id) {
          var c = box.world.cells[id]; if (!c) return;
          var sk = two ? (c.skin && c.skin.length ? latin(c.skin) : acc) : null;
          out.push({ x: c.x, y: c.y, r: c.size, ring: ringIt, two: two, skin: sk });
        });
      });
      return out.length ? out : null;
    }
    var getContext = boot.getContext;
    boot.onContext = function (ctx, canvas) { if (!ctx.__maplus) hook(ctx, canvas); };
    boot.contexts.forEach(function (c) { boot.onContext(c.ctx, c.canvas); });
    function hook(ctx, canvas) {
      ctx.__maplus = true;
      if (canvas && canvas.id === "canvas" && !mainCtx) { mainCtx = ctx; zoom.canvas = canvas; }
      var sv = ctx.save, rs = ctx.restore, bp = ctx.beginPath, mt = ctx.moveTo, lt = ctx.lineTo, ar = ctx.arc, fl = ctx.fill, st = ctx.stroke;
      var sc = ctx.scale, tr = ctx.translate, fr = ctx.fillRect, di = ctx.drawImage;
      ctx.fillRect = function (x, y, w) {
        if ((zoomSet || !settings.grid) && ctx === mainCtx && ctx.fillStyle instanceof CanvasPattern) return gridFill(ctx, fr, w);
        return fr.apply(ctx, arguments);
      };
      // (the last translate as two numbers: an array per call was garbage for every cell drawn)
      var hasTr = false, trX = 0, trY = 0, afterScale = false, depth = 0, minX, maxX, minY, maxY, npts = 0, fills = [0], ringDepth = -1, worldDepth = -1, skinDepth = -1, skinImg = null;
      // Skins of cells only a few pixels wide on screen aren't drawn: nothing of them can be seen
      // there, and each is a clip and an image scaled down (the full map zoomed out: hundreds a
      // frame, ~3-5 ms of the core's frame). Only the world's (the HUD's images are left alone).
      if (di) ctx.drawImage = function (img, a, b, w) {
        // a cell of cell 2: its own skin in place of the one the core gives all of ours, or none
        if (skinDepth >= 0 && depth >= skinDepth && ctx === mainCtx) {
          var m = arguments.length;
          if (!skinImg || (m !== 5 && m !== 9)) return;
          return m === 9 ? di.call(ctx, skinImg, arguments[5], arguments[6], arguments[7], arguments[8]) : di.call(ctx, skinImg, a, b, w, arguments[4]);
        }
        if (worldDepth >= 0 && ctx === mainCtx) {
          var n = arguments.length, dw = n >= 9 ? arguments[7] : n >= 5 ? w : -1;
          // (the canvas' own scale decides: some are drawn in screen space, 36 px at scale 1, and the
          // map's scale alone hid those. Asked only when the map's says it may be tiny)
          if (dw >= 0 && dw * zoom.s < 10 && Math.abs(dw * ctx.getTransform().a) < 10) return;
        }
        return di.apply(ctx, arguments);
      };
      ctx.translate = function (x, y) {
        var world = afterScale;
        if (afterScale) { afterScale = false; zoom.cam = [-x, -y]; worldDepth = depth; if (ctx === mainCtx) zoomCheck(-x, -y); }
        hasTr = true; trX = x; trY = y;
        var res = tr.call(ctx, x, y);
        // the world's camera is set, nothing of it drawn yet: what goes under every cell (the full
        // map's food layer)
        if (world && ctx === mainCtx) { var U = P.underCells; if (U) for (var i = 0; i < U.length; i++) { try { U[i](ctx); } catch (e) {} } }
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
      ctx.save = function () { depth++; fills[depth] = 0; if (ctx === mainCtx) drew = true; return sv.call(ctx); };
      ctx.restore = function () {
        var r = rs.call(ctx);
        depth--;
        if (ringDepth >= 0 && depth < ringDepth) ringDepth = -1;
        if (skinDepth >= 0 && depth < skinDepth) { skinDepth = -1; skinImg = null; }
        if (worldDepth >= 0 && depth < worldDepth) worldDepth = -1;
        return r;
      };
      // The pink ring's hooks (every path point of every cell goes through moveTo / lineTo / arc)
      // are only on the context while there is a ring to draw (multibox, two cells): the rest of
      // the time the core calls the browser's own functions. With the full map's thousands of
      // cells a frame, a JS wrapper on each call cost a lot of frames.
      var RH = {};
      // a party's yellow outline of our cells is two strokes after the border: pink as well
      RH.stroke = function () {
        if (ringDepth >= 0 && depth >= ringDepth) ctx.strokeStyle = PINK;
        return st.apply(ctx, arguments);
      };
      RH.beginPath = function () { npts = 0; minX = minY = Infinity; maxX = maxY = -Infinity; return bp.call(ctx); };
      function pt(x, y) { npts++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      RH.moveTo = function (x, y) { if (ring.targets) pt(x, y); return mt.call(ctx, x, y); };
      RH.lineTo = function (x, y) { if (ring.targets) pt(x, y); return lt.call(ctx, x, y); };
      RH.arc = function (x, y, r) { if (ring.targets) { pt(x - r, y - r); pt(x + r, y + r); } return ar.apply(ctx, arguments); };
      var ringOn = false;
      hooked.push(function (on) {
        if (on === ringOn) return;
        ringOn = on; ringDepth = skinDepth = -1; skinImg = null; npts = 0;
        for (var k in RH) { if (on) ctx[k] = RH[k]; else delete ctx[k]; }
      });
      // The core draws a cell inside save()/restore(): first its border (the outer polygon, or circle
      // zoomed out, in a darker colour), then (parties) a yellow outline for our cells, then the
      // inside. The played cell's border is drawn pink, thicker.
      RH.fill = function () {
        var T = ring.targets, first = (fills[depth] = (fills[depth] || 0) + 1) === 1;
        if (!T || !first || npts < 2 || ringDepth >= 0 || skinDepth >= 0) return fl.apply(ctx, arguments);
        var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, r = (maxX - minX) / 2, hit = null, hd = Infinity;
        for (var i = 0; i < T.length; i++) {
          var c = T[i], d = Math.abs(cx - c.x) + Math.abs(cy - c.y);
          if (d > c.r * 0.6 + 50 || r < c.r * 0.8 || r > c.r * 1.4 + 15) continue;
          if (d < hd) { hd = d; hit = c; }
        }
        if (!hit) return fl.apply(ctx, arguments);
        if (hit.two) { skinDepth = depth; skinImg = hit.skin && P.skinPic ? P.skinPic(hit.skin) || null : null; }
        if (!hit.ring) return fl.apply(ctx, arguments);
        ring.matched++; ringDepth = depth;
        ctx.fillStyle = PINK;
        var res = fl.apply(ctx, arguments);
        ctx.strokeStyle = PINK; ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(r * 0.06, 3 / (Math.abs(ctx.getTransform().a) || 1));
        st.call(ctx);
        return res;
      };
    }
    // loaded after the core already drew (tests, a slow update check): its canvas hooked now
    P.hookCanvas = function () {
      var c = document.getElementById("canvas"), ctx = c && getContext.call(c, "2d");
      if (ctx && !ctx.__maplus) hook(ctx, c);
      return !!ctx;
    };
    // the wheel: the site gives it to the core with core.playerZoom (body.onmousewheel)
    var pendingOut = null, pendingN = 0;
    function onWheel(ev) {
      if (!mainCtx) return;
      var t = ev.target;
      if (t !== mainCtx.canvas && t !== document.body && t !== document.documentElement) return;
      var out = (ev.deltaY !== undefined ? ev.deltaY > 0 : ev.wheelDelta < 0);
      // auto zoom off: the wheel is the only zoom (the core's own zoom isn't used)
      if (!settings.autoZoom && zoomAddr && zoom.view > 0) {
        ev.stopImmediatePropagation();
        var lo = settings.zoom ? 0.01 : zoom.natural * 0.5;
        zoom.viewGoal = Math.max(lo, Math.min(10, zoom.viewGoal * (out ? 0.9 : 1 / 0.9)));
        return;
      }
      if (!settings.zoom) return;
      if (out) {
        if (zoom.goal < 1) { ev.stopImmediatePropagation(); zoom.goal = Math.max(0.03, zoom.goal * 0.9); return; }
        // the core's own zoom first; if it's at its limit, ours goes on from there
        if (zoomAddr) {
          var F = f64();
          if (outCheck) outCheck.n++;
          else outCheck = { t0: F[zoomAddr[0]], frame: fps.frames + 3, n: 1 };
          return;
        }
        pendingN++;
        if (!pendingOut) {
          var s0 = zoom.natural || zoom.s;
          pendingOut = setTimeout(function () {
            var n = pendingN; pendingOut = null; pendingN = 0;
            if ((zoom.natural || zoom.s) >= s0 * 0.995 && zoom.goal === 1) zoom.goal = Math.max(0.03, Math.pow(0.9, n));
          }, 250);
        }
      } else if (zoom.goal < 1) {
        ev.stopImmediatePropagation();
        zoom.goal = Math.min(1, zoom.goal / 0.9);
        if (zoom.goal > 0.99) zoom.goal = 1;
      }
    }
    window.addEventListener("mousewheel", onWheel, true);
  })();

  // ---------------------------------------------------------------- keys
  var SPLIT_GAP = 40, FEED_GAP = 25;
  function playing() {
    var t = document.activeElement;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return false;
    var s = state.socket;
    return !!(s && s.readyState === 1 && s.boxes.some(function (b) { return b && b.t.ownIds.length; }));
  }
  function respawn() {
    var s = state.socket;
    if (!s || s.readyState !== 1) return false;
    var box = s.boxes[s.active] || s.boxes[0];
    if (!box) return false;
    return s.restartBox(box.idx);
  }
  P.respawn = respawn;
  (function () {
    var feedTimer = null, held = {};
    function stopFeed() { if (feedTimer) { clearInterval(feedTimer); feedTimer = null; } }
    function target() { var s = state.socket; return s && s.boxes[s.active] ? { s: s, b: s.boxes[s.active] } : null; }
    function eject(tg) { if (tg) tg.s._sendTo(tg.b, new Uint8Array([21])); else try { window.core.eject(); } catch (e) {} }
    function freshMouse(tg) { if (tg && tg.b.lastMouse) tg.s._sendTo(tg.b, mouseFix(tg.b.lastMouse)); }
    function splits(n) {
      var tg = target();
      for (var i = 0; i < n; i++) (function (i) {
        setTimeout(function () { if (tg) { freshMouse(tg); tg.s._sendTo(tg.b, new Uint8Array([17])); } else try { window.core.split(); } catch (e) {} }, i * SPLIT_GAP);
      })(i);
    }
    window.addEventListener("keydown", function (e) {
      var K = settings.keys, c = e.code;
      if (c !== K.macro && c !== K.double && c !== K.quad && c !== K.swap && c !== K.respawn) return;
      if (ui.grabbing()) return;
      if (c === K.swap) { if (!multibox.active() || !state.socket || /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || "")) return; }
      else if (!playing()) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (held[c]) return;
      held[c] = true;
      if (c === K.swap) { stopFeed(); multibox.swap(); return; }
      if (c === K.respawn) { stopFeed(); respawn(); return; }
      if (c === K.macro) {
        var tg = target();
        eject(tg); stopFeed();
        feedTimer = setInterval(function () { eject(target()); }, FEED_GAP);
      } else splits(c === K.double ? 2 : 4);
    }, true);
    window.addEventListener("keyup", function (e) { held[e.code] = false; if (e.code === settings.keys.macro) stopFeed(); }, true);
    window.addEventListener("blur", function () { held = {}; stopFeed(); });
  })();

  // ---------------------------------------------------------------- UI
  var ui = P.ui = (function () {
    var root = null, tab = "servers", grab = null, hud = null;
    function esc(x) { return String(x == null ? "" : x).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
    function fmt(sec) {
      sec = Math.max(0, Math.floor(sec));
      var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
      return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s < 10 ? "0" : "") + s;
    }
    function shortName(ep) { var m = /\/([0-9-]+)$/.exec(ep); return m ? m[1].replace(/-/g, ".") : ep; }
    function keyLabel(code) { return code ? code.replace(/^Key|^Digit/, "") : "none"; }
    var KEY_NAMES = { macro: "Macro W", double: "Double split", quad: "Quad split", swap: "Switch cell", respawn: "Respawn" };
    function nameOf(id) {
      if (/^skin_custom/.test(id)) return "Custom skin";
      var n = skins.names["product_name_" + id] || skins.names[id + "_tag"];
      return n || id.replace(/^skin_/, "").replace(/_/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    }
    function skinImg(id) {
      var e = skins.book.byProduct[id];
      if (e && e.url) return e.url;
      if (/^skin_custom/.test(id)) return CUSTOM_SKINS + id + ".png";
      return null;
    }
    // Animated skins have no picture of their own: the first frame of their animation (512 x 512
    // at the top left of the spine .png), cut out with the image's size once it's loaded. They were
    // left out of the panel's grid (blank buttons).
    var spineDims = {};
    function skinStyle(id) {
      if (id === "skin_empty") return "";
      var url = skinImg(id), e = skins.book.byProduct[id];
      if (url) return "background-image:url(&quot;" + esc(url) + "&quot;)";
      var png = e && e.spinePng;
      if (!png) return "";
      var d = spineDims[png];
      if (!d) {
        if (d === undefined) {
          spineDims[png] = null;
          var im = new Image();
          im.onload = function () { spineDims[png] = [im.naturalWidth, im.naturalHeight]; refresh(); };
          im.src = png;
        }
        return "";
      }
      return "background-image:url(&quot;" + esc(png) + "&quot;);background-size:" + (d[0] / 512 * 40).toFixed(1) + "px " + (d[1] / 512 * 40).toFixed(1) + "px;background-position:0 0;background-origin:border-box";
    }
    function xpNeeded(level) { var t = skins.xpTable; if (!t) return 0; for (var i = 0; i < t.length; i++) if (t[i].level === level) return t[i].xpToNextLevel; return 0; }

    function serversHtml() {
      var mode = { ":ffa": "FFA", ":teams": "Teams", ":experimental": "Experimental", ":party": "Party", ":battleroyale": "Battle Royale" }[state.mode] || state.mode || "";
      var h = '<div class="mp-head"><span>' + esc((state.region || "…") + " · " + mode) + '</span><button type="button" data-act="scan">' + (servers.scanning() ? "…" : "Refresh") + "</button></div>";
      var list = servers.list();
      if (servers.note()) h += '<div class="mp-msg">' + esc(servers.note()) + "</div>";
      else if (servers.scanning() && !list.length) h += '<div class="mp-msg">Looking for servers…</div>';
      else if (!list.length) h += '<div class="mp-msg">' + (state.region ? "No servers found." : "Waiting for the game…") + "</div>";
      list.forEach(function (e, i) {
        var cur = e.ep === state.endpoint;
        var top = e.top ? (e.top.length ? e.top.slice(0, 3).map(esc).join(", ") : "empty") : e.tried ? "no answer" : "…";
        h += '<div class="mp-sv' + (cur ? " mp-cur" : "") + '" data-ep="' + esc(e.ep) + '" title="' + esc(e.ep) + '"><b>' + (i + 1) + "</b> " +
          esc(shortName(e.ep)) + (cur ? " <i>playing</i>" : "") + '<div class="mp-top">' + top + "</div></div>";
      });
      return h;
    }
    function settingsHtml() {
      var h = '<div class="mp-row"><label><input type="checkbox" data-set="multibox"' + (settings.multibox ? " checked" : "") + "> Multibox</label>" +
        '<select data-set="account2">' + ["guest", "facebook", "google"].map(function (a) { return '<option value="' + a + '"' + (settings.account2 === a ? " selected" : "") + ">Cell 2: " + a + "</option>"; }).join("") + "</select>" +
        (settings.account2 !== "guest" ? '<button type="button" data-act="login2">Login</button>' : "") + "</div>";
      h += '<div class="mp-row mp-small">Cell 2: ' + esc(multibox.status()) + "</div>";
      h += '<div class="mp-keys">';
      Object.keys(KEY_NAMES).forEach(function (k) {
        h += '<button type="button" data-key="' + k + '">' + KEY_NAMES[k] + ": <b>" + (grab === k ? "press a key…" : esc(keyLabel(settings.keys[k]))) + "</b></button>";
      });
      h += "</div>";
      h += '<div class="mp-row"><label><input type="checkbox" data-set="zoom"' + (settings.zoom ? " checked" : "") + "> Unlimited zoom</label>" +
        '<label><input type="checkbox" data-set="ring"' + (settings.ring ? " checked" : "") + "> Pink ring</label>" +
        '<label><input type="checkbox" data-set="grid"' + (settings.grid ? " checked" : "") + "> Grid</label></div>";
      h += '<div class="mp-row"><label title="18 spectators show the rest of the map (zoom out to see it). On public servers they find their frame first, and a server may drop connections when one IP has many."><input type="checkbox" data-set="fullmap"' + (settings.fullmap ? " checked" : "") + "> Full map</label>" +
        '<span class="mp-small">' + (!settings.fullmap ? "18 more connections" : fullmap.count() + "/" + fullmap.COLS * fullmap.ROWS + " spectators" + (fullmap.pending().length ? ", " + fullmap.pending().length + " finding their frame" : "")) + "</span></div>";
      h += '<div class="mp-row"><label title="ScarzBots (by Scarz): bots on their own connections to your server follow your played cell. Panel and keys (F mode, C feed, X split, V virus shield) only while on."><input type="checkbox" data-set="bots"' + (settings.bots ? " checked" : "") + "> Bots (ScarzBots)</label>" +
        (window.__scarzBotsLoaded && !P.scarz ? '<span class="mp-small" style="color:#d33">the ScarzBots extension is running instead: remove it in chrome://extensions</span>' : "") + "</div>";
      h += '<div class="mp-row"><label title="On: the game zooms out by itself as your cell grows (agar.io&#39;s own). Off: the view stays where the wheel puts it."><input type="checkbox" data-set="autoZoom"' + (settings.autoZoom ? " checked" : "") + "> Auto zoom</label></div>";
      h += '<div class="mp-row"><select data-set="fps">' + [["0", "FPS: screen (vsync)"], ["240", "FPS: 240"], ["500", "FPS: 500"], [String(UNCAPPED), "FPS: uncapped"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (String(settings.fps) === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("") + "</select></div>";
      return h;
    }
    function cell2Html() {
      var u = multibox.user2();
      if (!u) return '<div class="mp-msg">' + (settings.account2 === "guest" ? "Cell 2 plays as a guest. Pick Facebook or Google for cell 2 in Settings (a different account from cell 1's)." : "Cell 2: " + esc(multibox.status())) + "</div>";
      syncBoosts(u);
      var need = xpNeeded(u.level) || Math.max(u.xp, 1);
      var fc = (u.timed.hourlyBonus || 0) - (Date.now() - (u.timedAt || Date.now())) / 1000;
      var h = '<div class="mp-prof"><img src="' + esc(u.avatar || "") + '" onerror="this.style.visibility=\'hidden\'"><div><b>' + esc(u.name || "Cell 2") + "</b><br>Level " + u.level +
        " · " + u.xp + "/" + need + " XP<br>" + (u.wallet.coin || 0) + " coins</div></div>";
      h += '<div class="mp-row"><button type="button" data-act="free"' + (fc > 0 ? " disabled" : "") + ">" + (fc > 0 ? "Free coins in " + fmt(fc) : "Free Coins") + "</button></div>";
      var owned = Object.keys(u.wallet).filter(function (id) { return u.wallet[id] > 0 && (skins.book.byProduct[id] || /^skin_custom/.test(id)); });
      h += '<div class="mp-small">Skin (click to equip):</div><div class="mp-grid">';
      ["skin_empty"].concat(owned).forEach(function (id) {
        var on = u.skin === id || (!u.skin && id === "skin_empty");
        h += '<button type="button" class="mp-skin' + (on ? " mp-on" : "") + '" data-skin="' + esc(id) + '" title="' + esc(id === "skin_empty" ? "No skin" : nameOf(id)) + '" style="' +
          skinStyle(id) + '"></button>';
      });
      h += "</div>";
      var BOOSTS = ["xp_boost_2x_1h", "xp_boost_2x_24h", "xp_boost_3x_1h", "xp_boost_3x_24h", "mass_boost_2x_1h", "mass_boost_2x_24h", "mass_boost_3x_1h", "mass_boost_3x_24h"];
      var bl = BOOSTS.filter(function (id) { return (u.wallet[id] || 0) > 0 || u.boosts.some(function (b) { return b.productId === id; }); });
      h += '<div class="mp-small">Boosts:</div><div class="mp-row mp-wrap">' + (bl.length ? bl.map(function (id) {
        var act = u.boosts.filter(function (b) { return b.productId === id; })[0];
        return '<button type="button" data-boost="' + id + '"' + (act ? " disabled" : "") + ">" + esc(id.replace(/_/g, " ")) + (act ? " · " + fmt(act.seconds) : " ×" + u.wallet[id]) + "</button>";
      }).join("") : '<span class="mp-small">none</span>') + "</div>";
      return h;
    }
    var last = "";
    function refresh() {
      if (hud) {
        var s = state.socket, a = (s && s.active) || 0;
        hud.cell.style.display = multibox.active() ? "" : "none";
        hud.cell.textContent = "Cell " + (a + 1) + "/2" + (a === 1 && multibox.user2() ? " · " + multibox.user2().name : "");
      }
      if (!root) return;
      var body = tab === "servers" ? serversHtml() : tab === "settings" ? settingsHtml() : cell2Html();
      var h = '<div class="mp-tabs">' + [["servers", "Servers"], ["settings", "Settings"], ["cell2", "Cell 2"]].map(function (t) {
        return '<button type="button" data-tab="' + t[0] + '"' + (tab === t[0] ? ' class="mp-sel"' : "") + ">" + t[1] + "</button>";
      }).join("") + '</div><div class="mp-body">' + body + "</div>";
      if (h === last) return;
      last = h;
      var sc = root.querySelector(".mp-body"), top = sc ? sc.scrollTop : 0;
      root.innerHTML = h;
      var nb = root.querySelector(".mp-body"); if (nb) nb.scrollTop = top;
    }
    function onClick(ev) {
      var el = ev.target.closest ? ev.target.closest("button,[data-ep]") : null;
      if (!el || !root.contains(el)) return;
      if (el.hasAttribute("data-tab")) { tab = el.getAttribute("data-tab"); if (tab === "cell2") loadSkins().then(refresh); refresh(); return; }
      if (el.hasAttribute("data-ep")) { servers.pick(el.getAttribute("data-ep")); return; }
      var act = el.getAttribute("data-act");
      if (act === "scan") { servers.scan(); return; }
      if (act === "login2") { if (sameAsCell1(settings.account2)) return; multibox.set(settings.multibox, settings.account2, true, true); return; }
      if (act === "free") { if (!multibox.send2(Account.claimTimed("hourlyBonus"))) alert("Cell 2 isn't connected yet."); return; }
      if (el.hasAttribute("data-key")) { grab = el.getAttribute("data-key"); refresh(); return; }
      if (el.hasAttribute("data-skin")) {
        var id = el.getAttribute("data-skin"), u = multibox.user2();
        if (!u || !multibox.send2(Account.equipSkin(id))) { alert("Cell 2 isn't connected yet."); return; }
        u.skin = id; refresh(); return;
      }
      if (el.hasAttribute("data-boost")) { if (!multibox.send2(Account.activateBoost(el.getAttribute("data-boost")))) alert("Cell 2 isn't connected yet."); return; }
    }
    function sameAsCell1(p) {
      var mc = window.MC, same = false;
      try { same = (p === "facebook" && mc.isLoggedWithFacebook()) || (p === "google" && mc.isLoggedWithGoogle()); } catch (e) {}
      if (same) alert("Cell 1 is already logged in with " + p + ". The server keeps one connection per account: pick the other one, or guest.");
      return same;
    }
    function onChange(ev) {
      var el = ev.target, k = el.getAttribute("data-set");
      if (!k) return;
      if (k === "multibox") { multibox.set(el.checked, null, false); return; }
      if (k === "account2") {
        if (sameAsCell1(el.value)) { el.value = settings.account2; return; }
        multibox.set(settings.multibox, el.value, true); return;
      }
      if (k === "fps") settings.fps = +el.value || 0;
      else settings[k] = !!el.checked;
      if (k === "zoom" && !settings.zoom) zoom.extra = zoom.goal = 1;
      if (k === "autoZoom") { zoom.view = zoom.viewGoal = 0; zoom.extra = zoom.goal = 1; }
      saveSettings(); refresh();
    }
    window.addEventListener("keydown", function (e) {
      if (!grab) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.code !== "Escape") {
        for (var o in settings.keys) if (o !== grab && settings.keys[o] === e.code) settings.keys[o] = "";
        settings.keys[grab] = e.code; saveSettings();
      }
      grab = null; refresh();
    }, true);
    function mount() {
      // in the Play column, where the ad under the Play box is (that box is hidden: ad blockers hide
      // it anyway, and the panel inside it went with it)
      if (document.getElementById("maplus")) return true;
      var slot = document.getElementById("agar-io_300x250"), play = document.getElementById("mainui-play");
      var after = slot || play;
      if (!after || !after.parentNode) return false;
      var css = document.createElement("style");
      css.textContent =
        "#agar-io_300x250{display:none!important}" +
        "#maplus{position:relative;width:325px;height:285px;margin-top:5px;background:#fff;border-radius:10px;box-sizing:border-box;padding:8px 10px;font:13px Ubuntu,Arial,sans-serif;color:#333;text-align:left;display:flex;flex-direction:column}" +
        "#maplus button{font:12px Ubuntu,Arial,sans-serif;border:1px solid #ccc;background:#f7f7f7;border-radius:4px;padding:2px 6px;cursor:pointer;color:#333}" +
        "#maplus button:hover{border-color:#54c800}#maplus button[disabled]{opacity:.5;cursor:default}" +
        "#maplus .mp-tabs{display:flex;gap:4px;margin-bottom:6px}#maplus .mp-tabs button{flex:1;font-weight:bold}" +
        "#maplus .mp-tabs .mp-sel{background:#54c800;border-color:#54c800;color:#fff}" +
        "#maplus .mp-body{flex:1;overflow-y:auto;min-height:0}" +
        "#maplus .mp-head{display:flex;align-items:center;gap:6px;margin-bottom:5px}#maplus .mp-head span{flex:1;color:#777;font-size:12px}" +
        "#maplus .mp-msg{color:#777;padding:6px 0}#maplus .mp-small{color:#777;font-size:11px;margin:4px 0 2px}" +
        "#maplus .mp-sv{border:1px solid #ddd;border-radius:4px;padding:3px 7px;margin-bottom:4px;cursor:pointer;line-height:1.3}" +
        "#maplus .mp-sv:hover{border-color:#5bc0de;background:#f5fbfd}#maplus .mp-cur{border-color:#54c800;background:#f3faf3}" +
        "#maplus .mp-sv i{color:#54c800;font-style:normal;font-size:11px}#maplus .mp-top{color:#888;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
        "#maplus .mp-row{display:flex;align-items:center;gap:6px;margin:4px 0;flex-wrap:wrap}#maplus label{margin:0;font-weight:normal;cursor:pointer}" +
        "#maplus select{font-size:12px;height:22px}" +
        "#maplus .mp-keys{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0}#maplus .mp-keys button{font-size:11px}" +
        "#maplus .mp-prof{display:flex;gap:8px;align-items:center}#maplus .mp-prof img{width:48px;height:48px;border-radius:5px;object-fit:cover}" +
        "#maplus .mp-grid{display:flex;flex-wrap:wrap;gap:4px}#maplus .mp-skin{width:40px;height:40px;border-radius:50%!important;padding:0!important;background:#eee center/cover}" +
        "#maplus .mp-on{border:3px solid #54c800!important}" +
        "#maplus-hud{position:fixed;left:6px;top:4px;z-index:2147483000;pointer-events:none;font:bold 12px Ubuntu,Arial,sans-serif;color:#fff;text-shadow:0 0 2px #000,0 0 2px #000;opacity:.85}";
      document.head.appendChild(css);
      root = document.createElement("div");
      root.id = "maplus";
      root.addEventListener("click", onClick);
      root.addEventListener("change", onChange);
      // the menu's own keys (space, w…) shouldn't fire while typing / clicking here
      root.addEventListener("keydown", function (e) { e.stopPropagation(); });
      after.parentNode.insertBefore(root, after.nextSibling);
      refresh();
      return true;
    }
    function mountHud() {
      if (hud || !document.body) return;
      var el = document.createElement("div");
      el.id = "maplus-hud";
      el.innerHTML = '<div class="mp-fps"></div><div class="mp-cell"></div>';
      document.body.appendChild(el);
      hud = { el: el, fps: el.querySelector(".mp-fps"), cell: el.querySelector(".mp-cell") };
      var lastT = performance.now(), lastF = 0;
      setInterval(function () {
        var now = performance.now();
        fps.value = Math.round((fps.frames - lastF) * 1000 / (now - lastT));
        lastT = now; lastF = fps.frames;
        hud.fps.textContent = fps.value + " FPS · Modern Agar Plus v" + CFG.version;
      }, 500);
      refresh();
    }
    var mountTimer = setInterval(function () { mountHud(); if (mount() && hud) clearInterval(mountTimer); }, 300);
    setInterval(function () { if (root && root.offsetParent !== null) refresh(); }, 1000);
    return { refresh: refresh, grabbing: function () { return !!grab; }, tab: function (t) { if (t) { tab = t; refresh(); } return tab; } };
  })();

  // the core: integrity checks would expect the official server's frames, ours are the same; the
  // frame cap is ours (rAF loop above)
  var coreTimer = setInterval(function () {
    var core = window.core;
    if (!core || typeof core.connect !== "function") return;
    clearInterval(coreTimer);
    try {
      var cap = core.setFpsCap;
      if (cap && !cap.__maplus) { core.setFpsCap = function () { return cap.call(core, 0); }; core.setFpsCap.__maplus = true; }
      core.setFpsCap(0);
    } catch (e) {}
  }, 200);

  log("ready", CFG.version);
})();
