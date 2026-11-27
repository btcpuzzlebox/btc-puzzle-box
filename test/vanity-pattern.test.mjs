import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { prefixRange, suffixParams, buildPlan, estimate, fmtDuration, addressMatches, hex40, MAX_SUFFIX_CHARS } from "../app/src/vanity-pattern.js";

const V = JSON.parse(fs.readFileSync(new URL("./fixtures/vanity-vectors.json", import.meta.url), "utf8"));
const H = (h) => BigInt("0x" + h);

test("prefix windows equal the independent Python reference", () => {
  for (const { p, r } of V.prefix) {
    const got = prefixRange(p);
    if (r === null) assert.equal(got, null, p);
    else { assert.ok(got, p); assert.equal(hex40(got.lo), r[0], p + " lo"); assert.equal(hex40(got.hi), r[1], p + " hi"); }
  }
});
test("suffix parameters equal the Python reference", () => {
  for (const { s, mod, res } of V.suffix) { const g = suffixParams(s); assert.equal(g.mod.toString(), mod); assert.equal(g.res.toString(), res); }
});
test("the window of an address's own prefix contains its hash160 (34-char class)", () => {
  let checked = 0;
  for (const { h, a, p } of V.addr) {
    if (a.length !== 34) continue;
    const r = prefixRange(p); assert.ok(r, p);
    const hv = H(h); assert.ok(hv >= r.lo && hv <= r.hi, `${a} ${p}`); checked++;
  }
  assert.ok(checked > 40);
});
test("window size: the first character after the 1 only runs 1..Q (about 23.6 values), the rest are uniform", () => {
  const r = prefixRange("1Bit"); const frac = Number(r.hi - r.lo + 1n) / 2 ** 160;
  const want = 1 / (23.6 * 58 ** 2);
  assert.ok(Math.abs(frac / want - 1) < 0.05, `${frac} vs ${want}`);
});
test("impossible prefixes are refused with a reason", () => {
  for (const p of ["1R", "1Z", "1zzzz"]) assert.match(buildPlan({ prefix: p }).error, /No Bitcoin address starts with/);
  assert.match(buildPlan({ prefix: "1" + "2".repeat(40) }).error, /At most|No Bitcoin/);
});
test("input validation", () => {
  assert.match(buildPlan({}).error, /Enter a prefix/);
  assert.match(buildPlan({ prefix: "1" }).error, /Enter a prefix/);
  assert.match(buildPlan({ prefix: "1l0" }).error, /cannot appear/);
  assert.match(buildPlan({ suffix: "O" }).error, /cannot appear/);
  assert.match(buildPlan({ suffix: "a".repeat(MAX_SUFFIX_CHARS + 1) }).error, /limited/);
  assert.match(buildPlan({ suffix: "ab", want: 0 }).error, /1 to/);
  assert.match(buildPlan({ suffix: "ab", want: 1.5 }).error, /1 to/);
  assert.match(buildPlan({ prefix: "1Kkkkkkkk", suffix: "abcde" }).error, /At most/);
});
test("prefix is accepted with or without its leading 1", () => {
  const a = buildPlan({ prefix: "Bit" }), b = buildPlan({ prefix: "1Bit" });
  assert.equal(a.prefix, "1Bit"); assert.deepEqual({ ...a }, { ...b });
});
test("plan modes and parameters", () => {
  const p = buildPlan({ prefix: "1Bit", suffix: "xy", want: 3 });
  assert.equal(p.mode, 1); assert.equal(p.plo.length, 40); assert.equal(p.sufMod, String(58 ** 2)); assert.equal(p.want, 3);
  const s = buildPlan({ suffix: "Kr4ck" }); assert.equal(s.mode, 2); assert.equal(s.plo, "-");
  const q = buildPlan({ prefix: "1Bit" }); assert.equal(q.sufMod, "0");
});
test("probability: prefix x suffix", () => {
  const a = buildPlan({ prefix: "1Bit" }).expectedKeys, b = buildPlan({ prefix: "1Bit", suffix: "xy" }).expectedKeys;
  assert.ok(Math.abs(b / a - 58 ** 2) < 1e-6 * 58 ** 2);
  const s = buildPlan({ suffix: "Kr4ck" }); assert.ok(Math.abs(s.expectedKeys / 58 ** 5 - 1) < 1e-9);
});
test("estimate: median is ln2 x expected, p90 is ln10 x expected, default rate used when unknown", () => {
  const p = buildPlan({ suffix: "abcd" }); const e = estimate(p, 4e8);
  assert.ok(Math.abs(e.median / e.expected - Math.LN2) < 1e-12); assert.ok(Math.abs(e.p90 / e.expected - Math.LN10) < 1e-12);
  assert.equal(estimate(p, 0).rate, 4e8); assert.equal(estimate(p, NaN).rate, 4e8);
  assert.ok(Math.abs(estimate(p, 2e8).expected / e.expected - 2) < 1e-12);
});
test("duration text", () => {
  assert.equal(fmtDuration(0.2), "under a second"); assert.equal(fmtDuration(90), "1.5 minutes"); assert.equal(fmtDuration(3600), "1 hour");
  assert.equal(fmtDuration(86400 * 3), "3 days"); assert.match(fmtDuration(1e12), /more than 1000 years/); assert.equal(fmtDuration(Infinity), "never");
});
test("addressMatches is exact and case-sensitive", () => {
  assert.ok(addressMatches("1BitXYZxy", "1Bit", "xy")); assert.ok(addressMatches("1BitXYZxy", "Bit", ""));
  assert.ok(!addressMatches("1bitXYZxy", "1Bit", "")); assert.ok(!addressMatches("1BitXYZxY", "1Bit", "xy")); assert.ok(!addressMatches(null, "1", ""));
});
