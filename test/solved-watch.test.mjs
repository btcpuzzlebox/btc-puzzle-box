// app/src/solved-watch.js: says when someone else solves the puzzle being searched (a new spend from its address).
import test from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { createSolvedWatch } from "../app/src/solved-watch.js";

const require = createRequire(import.meta.url);
const A140 = "1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo";
const chain = (o = {}) => ({ funded: 1400002880, spentSum: 0, spent: 1, mempool: 0, ...o });
const explorer = (state, calls = []) => async (url) => {
  calls.push(url);
  if (state.down && url.startsWith(state.down)) return { ok: false, status: 503 };
  const c = state.now;
  return { ok: true, status: 200, json: async () => ({ chain_stats: { funded_txo_sum: c.funded, spent_txo_sum: c.spentSum, spent_txo_count: c.spent }, mempool_stats: { spent_txo_count: c.mempool, spent_txo_sum: 0 } }) };
};

test("earlier spends are the baseline (e.g. #140's key-revealing spend); nothing new, nothing said", async () => {
  const st = { now: chain({ spent: 1 }) }, ev = [];
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st), onEvent: (e) => ev.push(e) });
  assert.equal(await w.pollOnce(), null); assert.equal(w.baseline(), 1);
  assert.equal(await w.pollOnce(), null); assert.equal(ev.length, 0);
});

test("a spend in the mempool: someone is claiming it now; then confirmed: solved (once each)", async () => {
  const st = { now: chain() }, ev = [];
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st), onEvent: (e) => ev.push(e) });
  await w.pollOnce();
  st.now = chain({ mempool: 1 });
  assert.equal((await w.pollOnce()).kind, "spending");
  assert.equal(await w.pollOnce(), null, "reported once");
  st.now = chain({ spent: 2, spentSum: 1400002880, mempool: 0 });
  const s = await w.pollOnce();
  assert.equal(s.kind, "solved"); assert.equal(s.empty, true); assert.equal(s.balance, 0n);
  assert.deepEqual(ev.map((e) => e.kind), ["spending", "solved"]);
});

test("a confirmed spend that leaves a balance is still solved (not empty)", async () => {
  const st = { now: chain() };
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st) });
  await w.pollOnce();
  st.now = chain({ spent: 2, spentSum: 1000 });
  const s = await w.pollOnce();
  assert.equal(s.kind, "solved"); assert.equal(s.empty, false); assert.equal(s.balance, 1400001880n);
});

test("our own claim spends the address: the watch stays quiet", async () => {
  const st = { now: chain() }; let ours = false;
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st), isOurs: () => ours });
  await w.pollOnce();
  ours = true; st.now = chain({ mempool: 1, spent: 2 });
  assert.equal(await w.pollOnce(), null);
});

test("explorers are alternated, a failing one falls through, no answer is not an alert", async () => {
  const st = { now: chain(), down: "https://mempool.space" }, calls = [];
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st, calls) });
  await w.pollOnce(); await w.pollOnce();
  assert.ok(calls.some((u) => u.startsWith("https://blockstream.info/api/address/" + A140)));
  assert.ok(calls.every((u) => /\/address\/[13][0-9A-Za-z]+$/.test(u)), "only the address is asked about");
  const dead = createSolvedWatch({ address: A140, fetchFn: async () => { throw new Error("offline"); } });
  assert.match((await dead.pollOnce()).error, /offline/);
  assert.throws(() => createSolvedWatch({ address: "not an address" }), /puzzle address/);
});

test("the scheduler polls at the interval and stops after 'solved'", async () => {
  const st = { now: chain() }, q = [];
  const w = createSolvedWatch({ address: A140, fetchFn: explorer(st), intervalMs: 1000, setTimer: (f, ms) => { q.push([f, ms]); return q.length; }, clearTimer: () => {} });
  w.start();
  await q.shift()[0]();                         // first poll: baseline
  assert.equal(q[0][1], 1000);
  st.now = chain({ spent: 2 });
  await q.shift()[0]();                         // solved
  assert.equal(q.length, 0, "no more polling once solved");
});

test("the desktop app turns both alerts into notifications that bring the window up", () => {
  const { parseClaimLine, claimNotification } = require("../electron/status.js");
  for (const kind of ["puzzle-solved", "puzzle-spending"]) {
    const n = claimNotification(parseClaimLine(`[PuzzleBox] CLAIM critical ${kind} Puzzle #140 was solved by someone else.`));
    assert.ok(n && n.raise && n.urgency === "critical", kind);
    assert.match(n.title, /solved by someone else|claiming this puzzle/);
  }
});
