// Makes src/bots.js from ScarzBots' js/scarzbots.js (the extension's, without the Delta loader):
//   node tools/make-bots.js <path to scarzbots.js>
// Kept so the changes can be made again on a newer ScarzBots.
const fs = require("fs");
const path = require("path");
const src = process.argv[2];
if (!src) { console.error("usage: node tools/make-bots.js <scarzbots.js>"); process.exit(1); }
let s = fs.readFileSync(src, "utf8").replace(/\r\n/g, "\n");
function rep(a, b) { if (!s.includes(a)) throw new Error("missing: " + a.slice(0, 80)); s = s.replace(a, b); }

s = [
  "/*",
  " * Modern Agar Plus: bots. ScarzBots by Scarz (https://www.youtube.com/@Scarzbro), published and changed",
  " * here with the author's permission (see README). Runs after plus.js, in the same page:",
  " *   - shown and used only with \"Bots\" on in the script's Settings (MAPlus.settings.bots);",
  " *   - the server, the client/protocol versions and where to go come from the script",
  " *     (window.__maplusBots: the played cell's target, relative to the map's centre), not from",
  " *     watching the page's sockets;",
  " *   - with the ScarzBots extension also installed, only one of the two runs (__scarzBotsLoaded).",
  " */",
  ""
].join("\n") + s;

rep("    window.__scarzBotsLoaded = true;\n",
  "    window.__scarzBotsLoaded = true;\n" +
  "    const MP = window.MAPlus;\n" +
  "    function enabled() { return !!(MP && MP.settings && MP.settings.bots); }\n");

rep(/clientVersion: \(\(\) => \{[\s\S]*?\}\)\(\),\n\s*protocolVersion: \(\(\) => \{[\s\S]*?\}\)\(\),/.exec(s)[0],
  "clientVersion: (MP && MP.CFG.clientVersion) || 31129,\n        protocolVersion: (MP && MP.CFG.protocolVersion) || 23,");

rep("        if (document.readyState === \"loading\" || !document.documentElement || !document.body) return;\n",
  "        if (document.readyState === \"loading\" || !document.documentElement || !document.body) return;\n" +
  "        // off in the script's Settings: no panel, no bots\n" +
  "        if (!enabled()) {\n" +
  "            if (uiHost) uiHost.style.display = \"none\";\n" +
  "            if (botConfig.startedBots) startBots(\"stop\");\n" +
  "            return;\n" +
  "        }\n" +
  "        if (uiHost) uiHost.style.display = \"\";\n");

rep("    function onKeyDown(event) {\n", "    function onKeyDown(event) {\n        if (!enabled()) return;\n");

// no WebSocket.prototype hook: the server (with its party) comes from the script
rep("        hookWebSocket();\n",
  "        setInterval(() => {\n" +
  "            try { const u = window.__maplusBots && window.__maplusBots.server(); if (u) botConfig.agarServer = u; } catch (e) {}\n" +
  "        }, 500);\n");

// following the mouse: from the start (ScarzBots only followed from 132 mass on and farmed food
// until then: in today's game that's minutes, the bots "didn't follow"). Food is the AI mode's (F).
// (the extension's copy in this repo's sibling folder already has it)
if (!s.includes("            if (this.followMouse) {\n                if (true) {"))
  rep("            if (this.followMouse) {\n                if ((bot.size * bot.size) / 100 >= 132) {",
    "            if (this.followMouse) {\n                if (true) {");

// The mouse: 25 packets a second for every bot (every move() call) was 3750 a second from one IP with
// 150 bots: the server took the connections and the spawns and dropped the moves (bots there, not
// moving, AI included). A bot sends its target when it changes, or again after a while, and all of
// them together stay under ~600 a second (the server keeps the last target: the bot keeps going).
rep("        moveTo(x, y) {\n",
  "        moveTo(x, y) {\n" +
  "            const now = Date.now(), gap = Math.max(40, Math.round(bots.length * 1000 / 600));\n" +
  "            if (this._mvAt && now - this._mvAt < gap / 2) return;\n" +
  "            if (this._mvAt && now - this._mvAt < gap * 4 && Math.abs(x - this._mvX) < 25 && Math.abs(y - this._mvY) < 25) return;\n" +
  "            this._mvAt = now; this._mvX = x; this._mvY = y;\n");

// debugging / the script: MAPlus.scarz = { config, bots }
rep("    const bots = [];\n", "    const bots = [];\n    if (MP) MP.scarz = { config: botConfig, bots: bots };\n");

// its settings under the script's keys (maplus_bots_*): nothing of agar.io's own storage
rep("const v = localStorage.getItem(key);", "const v = localStorage.getItem(\"maplus_bots_\" + key);");
rep("try { localStorage.setItem(key, value); } catch (e) {}", "try { localStorage.setItem(\"maplus_bots_\" + key, value); } catch (e) {}");

new Function(s); // valid JS
fs.writeFileSync(path.join(__dirname, "..", "src", "bots.js"), s);
console.log("wrote src/bots.js", (s.length / 1024 | 0) + " KB");
