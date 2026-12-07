/*
 * Modern Agar Plus: boot. Runs first, synchronously, before agar.io's own scripts (the userscript
 * runs it at document-start). It only takes note of what the main script (proto.js + plus.js,
 * possibly a newer release fetched a moment later) needs from the very start, and holds the game
 * socket until it's there:
 *   - the core's wasm memory (WebAssembly.instantiate*),
 *   - the 2d contexts the core creates (getContext called from agario.core.js),
 *   - the core's frame loop (requestAnimationFrame from agario.core.js),
 *   - game sockets (new WebSocket to a game server): a placeholder the main script takes over
 *     (GameSocket.adopt); without a main script in time, a plain socket takes over (the game
 *     works as without the userscript),
 *   - the site's master requests (findServer, getToken…) for region and mode.
 */
(function () {
  "use strict";
  if (window.__maplusBoot) return;
  var boot = window.__maplusBoot = {
    memory: null, contexts: [], onContext: null, onFrame: null, GameSocket: null,
    pending: [], bouncer: [], RealWS: window.WebSocket, rAF: window.requestAnimationFrame.bind(window)
  };
  function fromCore() { return String(new Error().stack || "").indexOf("agario.core") >= 0; }

  var WA = window.WebAssembly;
  if (WA) {
    var grab = function (res, imports) {
      try {
        var inst = res && (res.instance || res), ex = inst && inst.exports, k;
        if (ex) for (k in ex) if (ex[k] instanceof WA.Memory) boot.memory = ex[k];
        if (!boot.memory && imports && imports.env) for (k in imports.env) if (imports.env[k] instanceof WA.Memory) boot.memory = imports.env[k];
      } catch (e) {}
      return res;
    };
    var inst0 = WA.instantiate, ist0 = WA.instantiateStreaming;
    WA.instantiate = function (src, imports) { return inst0.apply(this, arguments).then(function (r) { return grab(r, imports); }); };
    if (ist0) WA.instantiateStreaming = function (src, imports) { return ist0.apply(this, arguments).then(function (r) { return grab(r, imports); }); };
  }

  var getContext = HTMLCanvasElement.prototype.getContext;
  boot.getContext = getContext;
  HTMLCanvasElement.prototype.getContext = function (type) {
    var ctx = getContext.apply(this, arguments);
    if (type === "2d" && ctx && !ctx.__maplusSeen && fromCore()) {
      ctx.__maplusSeen = true;
      boot.contexts.push({ ctx: ctx, canvas: this });
      if (boot.onContext) boot.onContext(ctx, this);
    }
    return ctx;
  };

  var coreLoop = null;
  window.requestAnimationFrame = function (cb) {
    if (typeof cb === "function" && (cb === coreLoop || (!coreLoop && fromCore() && (coreLoop = cb)))) {
      if (boot.onFrame) return boot.onFrame(cb);
    }
    return boot.rAF(cb);
  };

  function isGameUrl(url) { return /^wss?:\/\//.test(url) && /miniclippt\.com\//.test(url) && !/webbouncer/.test(url); }
  // what the core gets until the main script is there: a socket that isn't open yet
  function Placeholder(url) {
    this.url = url; this.readyState = 0; this.binaryType = "arraybuffer"; this.protocol = ""; this.extensions = ""; this.bufferedAmount = 0;
    this.onopen = this.onmessage = this.onclose = this.onerror = null; this._ls = {};
  }
  Placeholder.prototype.send = function () {};
  Placeholder.prototype.close = function () { this._closed = true; };
  Placeholder.prototype.addEventListener = function (t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); };
  Placeholder.prototype.removeEventListener = function (t, fn) { var a = this._ls[t]; if (a && a.indexOf(fn) >= 0) a.splice(a.indexOf(fn), 1); };
  window.WebSocket = function (url, protocols) {
    // only the core's own socket (other scripts' sockets to a game server, bots for one, stay plain)
    if (isGameUrl(url) && fromCore()) {
      if (boot.GameSocket) return new boot.GameSocket(url);
      var p = new Placeholder(url);
      boot.pending.push(p);
      return p;
    }
    return protocols === undefined ? new boot.RealWS(url) : new boot.RealWS(url, protocols);
  };
  window.WebSocket.prototype = boot.RealWS.prototype;
  window.WebSocket.CONNECTING = 0; window.WebSocket.OPEN = 1; window.WebSocket.CLOSING = 2; window.WebSocket.CLOSED = 3;

  // no main script: placeholders become plain sockets (events forwarded to the core's handlers)
  boot.fallback = function () {
    boot.fallen = true;
    window.WebSocket = boot.RealWS;
    var list = boot.pending; boot.pending = [];
    list.forEach(function (p) {
      if (p._closed) return;
      var ws = new boot.RealWS(p.url);
      ws.binaryType = p.binaryType || "arraybuffer";
      ["open", "message", "close", "error"].forEach(function (t) {
        ws.addEventListener(t, function (ev) {
          p.readyState = ws.readyState;
          var h = p["on" + t]; if (typeof h === "function") h.call(p, ev);
          (p._ls[t] || []).forEach(function (fn) { fn.call(p, ev); });
        });
      });
      p.send = function (d) { ws.send(d); };
      p.close = function (c, r) { ws.close(c, r); };
    });
    boot.onFrame = null; boot.onContext = null;
  };

  var open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, url) { this.__maplusUrl = String(url || ""); return open.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    var url = this.__maplusUrl || "";
    if (/\/v4\/(findServer|findServerWithFriends|getToken|createToken)$/.test(url) && body) {
      try { boot.bouncer.push({ url: url, body: new Uint8Array(body.buffer ? body.buffer.slice(body.byteOffset || 0, (body.byteOffset || 0) + body.byteLength) : body) }); } catch (e) {}
      if (boot.onBouncer) { var r = boot.onBouncer(this, url); if (r) return; }
    }
    return send.apply(this, arguments);
  };
})();
