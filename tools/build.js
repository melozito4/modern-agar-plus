// Builds userscript/modern-agar-plus.user.js from src/boot.js, src/proto.js and src/plus.js.
//   node tools/build.js
// userscript/config.json names the release (tag): its src/ on jsDelivr is what every copy of the
// script loads on each page load (auto-update, as in Late2016agar); the files embedded here are the
// fallback when that can't be read in time.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const cfg = JSON.parse(fs.readFileSync(path.join(root, "userscript", "config.json"), "utf8"));
const read = (f) => fs.readFileSync(path.join(root, "src", f), "utf8");
const boot = read("boot.js"), main = read("proto.js") + "\n" + read("plus.js") + "\n" + read("bots.js");
for (const [n, t] of [["boot", boot], ["main", main]]) if (/<\/script/i.test(t)) throw new Error(n + " must not contain </script");
if (!/^https:\/\/cdn\.jsdelivr\.net\/gh\/melozito4\/modern-agar-plus@v[0-9.]+\/src\/$/.test(cfg.assets)) throw new Error("config.json: bad assets " + cfg.assets);
if (cfg.assets.indexOf("@v" + pkg.version + "/") < 0) console.warn(`note: config.json names ${cfg.assets}, package.json is ${pkg.version}`);
const protoVer = /version: "([^"]+)"/.exec(read("proto.js"))[1];
if (protoVer !== pkg.version) throw new Error(`proto.js CFG.version ${protoVer} != package.json ${pkg.version}`);

const updateUrl = "https://raw.githubusercontent.com/melozito4/modern-agar-plus/main/userscript/modern-agar-plus.user.js";
const shaUrl = "https://api.github.com/repos/melozito4/modern-agar-plus/commits/main";
const atSha = "https://raw.githubusercontent.com/melozito4/modern-agar-plus/{sha}/userscript/config.json";
const mainCfg = "https://raw.githubusercontent.com/melozito4/modern-agar-plus/main/userscript/config.json";

const header = [
  "// ==UserScript==",
  "// @name         Modern Agar Plus",
  "// @namespace    modern-agar-plus",
  `// @version      ${pkg.version}`,
  "// @description  Today's agar.io with multibox (2 cells, Tab), a server list, keybinds, FPS counter, uncapped FPS and unlimited zoom",
  "// @match        https://agar.io/*",
  "// @run-at       document-start",
  "// @grant        none",
  `// @updateURL    ${updateUrl}`,
  `// @downloadURL  ${updateUrl}`,
  "// ==/UserScript==",
].join("\n");

const body = `
(function () {
  "use strict";
  // the game page only (agar.io/, agar.io/?modern, party links agar.io/#CODE)
  if (location.pathname !== "/" && location.pathname !== "") return;
  if (window.__maplusLoader) return;
  window.__maplusLoader = ${JSON.stringify(pkg.version)};
  var ASSETS = ${JSON.stringify(cfg.assets)};
  var ASSETS_RE = /^https:\\/\\/cdn\\.jsdelivr\\.net\\/gh\\/melozito4\\/modern-agar-plus@v[0-9.]+\\/src\\/$/;
  var SHA_URL = ${JSON.stringify(shaUrl)}, AT_SHA = ${JSON.stringify(atSha)}, MAIN_CFG = ${JSON.stringify(mainCfg)};
  var BOOT = ${JSON.stringify(boot)};
  var MAIN = ${JSON.stringify(main)};

  function run(code) {
    var s = document.createElement("script");
    s.textContent = code;
    (document.head || document.documentElement).appendChild(s);
    s.remove();
  }
  // boot first, right now: it holds the game socket and the core's frame loop until the main script runs
  run(BOOT);

  function within(ms, p) { return Promise.race([p, new Promise(function (res, rej) { setTimeout(function () { rej(new Error("timeout")); }, ms); })]); }
  function json(url, opts) { return fetch(url, opts).then(function (r) { if (!r.ok) throw new Error(url + " HTTP " + r.status); return r.json(); }); }
  function text(url) { return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + " HTTP " + r.status); return r.text(); }); }
  // config.json at main's newest commit (the GitHub API isn't cached; 60 requests an hour per IP);
  // if the API can't answer, main's copy (raw.githubusercontent caches it for a few minutes)
  function latestConfig() {
    return within(2000, fetch(SHA_URL, { cache: "no-store", headers: { Accept: "application/vnd.github.sha" } })
      .then(function (r) { if (!r.ok) throw new Error("GitHub API HTTP " + r.status); return r.text(); })
      .then(function (sha) { sha = sha.trim(); if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("bad sha"); return json(AT_SHA.replace("{sha}", sha), { cache: "no-store" }); }))
      .catch(function (e) {
        console.warn("[maplus] newest commit not read (" + e.message + "), using main's config.json");
        return within(2500, json(MAIN_CFG + "?t=" + Date.now(), { cache: "no-store" }));
      });
  }
  var done = false;
  function start(code, from) {
    if (done) return; done = true;
    try { run(code); } catch (e) { console.error("[maplus]", e); }
    if (!window.__maplusPage) { console.warn("[maplus] main script didn't start (" + from + "): playing without it"); if (window.__maplusBoot) window.__maplusBoot.fallback(); }
  }
  latestConfig().then(function (j) {
    var a = j && j.assets;
    if (!a || a === ASSETS || !ASSETS_RE.test(a)) return null;
    // (bots.js: from v0.1.16 on; an older release has none)
    return within(4000, Promise.all([text(a + "proto.js"), text(a + "plus.js"), text(a + "bots.js").catch(function () { return ""; })])).then(function (v) {
      var code = v[0] + "\\n" + v[1] + "\\n" + v[2];
      if (code.toLowerCase().indexOf("</" + "script") >= 0) throw new Error("bad files");
      return code;
    });
  }).then(function (code) { start(code || MAIN, code ? "latest release" : "this script"); })
    .catch(function (e) { console.warn("[maplus] latest release not loaded, using this script's", e); start(MAIN, "this script"); });
  // whatever happens, the game isn't held for long
  setTimeout(function () { start(MAIN, "timeout"); }, 9000);
})();
`;

const out = path.join(root, "userscript", "modern-agar-plus.user.js");
fs.writeFileSync(out, header + "\n" + body);
console.log(`wrote ${path.relative(root, out)} (${((header.length + body.length) / 1024) | 0} KB), version ${pkg.version}, assets ${cfg.assets}`);
