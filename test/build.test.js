// node --test test/build.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.join(__dirname, "..");
test("the userscript builds, carries this version and runs boot before anything", () => {
  execFileSync(process.execPath, [path.join(root, "tools", "build.js")], { cwd: root, stdio: "pipe" });
  const us = fs.readFileSync(path.join(root, "userscript", "modern-agar-plus.user.js"), "utf8");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.match(us, new RegExp("// @version\s+" + pkg.version.replace(/\./g, "\.") + "\n"));
  assert.match(us, /@run-at\s+document-start/);
  assert.ok(us.indexOf("run(BOOT);") > 0 && us.indexOf("run(BOOT);") < us.indexOf("latestConfig().then"));
  new Function(us); // valid JS
});
test("config.json names a release on jsDelivr", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "userscript", "config.json"), "utf8"));
  assert.match(cfg.assets, /^https:\/\/cdn\.jsdelivr\.net\/gh\/melozito4\/modern-agar-plus@v[0-9.]+\/src\/$/);
});
