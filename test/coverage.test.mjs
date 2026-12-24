// app/src/coverage.js: per-puzzle search record (keys checked, where chunks landed).
import test from "node:test";
import assert from "node:assert";
import { createCoverage, coverageKey, describeChance, COVERAGE_BUCKETS, wordCount } from "../app/src/coverage.js";

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const R71 = { puzzle: 71, address: "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU", rangeStart: 1n << 70n, rangeEnd: (1n << 71n) - 1n };

test("keys and chunks are recorded per puzzle and survive a restart of the app", () => {
  let t = 0; const st = mem();
  const c = createCoverage({ storage: st, ...R71, now: () => t });
  c.startSession();
  c.observe({ sessionTotal: 1000n, chunkStart: R71.rangeStart });
  c.observe({ sessionTotal: 2000n, chunkStart: R71.rangeStart });           // same chunk, reported again a second later
  c.observe({ sessionTotal: 3000n, chunkStart: "7fffffffffffffffff" });     // hex string, last key of the range
  t = 6000; c.observe({ sessionTotal: 3500n });
  const s = c.stats();
  assert.equal(s.keys, 3500n); assert.equal(s.chunks, 2);
  assert.equal(s.buckets[0], 1); assert.equal(s.buckets[COVERAGE_BUCKETS - 1], 1);
  assert.ok(st.m.has(coverageKey(71)), "saved");
  const again = createCoverage({ storage: st, ...R71 });
  assert.equal(again.stats().keys, 3500n); assert.equal(again.stats().chunks, 2);
  // another puzzle has its own record
  assert.equal(createCoverage({ storage: st, puzzle: 72, address: "1JTK7s9YVYywfm5XUH7RNhHJH1LshCaRFR", rangeStart: 1n << 71n, rangeEnd: (1n << 72n) - 1n }).stats().keys, 0n);
});

test("worker restarts and Stop/Start neither lose nor double count keys", () => {
  const c = createCoverage({ storage: mem(), ...R71 });
  c.startSession(); c.observe({ sessionTotal: 10_000n }); c.observe({ sessionTotal: 400n });   // restart
  c.startSession(); c.observe({ sessionTotal: 100n });
  assert.equal(c.stats().keys, 10_500n);
});

test("chunks land in the bucket of their start; starts outside the range are clamped", () => {
  const c = createCoverage({ storage: mem(), ...R71, buckets: 4 });
  const size = R71.rangeEnd - R71.rangeStart + 1n;
  c.observe({ chunkStart: R71.rangeStart + size / 4n });            // start of the 2nd quarter
  c.observe({ chunkStart: R71.rangeStart + (size * 3n) / 4n - 1n }); // last key of the 3rd quarter
  c.observe({ chunkStart: R71.rangeStart - 100n });                  // WebGPU may start a dispatch just below the range
  assert.deepEqual(c.stats().buckets, [1, 1, 1, 0]);
});

test("the chance of having found it is keys / range size", () => {
  const c = createCoverage({ storage: mem(), ...R71 });
  c.observe({ sessionTotal: 1n << 50n });
  assert.equal(c.stats().fraction, 2 ** 50 / 2 ** 70);
  const d = describeChance(2 ** 50 / 2 ** 70);
  assert.match(d.oneIn, /^1 in 1\.0 million$/); assert.match(d.percent, /^0\.0000954%|9\.54e-5%$/);
  assert.deepEqual(describeChance(0), { percent: "0%", oneIn: "none yet" });
  assert.match(describeChance(1e-13).oneIn, /trillion/);
});

test("a damaged or foreign record is ignored, never trusted", () => {
  for (const bad of ["nonsense", JSON.stringify({ v: 1, address: "1Other", keys: "5", chunks: 1, buckets: new Array(COVERAGE_BUCKETS).fill(0) }),
    JSON.stringify({ v: 1, address: R71.address, keys: "-5", chunks: 1, buckets: new Array(COVERAGE_BUCKETS).fill(0) }),
    JSON.stringify({ v: 1, address: R71.address, keys: "5", chunks: 1, buckets: [1, 2] })]) {
    assert.equal(createCoverage({ storage: mem({ [coverageKey(71)]: bad }), ...R71 }).stats().keys, 0n);
  }
  const c = createCoverage({ storage: { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("full"); } }, ...R71, saveEveryMs: 0 });
  assert.doesNotThrow(() => { c.observe({ sessionTotal: 5n, chunkStart: R71.rangeStart }); c.flush(); });
  assert.throws(() => createCoverage({ ...R71, rangeEnd: R71.rangeStart - 1n }), /empty range/);
});

test("chance within a time at a speed: Poisson (sampling with replacement), tiny chances do not round to zero", async () => {
  const { chanceWithin, DAY_S, YEAR_S, describeChance } = await import("../app/src/coverage.js");
  const N71 = 2n ** 70n;
  // RTX 4050-ish: 1.2 billion keys/s on #71
  const day = chanceWithin(1.2e9, DAY_S, N71), year = chanceWithin(1.2e9, YEAR_S, N71);
  assert.ok(Math.abs(day - 1.2e9 * 86400 / 2 ** 70) / day < 1e-6, "tiny: about rate*t/N");
  assert.ok(year > 300 * day && year < 366 * day);
  assert.match(describeChance(day).oneIn, /^1 in 11\.4 million$/);
  assert.match(describeChance(1 / 54.3e6).oneIn, /^1 in 54\.3 million$/);
  assert.match(describeChance(1 / 123e6).oneIn, /^1 in 123 million$/);
  // the median: the time for a 50% chance is N*ln2/rate
  assert.ok(Math.abs(chanceWithin(1, Math.LN2 * 1000, 1000) - 0.5) < 1e-12);
  assert.ok(chanceWithin(1e12, YEAR_S, 1000n) === 1, "a small range is certain");
  for (const [r, t, n] of [[0, 1, 10n], [-1, 1, 10n], [1, 0, 10n], [NaN, 1, 10n], [1, 1, 0n]]) assert.equal(chanceWithin(r, t, n), 0);
});

test("the page shows the per-day and per-year chance from the live speed", async () => {
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../app/index.html", import.meta.url), "utf8"), js = fs.readFileSync(new URL("../app/src/main.js", import.meta.url), "utf8");
  for (const id of ["cov-day", "cov-year"]) { assert.ok(html.includes(`id="${id}"`), id); assert.ok(js.includes(`set("${id}"`), id); }
  assert.match(js, /if \(!still && rate > 0\) coverageRate = rate;/);   // a stale speed (Stop, a pause) is not live
});

test("a record saved with the old 400-slot map is kept: keys, chunks and where they landed", () => {
  const old = new Array(400).fill(0); old[0] = 3; old[399] = 2; old[200] = 1;
  const st = mem({ [coverageKey(71)]: JSON.stringify({ v: 1, address: R71.address, keys: "123456789", chunks: 6, buckets: old, since: 1 }) });
  const s = createCoverage({ storage: st, ...R71 }).stats();
  assert.equal(s.keys, 123456789n); assert.equal(s.chunks, 6);
  assert.equal(s.buckets.length, COVERAGE_BUCKETS);
  assert.equal(s.buckets.reduce((a, b) => a + b, 0), 6, "every chunk carried over");
  const f = COVERAGE_BUCKETS / 400;
  assert.equal(s.buckets[Math.floor(f / 2)], 3); assert.equal(s.buckets[399 * f + Math.floor(f / 2)], 2); assert.equal(s.buckets[200 * f + Math.floor(f / 2)], 1);
  // a slot count that does not divide the new one is not trusted
  const odd = mem({ [coverageKey(71)]: JSON.stringify({ v: 1, address: R71.address, keys: "5", chunks: 1, buckets: new Array(333).fill(0), since: 1 }) });
  assert.equal(createCoverage({ storage: odd, ...R71 }).stats().keys, 0n);
});

test("a small range: random chunks overlap, so the share covered is less than keys / size", async () => {
  const { coveredShare } = await import("../app/src/coverage.js");
  const size = 1n << 38n, s = coveredShare({ keys: 339440855040n, size, fraction: 339440855040 / Number(size), chunks: 16 });
  assert.ok(Math.abs(s.fraction - 0.7091) < 0.0005, String(s.fraction));
  assert.ok(Math.abs(Number(s.keys) / Number(size) - s.fraction) < 1e-9, "the bar is drawn from the same share");
  assert.equal(s.chunks, 16); assert.equal(s.size, size);
  assert.equal(coveredShare({ keys: 0n, size, fraction: 0 }).keys, 0n);
  assert.ok(coveredShare({ keys: 100n * size, size, fraction: 100 }).keys <= size, "never more than the whole range");
});

test("Checked, all sessions: trillions with three decimals, never rounded up", () => {
  assert.equal(wordCount(85966200000000, 1e12, 3), "85.966 trillion");
  assert.equal(wordCount(85966999999999, 1e12, 3), "85.966 trillion");
  assert.equal(wordCount(512345678901, 1e12, 3), "512.345 billion");
  assert.equal(wordCount(136389755553118), "136 trillion");   // the default form is unchanged
});
