import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { prefixRange, prefixWindows, caseVariants, suffixParams, buildPlan, estimate, fmtDuration, hex40, MAX_SUFFIX_CHARS } from "../app/src/vanity-pattern.js";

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
  assert.equal(p.mode, 1); assert.equal(p.windows.length, 1); assert.equal(p.windows[0].lo.length, 40); assert.equal(p.sufMod, String(58 ** 2)); assert.equal(p.want, 3);
  assert.deepEqual(p.residues.length, 1);
  const s = buildPlan({ suffix: "Kr4ck" }); assert.equal(s.mode, 2); assert.equal(s.windows.length, 0);
  const q = buildPlan({ prefix: "1Bit" }); assert.equal(q.sufMod, "0"); assert.equal(q.residues.length, 0);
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

test("case-insensitive windows and remainders equal the Python reference", () => {
  for (const { p, w } of V.ci_prefix) {
    const got = (prefixWindows(p, true) || []).map((x) => [hex40(x.lo), hex40(x.hi)]);
    assert.deepEqual(got, w, p);
  }
  for (const { s: x, mod, res } of V.ci_suffix) {
    const plan = buildPlan({ suffix: x, ignoreCase: true });
    if (plan.error) { assert.equal(res.length, 0, x); continue; }
    assert.equal(plan.sufMod, mod); assert.deepEqual(plan.residues, res, x);
  }
});
test("case variants: letters whose other case is not base58 have one spelling", () => {
  assert.deepEqual(caseVariants("ab").sort(), ["AB", "Ab", "aB", "ab"]);
  assert.deepEqual(caseVariants("i"), ["i"]);            // I is not base58
  assert.deepEqual(caseVariants("o"), ["o"]);
  assert.deepEqual(caseVariants("L"), ["L"]);            // l is not base58
  assert.deepEqual(caseVariants("1"), ["1"]);
  assert.equal(caseVariants("0"), null);
  assert.equal(caseVariants("a".repeat(13)), undefined);  // more spellings than are enumerated
});
test("ignoring case makes a search easier by the number of spellings (not by more than that)", () => {
  // 1st character after the 1 only runs 1..Q, so "a" cannot start an address but "A" can: only the 2nd letter doubles here.
  const exact = buildPlan({ prefix: "1Ab" }), ci = buildPlan({ prefix: "1Ab", ignoreCase: true });
  assert.ok(Math.abs(ci.probability / exact.probability - 2) < 0.02);
  assert.match(buildPlan({ prefix: "1ab" }).error, /No Bitcoin address/); assert.equal(buildPlan({ prefix: "1ab", ignoreCase: true }).error, undefined);
  const sx = buildPlan({ suffix: "abc" }), sc = buildPlan({ suffix: "abc", ignoreCase: true });
  assert.ok(Math.abs(sc.probability / sx.probability - 8) < 1e-9);
  assert.equal(buildPlan({ prefix: "1Cl", ignoreCase: true }).error, undefined);   // "l" is accepted as "L"; exact-case it is refused (next line)
  assert.match(buildPlan({ prefix: "1Cl" }).error, /cannot appear/);
});
test("ignore case is refused when it would need more spellings than the worker takes", () => {
  assert.match(buildPlan({ prefix: "1abcdefghijk", ignoreCase: true }).error, /Too many/);
  assert.match(buildPlan({ suffix: "abcdefg", ignoreCase: true }).error, /Too many/);   // 128 remainders > 64
  assert.equal(buildPlan({ suffix: "abcdef", ignoreCase: true }).error, undefined);     // 64
});

// ---------------------------------------------------------------- bech32 (bc1q)
import { bechPrefixWindow, bechSuffixRows, bechAddressOfHash, BECH32, MAX_BECH_CHARS } from "../app/src/vanity-pattern.js";
import { encodeP2WPKH } from "../app/src/reference/bech32.js";
const parity = (x) => { let p = 0; while (x) { p ^= Number(x & 1n); x >>= 1n; } return p; };
const rowsMatch = (h, rows) => rows.every((r) => parity(h & BigInt("0x" + r.row)) === r.bit);
const hexBytes = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));

test("bech32: pattern module and reference encoder both reproduce the Python addresses (and BIP173's)", () => {
  assert.equal(bechAddressOfHash(0x751e76e8199196d454941c45d1b3a323f1433bd6n), "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
  for (const { h, a } of V.bech32.addr) { assert.equal(bechAddressOfHash(H(h)), a); assert.equal(encodeP2WPKH(hexBytes(h)), a); }
});
test("bech32: prefix windows and suffix rows equal the Python reference", () => {
  for (const { p, w } of V.bech32.prefix) { const g = bechPrefixWindow(p); assert.deepEqual([hex40(g.lo), hex40(g.hi)], w, p); }
  for (const { s, rows } of V.bech32.suffix) assert.deepEqual(bechSuffixRows(s).map((r) => [hex40(r.row), r.bit]), rows, s);
});
test("bech32: rows of an address's own suffix accept it, other addresses mostly not; windows contain their own hash", () => {
  for (const { h, a } of V.bech32.addr) {
    const hv = H(h);
    for (const k of [1, 3, 6, 7, 12]) {
      const plan = buildPlan({ type: "p2wpkh", suffix: a.slice(-k) });
      assert.ok(rowsMatch(hv, plan.rows), `${a} suffix ${k}`);
    }
    const p = buildPlan({ type: "p2wpkh", prefix: a.slice(4, 9) }), w = p.windows[0];
    assert.ok(hv >= H(w.lo) && hv <= H(w.hi), a);
  }
  const plan = buildPlan({ type: "p2wpkh", suffix: "kr4ck" }); let hits = 0;
  for (const { h, a } of V.bech32.addr) { const m = rowsMatch(H(h), plan.rows); assert.equal(m, a.endsWith("kr4ck")); hits += m; }
  assert.equal(hits, 0);
});
test("bech32 plans: modes, normalisation, exact odds, limits and refusals", () => {
  const a = buildPlan({ type: "p2wpkh", prefix: "BC1QXY", suffix: "K2", want: 3 });
  assert.equal(a.mode, 1); assert.equal(a.prefix, "bc1qxy"); assert.equal(a.suffix, "k2"); assert.equal(a.ignoreCase, false);
  assert.equal(a.rows.length, 10); assert.equal(a.windows.length, 1); assert.equal(a.probability, 32 ** -4); assert.equal(a.want, 3);
  const b = buildPlan({ type: "p2wpkh", suffix: "q" }); assert.equal(b.mode, 3); assert.equal(b.windows.length, 0); assert.equal(b.rows.length, 5);
  assert.equal(buildPlan({ type: "p2wpkh", prefix: "x", ignoreCase: true }).ignoreCase, false);
  for (const bad of ["b", "1", "i", "o", "A_"]) assert.match(buildPlan({ type: "p2wpkh", prefix: "x" + bad }).error, /cannot appear in a bc1q address/, bad);
  assert.ok(!buildPlan({ type: "p2wpkh", prefix: "q".repeat(6), suffix: "q".repeat(MAX_BECH_CHARS - 6) }).error);
  assert.match(buildPlan({ type: "p2wpkh", prefix: "q".repeat(6), suffix: "q".repeat(MAX_BECH_CHARS - 5) }).error, /At most 12/);
  assert.match(buildPlan({ type: "p2wpkh" }).error, /Enter a prefix/);
  assert.match(buildPlan({ type: "p2wpkh", prefix: "x", want: 0 }).error, /1 to 1000/);
  assert.match(buildPlan({ type: "segwit", prefix: "x" }).error, /Unknown address type/);
  assert.equal(buildPlan({ prefix: "Bit" }).type, "p2pkh");
  assert.equal(BECH32.length, 32);
});

// ---- made only of, repeated, regexp: state machines for the worker's vanitydfa command
test("pattern kinds: a plan carries the machine, the exact odds and the pattern the main process checks", () => {
  const p = buildPlan({ kind: "only", cls: "digits", except: 9, want: 2 });
  assert.equal(p.error, undefined); assert.equal(p.kind, "only"); assert.equal(p.mode, "dfa"); assert.equal(p.want, 2);
  assert.deepEqual(p.pattern, { kind: "only", type: "p2pkh", cls: "digits", except: 9 });
  assert.equal(p.dfa.atype, 0); assert.equal(p.dfa.cut, 8); assert.equal(p.dfa.rep, 0); assert.equal(p.dfa.nstate, 11); assert.equal(p.dfa.cls.length, 116);
  assert.ok(Math.abs(p.expectedKeys / 1.444e12 - 1) < 1e-3, String(p.expectedKeys)); assert.ok(p.speed > 0.8 && p.speed <= 1, String(p.speed));
  const b = buildPlan({ kind: "only", type: "p2wpkh", cls: "letters" });
  assert.equal(b.dfa.atype, 1); assert.equal(b.dfa.cut, 6); assert.equal(b.dfa.cls.length, 64); assert.ok(Math.abs(b.expectedKeys / 2.819e5 - 1) < 1e-3);
  const r = buildPlan({ kind: "repeat", run: 8 });
  assert.equal(r.dfa.rep, 1); assert.equal(r.dfa.cls, "-"); assert.equal(r.dfa.cut, 0); assert.deepEqual(r.pattern, { kind: "repeat", type: "p2pkh", run: 8, char: "" });
  assert.deepEqual(buildPlan({ kind: "repeat", run: 4, char: "Q", type: "p2wpkh" }).pattern, { kind: "repeat", type: "p2wpkh", run: 4, char: "q" }, "bc1q has one case");
  const x = buildPlan({ kind: "regexp", source: " ^1Kr ", ignoreCase: true });
  assert.deepEqual(x.pattern, { kind: "regexp", type: "p2pkh", source: "^1Kr", ignoreCase: true });
  assert.deepEqual(buildPlan({ kind: "regexp", source: "x$", ignoreCase: true, type: "p2wpkh" }).pattern.ignoreCase, false, "bc1q: the case flag is moot");
  assert.equal(buildPlan({ kind: "repeat" }).pattern.run, 8, "8 in a row by default");
});
test("pattern kinds: input checks", () => {
  const err = (w) => buildPlan(w).error;
  assert.match(err({ kind: "only", cls: "capitals", type: "p2wpkh" }), /no capital letters/);
  assert.match(err({ kind: "only", cls: "symbols" }), /Pick what the address is made of/);
  assert.match(err({ kind: "only", cls: "toString" }), /Pick what the address is made of/);
  for (const except of [-1, 41, 1.5, "3"]) assert.match(err({ kind: "only", cls: "digits", except }), /0 to 40/);
  for (const run of [1, 21, 2.5, "8"]) assert.match(err({ kind: "repeat", run }), /2 to 20/);
  assert.match(err({ kind: "repeat", run: 5, char: "ab" }), /one character/);
  assert.match(err({ kind: "repeat", run: 5, char: "0" }), /cannot appear in a Bitcoin address/);
  assert.match(err({ kind: "repeat", run: 5, char: "b", type: "p2wpkh" }), /cannot appear in a bc1q address/);
  assert.match(err({ kind: "regexp", source: "(a+)+$" }), /too slow to check/);
  assert.match(err({ kind: "regexp", source: "" }), /Enter a regular expression/);
  assert.match(err({ kind: "regexp", source: "^bc1q" }), /No 1\.\.\. address can match/);
  assert.match(err({ kind: "regexp", source: "^1", type: "p2wpkh" }), /No bc1q address can match/);
  assert.match(err({ kind: "letters" }), /Unknown kind/);
  assert.match(err({ kind: "only", cls: "digits", type: "p2sh" }), /Unknown address type/);
  for (const want of [0, 1.5, 1e9]) assert.match(err({ kind: "only", cls: "digits", want }), /1 to/);
});
test("starts / ends with: the plan also carries its pattern", () => {
  assert.deepEqual(buildPlan({ prefix: "Bit", suffix: "xy", ignoreCase: true }).pattern, { kind: "ends", type: "p2pkh", prefix: "1Bit", suffix: "xy", ignoreCase: true });
  assert.deepEqual(buildPlan({ prefix: "w50", type: "p2wpkh" }).pattern, { kind: "ends", type: "p2wpkh", prefix: "bc1qw50", suffix: "", ignoreCase: false });
  assert.equal(buildPlan({ kind: "ends", prefix: "1Bit" }).mode, 1);
});
test("every plan says how fast it runs against a prefix search, so one measured speed estimates them all", () => {
  assert.equal(buildPlan({ prefix: "1Bit", suffix: "xy" }).speed, 1);
  assert.ok(Math.abs(buildPlan({ suffix: "xy" }).speed - 1 / 2.06) < 1e-9, "a suffix alone: a double SHA-256 per key");
  assert.equal(buildPlan({ prefix: "w50", type: "p2wpkh" }).speed, 1);
  assert.ok(buildPlan({ suffix: "k2", type: "p2wpkh" }).speed > 0.9);
  for (const w of [{ kind: "only", cls: "digits", except: 3 }, { kind: "repeat", run: 6 }, { kind: "regexp", source: "Satoshi" }, { kind: "regexp", source: "^1Bit", type: "p2pkh" }]) {
    const p = buildPlan(w); assert.ok(p.speed > 0.3 && p.speed <= 1, `${JSON.stringify(w)}: ${p.speed}`);
  }
});
