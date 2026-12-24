// NativeCoordinator against a fake window.puzzleboxNative, verifying hits with the REAL JS reference.
import test from "node:test";
import assert from "node:assert";
import { NativeCoordinator } from "../app/src/native-engine.js";
import { privToAddress } from "../app/src/reference/address.js";

const KEY = 0x6ff95d5675a4be277en;
const fakeApi = () => {
  const calls = []; let cb = null;
  return { calls, api: {
    info: async () => ({}), start: async (o) => { calls.push(["start", o]); }, stop: async () => { calls.push(["stop"]); },
    on: (f) => { cb = f; return () => { cb = null; }; } }, emit: (m) => cb && cb(m), listening: () => cb !== null };
};
// Waits until the test can go on, however long the address check takes on a busy computer. A fixed 20 ms was sometimes too
// short: nobody was listening yet, and the test waited for an answer to something nobody had heard.
const until = async (ready) => {
  for (let i = 0; !ready(); i++) { assert.ok(i < 5000, `still waiting for ${ready}`); await new Promise((r) => setTimeout(r, 2)); }
};
// a moment for something wrong to happen, where the test checks that nothing does
const tick = () => new Promise((r) => setTimeout(r, 20));

test("translates start parameters and progress", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api); nc.throttlePct = 60;
  const prog = []; const p = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, puzzle: 71, payout: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", onProgress: (x) => prog.push(x), onHit: () => assert.fail() });
  await until(f.listening);
  // the puzzle and the payout address go with it: the main process keeps them as the claim's context
  assert.deepEqual(f.calls[0][1], { rangeStart: (KEY - 10n).toString(16), rangeEnd: (KEY + 10n).toString(16), pkh: "1b7e007865dea74525d58d20b97deb4e27a26470", throttle: 60, puzzle: 71, payout: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" });
  f.emit({ ev: "progress", total: "123456789012345678901", rate: 5e8, chunk: "6ff95d5675", span: "4112", launch: 99 });
  f.emit({ ev: "progress", total: "5", rate: 0, chunk: "1", span: "1", launch: 1 });
  await until(() => prog.length === 2);
  assert.equal(prog[0].totalChecked, 123456789012345678901n); assert.equal(prog[0].rate, 5e8); assert.equal(prog[0].chunkPriv, 0x6ff95d5675n);
  assert.equal(prog[1].rate, null);
  nc.stop(); f.emit({ ev: "stopped", reason: "stop" }); await p; assert.equal(nc.running, false); assert.ok(!f.listening());
});

test("progress carries the chunk layout; a cc line becomes a closest call; bad cc lines are dropped", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api);
  const prog = [], cc = [];
  const p = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress: (x) => prog.push(x), onClosest: (x) => cc.push(x), onHit: () => assert.fail() });
  await until(f.listening);
  f.emit({ ev: "progress", total: "5", rate: 1, chunk: "6ff95d5675", span: "4112", launch: 99, threads: 8, cdone: "1026" });
  f.emit({ ev: "progress", total: "6", rate: 1, chunk: "1", span: "1", launch: 1 });   // an older worker: no layout
  f.emit({ ev: "cc", priv: "6ff95d5675a4be277e", bits: 41 });
  for (const bad of [{ priv: "zz", bits: 41 }, { priv: "1", bits: "41" }, { priv: "", bits: 30 }, { bits: 30 }, { priv: "1", bits: 30.5 }]) f.emit({ ev: "cc", ...bad });
  await tick();
  assert.equal(prog[0].chunkThreads, 8); assert.equal(prog[0].chunkDone, 1026n);
  assert.equal(prog[1].chunkThreads, undefined); assert.equal(prog[1].chunkDone, undefined);
  assert.deepEqual(cc, [{ type: "closest", priv: KEY, bits: 41 }]);
  assert.equal(nc.running, true, "a closest call never ends or restarts the search");
  nc.stop(); f.emit({ ev: "stopped", reason: "stop" }); await p;
});

test("verified hit is reported once, with the JS-reference address, and ends the search", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api); const hits = [];
  const p = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit: (h) => hits.push(h) });
  await until(f.listening); f.emit({ ev: "hit", priv: KEY.toString(16) }); await p;
  assert.equal(hits.length, 1); assert.deepEqual(hits[0], { priv: KEY, addr, verified: true });
});

test("a key the JS reference does not confirm is flagged unverified and the search restarts", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api); const hits = [];
  nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit: (h) => hits.push(h) });
  await until(f.listening); f.emit({ ev: "hit", priv: (KEY + 1n).toString(16) }); await until(() => hits.length);
  assert.equal(hits.length, 1); assert.equal(hits[0].verified, false);
  assert.equal(f.calls.filter((c) => c[0] === "start").length, 2, "search was restarted");
  assert.equal(nc.running, true);
});

test("a key outside the configured range is not verified even if the address matches", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api); const hits = [];
  nc.start({ rangeStart: KEY + 1n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit: (h) => hits.push(h) });
  await until(f.listening); f.emit({ ev: "hit", priv: KEY.toString(16) }); await until(() => hits.length);
  assert.equal(hits[0].verified, false);
});

test("worker errors end the search and surface a message", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api); const msgs = [];
  globalThis.dispatchEvent = (e) => { msgs.push(e.detail); return true; };
  const p = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit() {} });
  await until(f.listening); f.emit({ ev: "error", msg: "range smaller than one chunk" }); await p;
  assert.match(msgs[0].msg, /range smaller/); delete globalThis.dispatchEvent;
});

test("Stop's 3-second fallback ends only that search, never one started again meanwhile", async () => {
  const addr = await privToAddress(KEY);
  const f = fakeApi(); const nc = new NativeCoordinator(f.api);
  const timers = [];
  const stopCapturing = () => {   // capture only the fallback timer Stop sets (tick() needs the real setTimeout)
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => { timers.push(fn); return { unref() {} }; };
    try { nc.stop(); } finally { globalThis.setTimeout = real; }
  };
  const p1 = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit() {} });
  await until(f.listening); stopCapturing(); f.emit({ ev: "stopped", reason: "stop" }); await p1;
  let ended = false;
  const p2 = nc.start({ rangeStart: KEY - 10n, rangeEnd: KEY + 10n, targetAddress: addr, onProgress() {}, onHit() {} }).then(() => { ended = true; });
  await until(f.listening);
  assert.equal(timers.length, 1);
  timers[0]();   // the first Stop's fallback fires now
  await tick();
  assert.equal(ended, false, "the new search still runs"); assert.equal(nc.running, true);
  stopCapturing(); f.emit({ ev: "stopped", reason: "stop" }); await p2;
});
