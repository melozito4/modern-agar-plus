// node --test test/proto.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const P = require("../src/proto.js");

const EP = "web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/16-60-98-127";
const VER = "25.5.4-8-g47678c85";

test("version matches package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.strictEqual(P.CFG.version, pkg.version);
});

// captured live from today's core (2026-12-02): 241 with K = 0x81503164, then its first two mouse packets
test("today's core: key derivation matches captured traffic", () => {
  let k = P.murmur2(EP + VER, 255);
  const pkts = [[152, 226, 110, 191, 119, 1, 106, 191, 119, 254, 175, 16, 9], [197, 238, 91, 4, 42, 124, 64, 4, 42, 82, 133, 171, 84]];
  for (const p of pkts) {
    const u = P.xorInPlace(new Uint8Array(p), k);
    assert.strictEqual(u[0], 16);
    assert.strictEqual(new DataView(u.buffer).getUint32(9, true), 0x81503164);
    k = P.rotateKey(k);
  }
});

test("CoreLink: plays the server for a core (round trip both ways)", () => {
  const url = "wss://" + EP;
  const link = new P.CoreLink(url, 0x12345678);
  const core = new P.FakeCore(url);
  core.on241(link.hello(VER));
  assert.strictEqual(core.K, 0x12345678);
  // core -> us: mouse, spawn, split
  const mouse = new Uint8Array(13); mouse[0] = 16; new DataView(mouse.buffer).setInt32(1, -1234, true);
  let got = link.fromCore(core.send(mouse));
  assert.strictEqual(got[0], 16);
  assert.strictEqual(new DataView(got.buffer).getInt32(1, true), -1234);
  got = link.fromCore(core.send(new Uint8Array([0, 65, 66, 0])));
  assert.deepStrictEqual([...got], [0, 65, 66, 0]);
  got = link.fromCore(core.send(new Uint8Array([17])));
  assert.deepStrictEqual([...got], [17]);
  // us -> core
  const pkt = new Uint8Array([32, 1, 2, 3, 4]);
  assert.deepStrictEqual([...core.recv(link.toCore(pkt))], [...pkt]);
  assert.strictEqual(link.which, EP);
});

test("CoreLink: party url (query) — the spelling that decrypts is kept", () => {
  const url = "wss://" + EP + "?party_id=ABC123";
  for (const coreUses of [EP + "?party_id=ABC123", EP]) {
    const link = new P.CoreLink(url, 777);
    const core = new P.FakeCore("wss://" + coreUses);
    core.on241(link.hello(VER));
    const m = new Uint8Array(13); m[0] = 16;
    const got = link.fromCore(core.send(m));
    assert.strictEqual(got[0], 16);
    assert.strictEqual(link.which, coreUses);
    assert.deepStrictEqual([...link.fromCore(core.send(new Uint8Array([21])))], [21]);
  }
});

// seen live: the core keys on MC.getHost() (the host the site's UI stored), not on the url it dialled
test("CoreLink: the UI's host as an extra spelling", () => {
  const other = "web-arenas-live-v25-0.agario.miniclippt.com/eu-west-2/3-8-78-109";
  const link = new P.CoreLink("wss://" + EP, 42);
  const core = new P.FakeCore("wss://" + other);
  core.on241(link.hello(VER, [other]));
  const m = new Uint8Array(13); m[0] = 16;
  assert.strictEqual(link.fromCore(core.send(m))[0], 16);
  assert.strictEqual(link.which, other);
  // measured: K 2718797431, ver above, UI host `other` -> the core's first key
  assert.strictEqual(P.murmur2(other + VER, 255), 3898229520);
});

test("CoreLink: handshake before 241 is swallowed", () => {
  const link = new P.CoreLink("wss://" + EP);
  assert.strictEqual(link.fromCore(new Uint8Array([254, 23, 0, 0, 0])), null);
});

function serverPair() {
  // a fake server for one Translator: encrypts with K ^ 31129 after its 241
  const t = new P.Translator(EP);
  const K = 0xdeadbeef;
  const w = new P.Writer().u8(241).u32(K);
  for (const c of VER) w.u8(c.charCodeAt(0));
  t.fromServer(w.u8(0).out().buffer);
  const inKey = (K ^ P.CFG.clientVersion) >>> 0;
  return { t, send: (u8) => t.fromServer(P.xorInPlace(new Uint8Array(u8), inKey).buffer) };
}
function cells(list, removed) {
  const w = new P.Writer().u8(16).u8(0).u8(0);
  for (const c of list) {
    w.u32(c.id).u32(c.x).u32(c.y).u8(c.size & 255).u8(c.size >> 8).u8(c.flags || 0);
    if (c.ext !== undefined) w.u8(c.ext);
    if (c.flags & 2) w.bytes(c.rgb || [1, 2, 3]);
    if (c.flags & 8) w.bytes([...Buffer.from(c.name)]).u8(0);
    if (c.ext & 4) w.u32(c.pid);
  }
  w.u32(0).u8((removed || []).length).u8(0);
  (removed || []).forEach((r) => w.u32(r));
  return w.out();
}

test("Translator.modern: leaderboard, teams, minimap pass through; border keeps its tail", () => {
  const { t, send } = serverPair();
  t.modern = true;
  const lb = new Uint8Array([53, 0x02, 65, 0, 0x08]);
  let out = send(lb);
  assert.deepStrictEqual([...out.toCore[0]], [...lb]);
  assert.strictEqual(t.board.length, 2);
  assert.strictEqual(t.board[0].name, "A");
  assert.ok(t.board[1].me);
  const mm = new Uint8Array([69, 1, 2, 3]);
  assert.deepStrictEqual([...send(mm).toCore[0]], [...mm]);
  const b = new Uint8Array(41); b[0] = 64;
  const dv = new DataView(b.buffer);
  [-7071 + 500, -7071 + 300, 7071 + 500, 7071 + 300].forEach((v, i) => dv.setFloat64(1 + i * 8, v, true));
  b[40] = 9;
  t.normalize = true;
  t.borderXf = () => ({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
  out = send(b);
  assert.strictEqual(out.toCore[0].length, 41);
  assert.strictEqual(out.toCore[0][40], 9);
  assert.deepStrictEqual(t.xf, { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
});

test("Translator.modern: cells keep the player id (today's core finds skins by it), no nick added; unknown core ops go out", () => {
  const { t, send } = serverPair();
  t.modern = true; t.injectNick = false;
  t.ownIds = [5];
  const out = send(cells([{ id: 5, x: 10, y: 20, size: 50, flags: 0x82, ext: 4, pid: 99 }]));
  const r = P.cellUpdates(out.toCore[0]);
  assert.deepStrictEqual(r.cells.map((c) => c.id), [5]);
  assert.strictEqual(t.playerId, 99);
  const c = out.toCore[0];
  // id(4) x(4) y(4) size(2) flags ext rgb(3) pid(4) then 0 terminator: no name
  assert.strictEqual(c[3 + 14], 0x82);
  assert.strictEqual(c[3 + 15], 4);
  assert.strictEqual(new DataView(c.buffer).getUint32(3 + 19, true), 99);
  assert.strictEqual(new DataView(c.buffer).getUint32(3 + 23, true), 0);
  // the world keeps it, and gives it back in a snapshot
  const w = new P.World(); w.apply(c);
  assert.strictEqual(w.cells[5].pid, 99);
  const snap = w.snapshot([])[0], w2 = new P.World(); w2.apply(snap);
  assert.strictEqual(w2.cells[5].pid, 99);
  assert.deepStrictEqual(P.cellUpdates(snap).cells.map((x) => x.id), [5]);
  t.fromCore(new Uint8Array([0, 66, 0])); // spawn as it is
  assert.strictEqual(t.nick, "B");
  assert.strictEqual(t.fromCore(new Uint8Array([22])).toServer.length, 1);
  assert.strictEqual(t.fromCore(new Uint8Array([227, 1, 0])).toServer.length, 0);
});

test("Translator.modern: account messages reach the core only when asked", () => {
  const { t, send } = serverPair();
  t.modern = true;
  let app = null;
  t.onApp = (p) => { app = p; };
  assert.strictEqual(send(new Uint8Array([102, 8, 1])).toCore.length, 0);
  assert.deepStrictEqual([...app], [8, 1]);
  t.appToCore = true;
  assert.strictEqual(send(new Uint8Array([102, 8, 1])).toCore.length, 1);
});

test("removalPacket: a cell update that only removes", () => {
  const u = P.cellUpdates(P.removalPacket([7, 8]));
  assert.deepStrictEqual(u.cells, []);
  assert.deepStrictEqual(u.gone, [7, 8]);
});

test("readBoard: 54 has two more bytes first", () => {
  const b = P.readBoard(new Uint8Array([54, 1, 0, 0x06, 67, 0, 5, 0, 0, 0]));
  assert.deepStrictEqual(b, [{ name: "C", id: 5, me: false }]);
});

test("World keeps a cell's other ext bits (0x01 on some food) and gives them back", () => {
  // id 7, x 1, y 2, size 10, flags 0x82 (ext, rgb), ext 0x01, rgb
  const w0 = new P.Writer().u8(16).u8(0).u8(0).u32(7).u32(1).u32(2).u8(10).u8(0).u8(0x82).u8(0x01).bytes([1, 2, 3]).u32(0).u8(0).u8(0);
  const w = new P.World(); w.apply(w0.out());
  assert.strictEqual(w.cells[7].ext, 1);
  const snap = w.snapshot([])[0], w2 = new P.World(); w2.apply(snap);
  assert.strictEqual(w2.cells[7].ext, 1);
  assert.deepStrictEqual([...w2.cells[7].rgb], [1, 2, 3]);
});
