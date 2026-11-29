// app/src/lifetime.js: keys checked across all sessions, stored in localStorage.
import test from "node:test";
import assert from "node:assert";
import { createLifetimeCounter, LIFETIME_KEY } from "../app/src/lifetime.js";

const memStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};

test("adds each session's keys to the stored total, across restarts of the app", () => {
  let t = 0; const now = () => t;
  const st = memStorage();
  const a = createLifetimeCounter({ storage: st, now, saveEveryMs: 5000 });
  a.startSession();
  assert.equal(a.observe(1000n), 1000n);
  assert.equal(a.observe(2500n), 2500n);
  assert.equal(st.m.get(LIFETIME_KEY), undefined, "saves are throttled");
  t = 6000; a.observe(4000n);
  assert.equal(st.m.get(LIFETIME_KEY), "4000", "saved after the interval");
  a.observe(4500n); a.flush();
  assert.equal(st.m.get(LIFETIME_KEY), "4500", "flush saves at once");

  a.startSession();                       // Stop, then Start again: the session count restarts at 0
  assert.equal(a.observe(300n), 4800n);
  a.flush();

  const b = createLifetimeCounter({ storage: st, now });   // the app was restarted
  assert.equal(b.value(), 4800n);
  b.startSession(); b.observe(200n);
  assert.equal(b.value(), 5000n);
});

test("a worker restart mid-search (count drops back) is not lost and not double counted", () => {
  const c = createLifetimeCounter({ storage: memStorage() });
  c.startSession();
  c.observe(10_000n);
  c.observe(400n);                         // the worker restarted and counts again from 0
  assert.equal(c.value(), 10_400n);
  c.observe(900n);
  assert.equal(c.value(), 10_900n);
  c.observe(900n);                         // the same report twice adds nothing
  assert.equal(c.value(), 10_900n);
});

test("bad or missing storage never breaks counting", () => {
  for (const bad of ["abc", "-5", "1e9", "", "9".repeat(61)]) {
    const c = createLifetimeCounter({ storage: memStorage({ [LIFETIME_KEY]: bad }) });
    assert.equal(c.value(), 0n, JSON.stringify(bad));
  }
  const throwing = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("full"); } };
  const c = createLifetimeCounter({ storage: throwing, saveEveryMs: 0 });
  c.startSession();
  assert.equal(c.observe(77n), 77n);
  assert.doesNotThrow(() => c.flush());
  const none = createLifetimeCounter({ storage: null });
  none.startSession(); none.observe(5n); none.flush();
  assert.equal(none.value(), 5n);
  // values far beyond 2^53 stay exact
  const big = createLifetimeCounter({ storage: memStorage({ [LIFETIME_KEY]: "123456789012345678901234567890" }) });
  big.startSession(); big.observe(10n);
  assert.equal(big.value(), 123456789012345678901234567900n);
});
