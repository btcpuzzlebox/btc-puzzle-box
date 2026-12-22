import { test } from "node:test";
import assert from "node:assert/strict";
import { FEE_POLICY, normalizeFeeRate, validQuote, chooseFeeRate, fetchFeeQuotes, createFeeTracker, decideClaimFee, ladderRates } from "../app/src/claim-fee.js";

const ok = (j) => async () => ({ ok: true, status: 200, json: async () => j });
const SRC = [{ name: "a", url: "u1", pick: (j) => j.r }, { name: "b", url: "u2", pick: (j) => j.r }];
const byUrl = (m) => async (u) => ({ ok: true, status: 200, json: async () => m[u] });

test("normalizeFeeRate rounds up, accepts bigint, rejects junk", () => {
  assert.equal(normalizeFeeRate(69), 69n); assert.equal(normalizeFeeRate(69.1), 70n); assert.equal(normalizeFeeRate(7n), 7n);
  for (const bad of [0, -1, NaN, Infinity, "5", null, undefined, 5001, 5001n, 0n]) assert.throws(() => normalizeFeeRate(bad), /fee rate/);
  assert.equal(normalizeFeeRate(5000), 5000n);
});
test("validQuote", () => {
  assert.ok(validQuote(5)); for (const b of [0, -1, NaN, "3", 100001, null]) assert.ok(!validQuote(b));
});
test("no quotes -> floor", () => { const d = chooseFeeRate({ quotes: [] }); assert.equal(d.rate, 69); assert.equal(d.basis, "floor"); });
test("low network -> floor", () => assert.equal(chooseFeeRate({ quotes: [{ rate: 5 }] }).rate, 69));
test("high network -> highest quote x headroom", () => {
  const d = chooseFeeRate({ quotes: [{ rate: 100 }, { rate: 200 }] }); assert.equal(d.rate, 300); assert.equal(d.basis, "network");
});
test("cap applies", () => { const d = chooseFeeRate({ quotes: [{ rate: 5000 }] }); assert.equal(d.rate, 2000); assert.equal(d.basis, "cap"); });
test("affordability beats cap and floor", () => {
  const d = chooseFeeRate({ quotes: [{ rate: 1000 }], affordableMax: 40 }); assert.equal(d.rate, 40); assert.equal(d.basis, "affordability");
});
test("insane and bad quotes are dropped", () => {
  const d = chooseFeeRate({ quotes: [{ rate: 1e9 }, { rate: NaN }, { rate: 90 }] });
  assert.equal(d.rate, 135); assert.equal(d.dropped.length, 2); assert.equal(d.used.length, 1);
});
test("exact boundary: want == floor stays floor basis", () => {
  const d = chooseFeeRate({ quotes: [{ rate: 46 }] }); assert.equal(d.rate, 69); assert.equal(d.basis, "floor");
});
test("fetchFeeQuotes parses and survives failing sources", async () => {
  const f = async (u) => { if (u === "u2") throw new Error("down"); return { ok: true, json: async () => ({ r: 12 }) }; };
  const q = await fetchFeeQuotes({ fetchFn: f, sources: SRC, timeoutMs: 100 });
  assert.equal(q[0].rate, 12); assert.ok(Number.isNaN(q[1].rate));
});
test("fetchFeeQuotes: hung source is bounded", async () => {
  const f = () => new Promise(() => {});
  const t0 = Date.now(); const q = await fetchFeeQuotes({ fetchFn: f, sources: SRC, timeoutMs: 50 });
  assert.ok(Date.now() - t0 < 1000); assert.ok(q.every((x) => Number.isNaN(x.rate)));
});
test("fetchFeeQuotes: HTTP error counts as failure", async () => {
  const q = await fetchFeeQuotes({ fetchFn: async () => ({ ok: false, status: 500, json: async () => ({ r: 99 }) }), sources: SRC, timeoutMs: 50 });
  assert.ok(q.every((x) => Number.isNaN(x.rate)));
});
test("tracker: caches, expires, stops", async () => {
  let t = 0, cleared = 0; const timers = [];
  const tr = createFeeTracker({ fetchFn: ok({ r: 50 }), sources: SRC, now: () => t, setTimer: (fn) => (timers.push(fn), 1), clearTimer: () => { cleared++; } });
  assert.equal(tr.latest(), null);
  await tr.refresh(); assert.ok(tr.latest());
  t = FEE_POLICY && 1800001; assert.equal(tr.latest(), null);
  tr.start(); tr.start(); assert.equal(timers.length, 1);
  tr.stop(); tr.stop(); assert.equal(cleared, 1);
});
test("tracker: failed refresh keeps old snapshot", async () => {
  let good = true;
  const tr = createFeeTracker({ fetchFn: async () => { if (!good) throw new Error("x"); return { ok: true, json: async () => ({ r: 80 }) }; }, sources: SRC });
  await tr.refresh(); good = false; await tr.refresh();
  assert.equal(tr.latest().quotes[0].rate, 80);
});
test("decideClaimFee: live fetch when cold, never throws, floor on failure", async () => {
  const d = await decideClaimFee({ fetchFn: byUrl({ u1: { r: 200 }, u2: { r: 100 } }), sources: SRC });
  assert.equal(d.rate, 300);
  const f = await decideClaimFee({ fetchFn: async () => { throw new Error("net"); }, sources: SRC });
  assert.equal(f.rate, 69);
  const g = await decideClaimFee({ tracker: { latest() { throw new Error("boom"); } }, sources: SRC });
  assert.equal(g.rate, 69); assert.match(g.reason, /lookup failed/);
});
test("decideClaimFee: affordability bound from prize size", async () => {
  // prize barely above payout: (601000-600000)/ (10+148*1+34*1=192) = 5 sat/vB
  const d = await decideClaimFee({ fetchFn: ok({ r: 500 }), sources: SRC, totalInput: 600001000n, numInputs: 1, userPayout: 600000000n,
    vbytes: (i, o) => 10 + 148 * i + 34 * o });
  assert.equal(d.rate, 5); assert.equal(d.basis, "affordability");
});

test("ladderRates: 2x and 4x, held under the ceiling and what the prize can pay, only while higher", () => {
  assert.deepEqual(ladderRates({ rate: 100 }), [200, 400]);
  assert.deepEqual(ladderRates({ rate: 2000 }), [4000, 5000]);
  assert.deepEqual(ladderRates({ rate: 5000 }), []);
  assert.deepEqual(ladderRates({ rate: 100, affordableMax: 250 }), [200, 250]);
  assert.deepEqual(ladderRates({ rate: 100, affordableMax: 150.7 }), [150]);
  assert.deepEqual(ladderRates({ rate: 100, affordableMax: 100 }), []);
  for (const bad of [{}, { rate: "100" }, { rate: NaN }, { rate: 100, affordableMax: "x" }]) assert.throws(() => ladderRates(bad), /finite number/);
});

test("decideClaimFee reports the affordability bound the ladder uses", async () => {
  const d = await decideClaimFee({ tracker: { latest: () => ({ quotes: [] }) }, totalInput: 1_000_000n, numInputs: 1, userPayout: 1000n, vbytes: () => 192n });
  assert.equal(d.affordableMax, 5203);
});
