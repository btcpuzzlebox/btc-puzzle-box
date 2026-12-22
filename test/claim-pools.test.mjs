// app/src/shield.js and slipstream.js: a pool's answer counts as an acceptance only if it is a real success carrying
// the txid of the transaction we signed (a fake network; no request leaves this process).
import test from "node:test";
import assert from "node:assert";
import { submitToShield, pickShieldTier } from "../app/src/shield.js";
import { submitToSlipstream } from "../app/src/slipstream.js";

const T = "ab".repeat(32), OTHER = "cd".repeat(32);
const answer = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => (typeof body === "function" ? body() : body) });
const withFetch = async (fn, run) => { const real = globalThis.fetch; globalThis.fetch = fn; try { return await run(); } finally { globalThis.fetch = real; } };

test("Shield: only a 200 with our txid is an acceptance; gateway pages and null results are failures", async () => {
  assert.deepEqual(await withFetch(answer(200, { result: T.toUpperCase() }), () => submitToShield("00", T)), { txid: T });
  const fails = [
    [answer(502, { result: T }), /HTTP 502/],
    [answer(200, { result: null }), /no transaction id/],
    [answer(200, { message: "ok" }), /no transaction id/],
    [answer(200, { result: "not-a-txid" }), /no transaction id/],
    [answer(200, { result: OTHER }), /different transaction id/],
    [answer(200, { error: { code: -26, message: "min relay fee not met" } }), /Shield RPC error -26/],
    [answer(200, () => { throw new Error("html"); }), /non-JSON/],
  ];
  for (const [f, re] of fails) await assert.rejects(withFetch(f, () => submitToShield("00", T)), re);
});

test("Slipstream: a txid other than ours is not an acceptance", async () => {
  assert.deepEqual(await withFetch(answer(200, { status: "success", message: T }), () => submitToSlipstream("00", T)), { txid: T });
  await assert.rejects(withFetch(answer(200, { status: "success", message: OTHER }), () => submitToSlipstream("00", T)), /different transaction id/);
  await assert.rejects(withFetch(answer(403, { error: "nope" }), () => submitToSlipstream("00", T)), /nope/);
  // the HTTP status travels with the error: the fee ladder tells a refusal (4xx) from an outage (5xx, 429)
  for (const status of [400, 429, 503]) {
    await assert.rejects(withFetch(answer(status, { error: "x" }), () => submitToSlipstream("00", T)), (e) => e.status === status);
  }
});

test("the orchestrator hands each pool the txid it signed", async () => {
  const { orchestrateClaim } = await import("../app/src/claim-orchestrator.js");
  const seen = [];
  const std = { hex: "aa", txid: T, userAmount: 1, fee: 1 }, sh = { hex: "bb", txid: OTHER, userAmount: 1, shieldFee: 1, shieldAddress: "bc1q" };
  await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", utxos: [{ value: 710000000 }], online: true, puzzle: 71, backup: false }, {
    buildStandard: () => std, buildShield: () => sh, getShieldInfo: async () => ({}), chooseTier: () => ({ address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feerateSatPerVb: 2n }),
    submitShield: async (hex, txid) => { seen.push(["shield", hex, txid]); return { txid }; },
    submitSlipstream: async (hex, txid) => { seen.push(["slip", hex, txid]); return { txid }; },
  });
  assert.deepEqual(seen.sort(), [["shield", "bb", OTHER], ["slip", "aa", T]]);
  assert.ok(typeof pickShieldTier === "function");
});

test("Shield's fee is bounded: an absurd rate, a strange address or a fee over 2% of the prize skips the Shield variant", async () => {
  const { orchestrateClaim, checkShieldTier } = await import("../app/src/claim-orchestrator.js");
  const A = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  checkShieldTier({ feerateSatPerVb: 30n, address: A });
  for (const [t, re] of [[{ feerateSatPerVb: 1e9, address: A }, /out of bounds/], [{ feerateSatPerVb: NaN, address: A }, /out of bounds/],
    [{ feerateSatPerVb: 30n, address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" }, /not a bc1q/], [{ feerateSatPerVb: 30n, address: "bc1p" + "q".repeat(58) }, /not a bc1q/]]) assert.throws(() => checkShieldTier(t), re);
  const run = async (tier, shieldFee) => {
    const sent = [];
    const r = await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: A, utxos: [{ value: 710000000 }], online: true, puzzle: 71, backup: false }, {
      buildStandard: () => ({ hex: "aa", txid: T, userAmount: 1, fee: 1 }), buildShield: () => ({ hex: "bb", txid: OTHER, userAmount: 1, shieldFee, shieldAddress: A }),
      getShieldInfo: async () => ({}), chooseTier: () => tier,
      submitShield: async (h, t) => { sent.push("shield"); return { txid: t }; }, submitSlipstream: async (h, t) => { sent.push("slip"); return { txid: t }; } });
    return { r, sent };
  };
  let x = await run({ feerateSatPerVb: 30n, address: A }, 6000n);
  assert.deepEqual(x.sent.sort(), ["shield", "slip"]);
  x = await run({ feerateSatPerVb: 30n, address: A }, 14_200_001n);   // over 2% of 7.1 BTC
  assert.deepEqual(x.sent, ["slip"]); assert.match(x.r.tier1.shield.error, /more than 2% of the prize/); assert.equal(x.r.tier1.ok, true, "the standard variant still claims");
  x = await run({ feerateSatPerVb: 99999n, address: A }, 6000n);
  assert.deepEqual(x.sent, ["slip"]); assert.match(x.r.tier1.shield.error, /out of bounds/);
});

test("the Shield variant is handed to onShieldBuilt before it is submitted; a throwing or hanging onShieldBuilt never stops the submission", async () => {
  const { orchestrateClaim } = await import("../app/src/claim-orchestrator.js");
  const A = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  const std = { hex: "aa", txid: T, userAmount: 1, fee: 1 }, sh = { hex: "bb", txid: OTHER, userAmount: 1, shieldFee: 1, shieldAddress: A };
  const run = async (onShieldBuilt) => {
    const order = [];
    const deps = { buildStandard: () => std, buildShield: () => sh, getShieldInfo: async () => ({}), chooseTier: () => ({ address: A, feerateSatPerVb: 2n }),
      submitShield: async (hex, txid) => { order.push("submit"); return { txid }; }, submitSlipstream: async (h, t) => ({ txid: t }), shieldStoreDeadlineMs: 30,
      onShieldBuilt: async (b) => { order.push("built:" + b.hex); return onShieldBuilt(b); } };
    const r = await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: A, utxos: [{ value: 710000000 }], online: true, puzzle: 71, backup: false }, deps);
    return { r, order };
  };
  let x = await run(async () => {});
  assert.deepEqual(x.order, ["built:bb", "submit"]); assert.equal(x.r.tier1.shield.ok, true);
  x = await run(async () => { throw new Error("disk full"); });
  assert.deepEqual(x.order, ["built:bb", "submit"]); assert.equal(x.r.tier1.shield.ok, true);
  x = await run(() => new Promise(() => {}));   // never answers: the deadline lets the submission go
  assert.deepEqual(x.order, ["built:bb", "submit"]); assert.equal(x.r.tier1.shield.ok, true);
  // a skipped Shield variant (fee over the cap) is never handed over
  const none = []; 
  await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: A, utxos: [{ value: 710000000 }], online: true, puzzle: 71, backup: false }, {
    buildStandard: () => std, buildShield: () => ({ ...sh, shieldFee: 99999999n }), getShieldInfo: async () => ({}), chooseTier: () => ({ address: A, feerateSatPerVb: 2n }),
    submitShield: async () => assert.fail("skipped"), submitSlipstream: async (h, t) => ({ txid: t }), onShieldBuilt: async () => none.push(1) });
  assert.deepEqual(none, []);
});

test("the higher-fee versions are signed before onBuilt, kept with the standard variant and never submitted at hit time", async () => {
  const { orchestrateClaim } = await import("../app/src/claim-orchestrator.js");
  const A = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
  const std = { hex: "aa", txid: T, userAmount: 1, fee: 1 }, lad = [{ hex: "cc", txid: "ef".repeat(32), fee: 2, userAmount: 1, feeRateSatPerVb: 200 }];
  const run = async (buildLadder) => {
    const order = [], sent = [];
    let built, seq, inPayload;
    const r = await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: A, utxos: [{ value: 710000000 }], online: true, puzzle: 71, backup: false, ladderRates: [200] }, {
      buildStandard: (o) => { seq = o.sequence; return std; }, buildLadder: (o) => { order.push("ladder"); return buildLadder(o); },
      onBuilt: async (s) => { order.push("built"); built = s; },
      buildPayload: (o) => { inPayload = o.ladder; return {}; },
      buildShield: () => ({ hex: "bb", txid: OTHER, userAmount: 1, shieldFee: 1, shieldAddress: A }), getShieldInfo: async () => ({}), chooseTier: () => ({ address: A, feerateSatPerVb: 2n }),
      submitShield: async (h, t) => { sent.push(h); return { txid: t }; }, submitSlipstream: async (h, t) => { sent.push(h); return { txid: t }; },
    });
    return { r, order, sent: sent.sort(), built, seq, inPayload };
  };
  let x = await run(() => lad);
  assert.equal(x.seq, 0xfffffffd);
  assert.deepEqual(x.order, ["ladder", "built"]); assert.deepEqual(x.built.ladder, lad);
  assert.deepEqual(x.sent, ["aa", "bb"]); assert.deepEqual(x.r.variants.ladder, lad); assert.deepEqual(x.inPayload, lad);
  x = await run(() => { throw new Error("no"); });
  assert.deepEqual(x.built, std); assert.deepEqual(x.sent, ["aa", "bb"]); assert.deepEqual(x.r.variants.ladder, []); assert.equal(x.r.tier1.ok, true);
});
