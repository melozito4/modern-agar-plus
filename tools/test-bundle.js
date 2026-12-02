// Test helper: proto.js + plus.js without comments, deflated and base64'd, for pasting into a page
// (the browser used for live tests can't reach a local server). Writes the injection snippet.
//   node tools/test-bundle.js > out.txt
const fs = require("fs"), path = require("path"), z = require("zlib");
const root = path.join(__dirname, "..");
function strip(js) {
  return js.replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, "").split("\n")
    .filter((l) => !/^\s*\/\//.test(l)).map((l) => l.replace(/^\s+/, "")).filter((l) => l).join("\n");
}
const files = process.argv.slice(2).length ? process.argv.slice(2) : ["src/proto.js", "src/plus.js"];
const js = files.map((f) => strip(fs.readFileSync(path.join(root, f), "utf8"))).join("\n");
new Function(js); // syntax check
const b = z.deflateRawSync(Buffer.from(js), { level: 9 }).toString("base64");
process.stdout.write(`(async()=>{const b=atob("${b}");const u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);` +
  `const t=await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();` +
  `const s=document.createElement("script");s.textContent=t;document.head.appendChild(s);return t.length})()`);
