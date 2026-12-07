// Live-test harness (for the browser pane): prints a snippet that, run on https://agar.io/zz404…,
// rewrites the page as agar.io/?modern with the script's files from a commit, no sound, a test-only
// storage for maplus_* keys and helpers (__party(region), __snap()).
//   node tools/harness.js <commit> [settings json] > snippet.js
const sha = process.argv[2];
const settings = process.argv[3] || '{"multibox":false}';
if (!/^[0-9a-f]{40}$/.test(sha || "")) { console.error("usage: node tools/harness.js <commit sha> [settings json]"); process.exit(1); }
const prelude = `
window.__testStore = { maplus_settings: ${JSON.stringify(settings)}, "maplus_bots_gx-bot-qty": "3" };
(function () {
  var gi = Storage.prototype.getItem, si = Storage.prototype.setItem;
  Storage.prototype.getItem = function (k) { if (/^maplus_/.test(k)) { var v = window.__testStore[k]; return v == null ? null : v; } return gi.call(this, k); };
  Storage.prototype.setItem = function (k, v) { if (/^maplus_/.test(k)) { window.__testStore[k] = String(v); return; } return si.call(this, k, v); };
  Object.defineProperty(Document.prototype, "hidden", { get: function () { return false; }, configurable: true });
  Object.defineProperty(Document.prototype, "visibilityState", { get: function () { return "visible"; }, configurable: true });
  // no sound
  HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
  ["AudioContext", "webkitAudioContext"].forEach(function (n) {
    var A = window[n]; if (!A) return;
    window[n] = function () { var c = new A(); try { c.suspend(); } catch (e) {} c.resume = function () { return Promise.resolve(); }; return c; };
    window[n].prototype = A.prototype;
  });
  history.replaceState(null, "", "/?modern&maplus_debug=1");
  window.__party = async function (region) {
    var P = MAPlus, post = function (path, body) { return fetch(P.CFG.master + "/" + path, { method: "POST", headers: { "Content-Type": "application/octet-stream", "x-client-version": "31129", "x-support-proto-version": "15.0.3" }, body: body }).then(function (r) { return r.json(); }); };
    var tok = (await post("v4/createToken", P.pbEncode([[1, "m", [[1, "s", region + ":party"], [2, "s", ""]]]]))).token;
    var g = await post("v4/getToken", P.bouncerBody(region, ":party", tok));
    P.state.region = region; core.connect("wss://" + g.endpoints.https + "?party_id=" + tok); return tok;
  };
  window.__snap = function () {
    var s = MAPlus.state.socket, Z = MAPlus.zoom;
    return { mode: MAPlus.state.mode, active: s && s.active, boxes: s ? s.boxes.map(function (b) { return b && { ws: b.ws.readyState, cal: !!b.cal, own: b.own().length, cells: Object.keys(b.world.cells).length }; }) : null,
      zoom: { shown: +(Z.s || 0).toFixed(4), natural: +(Z.natural || 0).toFixed(4), view: +(Z.view || 0).toFixed(4), goal: +(Z.viewGoal || 0).toFixed(4) }, fps: MAPlus.fps.value, rings: MAPlus.fps.rings };
  };
})();`;
const out = `(async () => {
const sha = ${JSON.stringify(sha)};
const files = await Promise.all(["src/boot.js", "src/proto.js", "src/plus.js", "src/bots.js"].map(f => fetch("https://raw.githubusercontent.com/melozito4/modern-agar-plus/" + sha + "/" + f).then(r => r.text())));
const html = await (await fetch("https://agar.io/?modern", { cache: "no-store" })).text();
const pre = "<script>" + ${JSON.stringify(prelude)} + "<\\/script>" + files.map(t => "<script>" + t + "<\\/script>").join("");
document.open(); document.write(html.replace(/<head[^>]*>/i, m => m + pre)); document.close();
return "ok";
})()`;
process.stdout.write(out);
