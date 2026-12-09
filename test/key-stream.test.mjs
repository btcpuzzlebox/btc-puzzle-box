// app/src/key-stream.js: the live key stream's sampling, pausing and clearing, with injected randomness, timers and window.
import test from "node:test";
import assert from "node:assert";
import { createKeyStream, matchChars, shortKey } from "../app/src/key-stream.js";

const TARGET = "1BY8GQbnueYofwSuFAT3USAhGjPrkxDdW9";
const rig = (o = {}) => {
  const listeners = []; const doc = { hidden: false, addEventListener: (ev, f) => { if (ev === "visibilitychange") listeners.push(f); } };
  const timers = []; let id = 0;
  const api = { set: (f, ms) => { const t = { id: ++id, f, ms, live: true }; timers.push(t); return t; }, clear: (t) => { t.live = false; } };
  const queue = o.random || [];
  const ks = createKeyStream({ derive: o.derive || (async (k) => `1K${k.toString(16)}`), targetAddress: TARGET, doc, timers: api, random: () => (queue.length ? queue.shift() : 0.5), now: () => 7 });
  return { ks, doc, timers, hide: (h) => { doc.hidden = h; for (const f of listeners) f(); }, live: () => timers.filter((t) => t.live).length };
};
const LAYOUT = { chunkPriv: 0x1000n, chunkSpan: 8000n, chunkThreads: 8, chunkDone: 300n };   // S = 1000

test("matchChars is the length of the common prefix", () => {
  assert.equal(matchChars("1BY8", "1BY9"), 3); assert.equal(matchChars("abc", "abc"), 3); assert.equal(matchChars("abc", "abcd"), 3);
  assert.equal(matchChars("", "abc"), 0); assert.equal(matchChars("xyz", "abc"), 0);
});

test("shortKey keeps both ends of a long key", () => {
  assert.equal(shortKey("abc"), "abc"); assert.equal(shortKey("1234567890abcdef1234"), "123456…ef1234");
});

test("a sample lies inside [chunk + t*S, chunk + t*S + cdone) for any random draw", async () => {
  const draws = [0, 0.999999, 0.3, 0.7, 0.5, 0.01, 0.9999, 0, 0.123, 0.876];
  for (let i = 0; i < draws.length; i += 2) {
    const { ks } = rig({ random: [draws[i], draws[i + 1]] });
    ks.observe(LAYOUT);
    const line = await ks.tick();
    const key = BigInt("0x" + line.key);
    const t = Math.floor(draws[i] * 8), off = BigInt(Math.floor(draws[i + 1] * 300));
    assert.equal(key, 0x1000n + BigInt(t) * 1000n + off);
    assert.ok(key >= 0x1000n + BigInt(t) * 1000n && key < 0x1000n + BigInt(t) * 1000n + 300n);
  }
  // a chunk with a different thread count and done: S = span / threads
  const { ks } = rig({ random: [0.999999, 0.999999] });
  ks.observe({ chunkPriv: 100n, chunkSpan: 4000n, chunkThreads: 4, chunkDone: 7n });
  assert.equal(BigInt("0x" + (await ks.tick()).key), 100n + 3n * 1000n + 6n);
});

test("incomplete or odd progress is ignored; the sample uses the line's address and its shared characters", async () => {
  const { ks, timers } = rig();
  for (const bad of [null, {}, { ...LAYOUT, chunkThreads: undefined }, { ...LAYOUT, chunkDone: undefined }, { ...LAYOUT, chunkDone: 0n }, { ...LAYOUT, chunkThreads: 0 }, { ...LAYOUT, chunkSpan: 3n }]) ks.observe(bad);
  assert.equal(await ks.tick(), null); assert.equal(timers.length, 0);
  const t = rig({ derive: async () => "1BY8xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" });
  t.ks.observe(LAYOUT);
  const line = await t.ks.tick();
  assert.equal(line.matchChars, 4); assert.equal(line.closest, false);
});

test("keeps the last 12 lines", async () => {
  const { ks } = rig(); ks.observe(LAYOUT);
  for (let i = 0; i < 20; i++) await ks.tick();
  assert.equal(ks.lines().length, 12);
});

test("the timer runs every 200 ms and stops while the window is hidden; a hidden tick samples nothing", async () => {
  const { ks, timers, hide, live } = rig();
  ks.observe(LAYOUT);
  assert.equal(live(), 1); assert.equal(timers[0].ms, 200);
  ks.observe(LAYOUT); assert.equal(timers.length, 1, "one timer, however many progress reports");
  hide(true);
  assert.equal(live(), 0);
  assert.equal(await ks.tick(), null, "nothing is sampled while hidden");
  ks.observe(LAYOUT); assert.equal(live(), 0, "progress does not wake it while hidden");
  hide(false);
  assert.equal(live(), 1);
  assert.ok(await ks.tick());
});

test("stop clears the lines and the layout and the timer", async () => {
  const { ks, live } = rig();
  ks.observe(LAYOUT); await ks.tick(); await ks.tick();
  assert.equal(ks.lines().length, 2);
  ks.stop();
  assert.equal(ks.lines().length, 0); assert.equal(live(), 0); assert.equal(await ks.tick(), null, "no layout: nothing to sample");
  ks.observe(LAYOUT); assert.equal(live(), 1, "a new search starts it again");
});

test("a sample derived after Stop is dropped", async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { ks } = rig({ derive: async () => { await gate; return "1abc"; } });
  ks.observe(LAYOUT);
  const p = ks.tick(); ks.stop(); release();
  assert.equal(await p, null); assert.equal(ks.lines().length, 0);
});

test("addClosest puts the closest call in the stream at once, marked", () => {
  const { ks } = rig();
  const line = ks.addClosest({ bits: 41, key: "00000000000000000000000000000000000000000000006ff95d5675a4be277e", address: "1BY8zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" });
  assert.equal(line.closest, true); assert.equal(line.key, "6ff95d5675a4be277e"); assert.equal(line.matchChars, 4);
  assert.deepEqual(ks.lines().map((l) => l.closest), [true]);
  assert.equal(ks.addClosest({}), null);
});

test("onAddress hears sampled addresses only, and a failing listener does not stop the stream", async () => {
  const heard = [];
  const { ks } = rig({ derive: async () => "1BoxExample" });
  ks.onAddress((a) => heard.push(a)); ks.onAddress(() => { throw new Error("listener bug"); });
  ks.observe(LAYOUT);
  await ks.tick();
  ks.addClosest({ bits: 30, key: "1", address: "1BTCxxxx" });
  assert.deepEqual(heard, ["1BoxExample"]);
  assert.equal(ks.lines().length, 2);
});

test("a derive that throws or answers nonsense pushes nothing and the next tick works", async () => {
  let n = 0;
  const { ks } = rig({ derive: async () => { n++; if (n === 1) throw new Error("boom"); if (n === 2) return 42; return "1ok"; } });
  ks.observe(LAYOUT);
  assert.equal(await ks.tick(), null); assert.equal(await ks.tick(), null);
  assert.equal((await ks.tick()).address, "1ok");
});

import { createKeyStream as _mk } from "../app/src/key-stream.js";
import { test as _t } from "node:test";
import _assert from "node:assert/strict";
_t("addClosest after stop (stale generation) is dropped", () => {
  const ks = _mk({ derive: async () => "1x", targetAddress: "1x", doc: null });
  const g = ks.generation;
  ks.stop();
  _assert.equal(ks.addClosest({ key: "ab", address: "1abc", bits: 30 }, g), null);
  _assert.equal(ks.lines().length, 0);
  _assert.ok(ks.addClosest({ key: "ab", address: "1abc", bits: 30 }, ks.generation));
});
