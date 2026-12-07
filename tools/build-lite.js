// Builds the "agar.io Full Map + Zoom" extension (lite/dist/): the official client plus unlimited
// zoom out and the full map, in one file that can be dropped into any other extension.
//   node tools/build-lite.js
// The full map, its frames and its skins come straight from src/plus.js (between the markers
// below), so a fix there is a fix here after a build.
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8").replace(/\r\n/g, "\n");
const pkg = JSON.parse(read("package.json"));
const plus = read("src/plus.js");
function between(a, b) {
  const i = plus.indexOf(a), j = plus.indexOf(b, i + 1);
  if (i < 0 || j < 0) throw new Error("marker not found: " + (i < 0 ? a : b));
  return plus.slice(i, j);
}
const parts = [
  read("src/proto.js"),
  read("lite/head.js"),
  between("  // ---------------------------------------------------------------- skins (cell 2's panel)", "  // ---------------------------------------------------------------- the core's socket"),
  between("  // frames on public servers", "  // a socket the core opened before this script was there"),
  between("  // ---------------------------------------------------------------- full map", "  // Debugging dented cells"),
  read("lite/tail.js")
];
const code = parts.join("\n");
new Function(code); // valid JS
const out = path.join(root, "lite", "dist");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "maplus-lite.js"), code);
// the same as a userscript (Tampermonkey: one file, nothing fetched)
fs.writeFileSync(path.join(out, "maplus-lite.user.js"), [
  "// ==UserScript==",
  "// @name         agar.io Full Map + Zoom",
  "// @namespace    maplus-lite",
  `// @version      ${pkg.version}`,
  "// @description  agar.io as it is, with unlimited zoom out and the full map (Alt+M)",
  "// @match        https://agar.io/*",
  "// @run-at       document-start",
  "// @grant        none",
  "// ==/UserScript==",
  ""
].join("\n") + code);
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({
  manifest_version: 3,
  name: "agar.io Full Map + Zoom",
  version: pkg.version,
  description: "Today's agar.io with only two things added: unlimited zoom out and the full map (Alt+M). Works next to other agar.io extensions.",
  minimum_chrome_version: "111",
  content_scripts: [{ matches: ["*://agar.io/*", "*://*.agar.io/*"], js: ["maplus-lite.js"], run_at: "document_start", world: "MAIN" }]
}, null, 2) + "\n");
console.log("wrote lite/dist (" + (code.length / 1024 | 0) + " KB), version " + pkg.version);
