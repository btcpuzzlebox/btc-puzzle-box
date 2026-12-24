// The pattern compiler (app/src/vanity-dfa.js): its machines against the plain checker and against RegExp itself, its
// odds against the independent Python reference (native/tests/vanity_odds_ref.py) and real addresses, and the share of
// keys the worker's early test lets through against a simulation of that test.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { B58, BECH32, FIXED_START, MAX_STATES, classMachine, repeatMachine, compileRegexp, runMachine, reachSets, machineOdds, survival, pickCut, COST, encodeMachine } from "../app/src/vanity-dfa.js";
import { matchesPattern } from "../app/src/vanity-check.js";
import { buildPlan } from "../app/src/vanity-pattern.js";
import { base58Encode } from "../app/src/reference/base58.js";
import { encodeP2WPKH } from "../app/src/reference/bech32.js";

const V = JSON.parse(fs.readFileSync(new URL("./fixtures/vanity-vectors.json", import.meta.url), "utf8"));
const TYPES = ["p2pkh", "p2wpkh"], ALPHA = { p2pkh: B58, p2wpkh: BECH32 };
const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), seed | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (r, s) => s[Math.floor(r() * s.length)];
const sha = (b) => crypto.createHash("sha256").update(b).digest();
const randomHash = (r, zeros = 0) => { const h = Buffer.alloc(20); for (let i = zeros; i < 20; i++) h[i] = Math.floor(r() * 256); if (zeros < 20 && !h[zeros]) h[zeros] = 1; return h; };
const addressOf = (type, h) => {
  if (type === "p2wpkh") return encodeP2WPKH(h);
  const p = Buffer.concat([Buffer.from([0]), h]);
  return base58Encode(Buffer.concat([p, sha(sha(p)).subarray(0, 4)]));
};
// real addresses (some with extra leading 1s) and made-up strings over a few characters, so that patterns match often
const inputs = (type, r, n, chars) => {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(addressOf(type, randomHash(r, i % 40 === 0 ? 1 + (i % 3) : 0)));
    const len = type === "p2wpkh" ? 38 : 20 + Math.floor(r() * 14);
    out.push(FIXED_START[type] + Array.from({ length: len }, () => pick(r, chars)).join(""));
  }
  return out;
};
const close = (a, b, tol, what) => assert.ok(Math.abs(a / b - 1) < tol, `${what}: ${a} vs ${b}`);

test("class and repeat odds equal the independent Python reference (every count of leading 1s, every length)", () => {
  assert.equal(V.odds.length, 20);
  for (const v of V.odds) {
    const m = v.kind === "only" ? classMachine(v.type, v.cls, v.except) : repeatMachine(v.type, v.run, v.char);
    close(machineOdds(m), v.p, 1e-9, JSON.stringify(v));
  }
});

test("class and repeat machines agree with the plain checker", () => {
  const r = rng(7);
  for (const type of TYPES) {
    const A = ALPHA[type], only = (re) => [...A].filter((c) => re.test(c)).join(""), digits = only(/\d/), small = only(/[a-z]/), capitals = only(/[A-Z]/);
    const sets = [digits, small, digits + "z", small.slice(0, 9) + "2", A.slice(0, 3) + A[5], A[0] + A[5], ...(capitals ? [capitals, capitals.slice(0, 9) + "x"] : [])];
    const cases = [];
    for (const cls of ["digits", "small", "letters", ...(type === "p2pkh" ? ["capitals"] : [])]) for (const except of [0, 1, 3]) cases.push({ kind: "only", type, cls, except });
    for (const run of [2, 3, 5]) for (const char of ["", A[0], A[5]]) cases.push({ kind: "repeat", type, run, char });
    for (const p of cases) {
      const m = p.kind === "only" ? classMachine(type, p.cls, p.except) : repeatMachine(type, p.run, p.char);
      let yes = 0;
      for (const chars of sets) {
        for (const a of inputs(type, r, 60, chars)) { const want = matchesPattern(a, p); assert.equal(runMachine(m, a), want, `${JSON.stringify(p)} ${a}`); yes += want; }
      }
      assert.ok(yes > 5, `${JSON.stringify(p)}: only ${yes} matching inputs`);
    }
  }
});

// random regular expressions over a few characters of the alphabet (and the fixed start's)
const genRegexp = (r, lits, depth = 0) => {
  const atom = () => {
    const k = r();
    if (depth < 2 && k < 0.15) return "(" + (r() < 0.5 ? "?:" : "") + genRegexp(r, lits, depth + 1) + ")";
    if (k < 0.25) return ".";
    if (k < 0.37) return "[" + (r() < 0.3 ? "^" : "") + pick(r, lits) + pick(r, lits) + (r() < 0.3 ? "-z" : "") + "]";
    if (k < 0.44) return pick(r, ["\\d", "\\D", "\\w", "\\S", "\\s", "[a-z]", "[A-Z0-9]", "[^\\d]"]);
    return pick(r, lits);
  };
  const quant = () => (r() < 0.6 ? "" : pick(r, ["?", "*", "+", "{2}", "{1,3}", "{2,}", "*?", "{0}"]));
  const seq = () => {
    let s = depth === 0 && r() < 0.25 ? "^" : "";
    for (let i = 1 + Math.floor(r() * 4); i > 0; i--) s += atom() + quant();
    return depth === 0 && r() < 0.25 ? s + "$" : s;
  };
  let s = seq();
  while (r() < 0.25) s += "|" + seq();
  return s;
};

test("compiled regexps agree with RegExp, random and hand-written ones, case kept and ignored", () => {
  // the regexps may name the fixed start's characters (b and 1 are not in the bc1q alphabet); the inputs use the alphabet
  const r = rng(11), lits = { p2pkh: "12aAbBzZ9", p2wpkh: "qpz02ab1c" }, chars = { p2pkh: "12aAbBzZ9", p2wpkh: "qpz02ac" };
  const fixed = ["^1Bit", "xyz$", "^1[A-Z]+$", "[1-9]{4}", "(ab|cd)+", "^bc1q[02-9]+$", "a.b", "^1[^a-z]{5}", "(Ab|zz)$", "1{3}", "^1(?:x|y)z",
    "[a-c]{2,3}$", "^.{5}A", "Q|R|S", "^$", "a|", "^(..)*$", "(.{4})*$", "\\d\\D\\w", "[\\d]{3}", "[^\\D]+$", "^1(?<x>ab)", "[-a]", "[a-]b", "[\\-z]",
    "\\.|\\$|\\^", "^bc1q.{3}[a-c]", "^bc1qq", "q{2,}", "^.{42}$", "^.{34}$", "^.{33}$", "a{0}b", "(?:)x", "$^", "^1Bit.{30}$"];
  let compiled = 0, refused = 0;
  for (const type of TYPES) for (const ignoreCase of [false, true]) {
    const sources = [...fixed, ...Array.from({ length: 100 }, () => genRegexp(r, lits[type])).filter((s) => s.length <= 100)];
    const data = inputs(type, r, 120, chars[type]);
    for (const source of sources) {
      const c = compileRegexp(source, { type, ignoreCase });
      if (c.error) { assert.match(c.error, /states|too slow to check|can be empty|too long|too complex/, source); refused++; continue; }
      compiled++;
      const re = new RegExp(source, ignoreCase || type === "p2wpkh" ? "iu" : "u"), m = c.machine;
      assert.ok(m.n >= 1 && m.n <= MAX_STATES && m.nsym >= 1 && m.nsym <= ALPHA[type].length && m.start < m.n, source);
      assert.ok(m.next.every((q) => q < m.n) && m.cls.every((k) => k < m.nsym) && m.next.length === m.n * m.nsym, source);
      for (const a of data) assert.equal(runMachine(m, a), re.test(a), `/${source}/ ${type} ${ignoreCase} on ${a}`);
    }
  }
  assert.ok(compiled > 5 * refused, `${compiled} compiled, ${refused} refused`);
});

test("regexps the search cannot run, or that could hang the check of a found key, are refused with a reason", () => {
  for (const [src, why] of [
    ["(a+)+$", /too slow to check/], ["(\\d+)+", /too slow to check/], ["(a|a)*$", /too slow to check/], [".*.*.*.*.*.*.*z", /too slow to check/],
    // a slow branch behind busier ones: about a minute of RegExp on one found address, or never ending with three ways
    ["^12(?:.|\\w)*0|w|w|w|w|w", /too slow to check/], ["^1(?:.|\\w|\\w)*0|w|w|w|w|w|w|w|w|w", /too slow to check/],
    ["^1(?:a|\\w)*Z$", /too slow to check/],   // "a" goes both ways: the same states as other characters, twice the paths
    ["(a*)*", /can be empty/], ["(x?)+y", /can be empty/],
    ["\\bA", /Word boundaries/], ["A\\B", /Word boundaries/], ["(?=a)", /Look-ahead/], ["(?<!a)b", /Look-ahead/], ["(a)\\1", /Back-references/],
    ["\\W", /\\W is not supported/], ["\\x41", /"\\x" is not supported/], ["\\p{L}", /"\\p" is not supported/], ["[", /Not a valid regular expression/],
    ["a{2,1}", /Not a valid regular expression/], ["\u00e9", /plain \(ASCII\)/], ["a\tb", /plain \(ASCII\)/], ["", /Enter a regular expression/],
    ["a".repeat(101), /at most 100/], ["[0-9].{8}$", /needs 512 states/], ["a.{20}b", /too many states/], ["(abc){300}", /too long/],
  ]) {
    const c = compileRegexp(src);
    assert.ok(c.error, `${src} was accepted`); assert.match(c.error, why, src);
  }
  assert.ok(compileRegexp("x".repeat(100)).machine, "100 characters are allowed");
  // where only one word can match at a time the check is fast, however the words share their letters
  for (const src of ["(cat|hat|bat|rat|mat)+", "(?:Bit|Bot|Bat)+", "(xy|zy|wy)+$", "(Satoshi|Nakamoto|Bitcoin|Hodl|Moon|Lambo|Whale|Pump|Dump|Bull|Bear|Coin|Block|Chain|Hash)+"])
    for (const type of ["p2pkh", "p2wpkh"]) assert.ok(compileRegexp(src, { type }).machine, `${src} ${type}`);
});

test("regexp odds equal those of the same pattern written another way", () => {
  const odds = (src, o) => machineOdds(compileRegexp(src, o).machine);
  close(odds("^1[1-9]*$"), machineOdds(classMachine("p2pkh", "digits", 0)), 1e-9, "only digits");
  close(odds("^1[A-Za-z]+$"), machineOdds(classMachine("p2pkh", "letters", 0)), 1e-9, "only letters");
  close(odds("^bc1q[a-z]+$", { type: "p2wpkh" }), machineOdds(classMachine("p2wpkh", "letters", 0)), 1e-9, "bc1q only letters");
  close(odds("(.)", {}), 1, 1e-12, "everything");
  close(odds("Kr4ck$"), 58 ** -5, 1e-9, "suffix");
  close(odds("kr4ck$", { type: "p2wpkh" }), 32 ** -5, 1e-9, "bc1q suffix");
  // the prefix windows cover the 34-character addresses: so does a pattern 34 characters long
  close(odds("^1Bit.{30}$"), buildPlan({ prefix: "1Bit" }).probability, 1e-9, "prefix");
  close(odds("^1bit.{30}$", { ignoreCase: true }), buildPlan({ prefix: "1bit", ignoreCase: true }).probability, 1e-9, "prefix, any case");
  close(odds("^1QL.{31}$"), buildPlan({ prefix: "1QL" }).probability, 1e-9, "prefix cut by the top of the range");
  assert.equal(odds("^1QM.{31}$"), 0); assert.match(buildPlan({ prefix: "1QM" }).error, /No Bitcoin address starts with/);
  close(odds("^bc1qw508", { type: "p2wpkh" }), buildPlan({ prefix: "w508", type: "p2wpkh" }).probability, 1e-9, "bc1q prefix");
  assert.equal(odds("^1R.{32}$"), 0, "no 34-character address starts with 1R");
  assert.ok(odds("^1R") > 0, "a 33-character one can");
  assert.equal(odds("^1{30}"), 0, "at most 23 extra leading 1s");
  close(odds("^11"), 1 / 256, 1e-6, "one leading zero byte");
  close(odds("^11111"), 2 ** -32, 1e-6, "four leading zero bytes");
});

test("odds over real addresses (Monte Carlo)", () => {
  const r = rng(5), n = 20000;
  for (const [type, m] of [
    ["p2pkh", compileRegexp("^1[A-H]").machine], ["p2pkh", classMachine("p2pkh", "letters", 3)], ["p2pkh", compileRegexp("[1-9]{3}").machine],
    ["p2pkh", compileRegexp("^1.{32}$").machine], ["p2wpkh", classMachine("p2wpkh", "letters", 10)], ["p2wpkh", compileRegexp("[02-9]{3}", { type: "p2wpkh" }).machine],
  ]) {
    const p = machineOdds(m); let hits = 0;
    for (let i = 0; i < n; i++) hits += runMachine(m, addressOf(type, randomHash(r)));
    const sd = Math.sqrt(n * p * (1 - p));
    assert.ok(p > 0.02 && Math.abs(hits - n * p) < 5 * sd, `${type}: ${hits} of ${n}, expected ${(n * p).toFixed(0)}`);
  }
});

// The worker's early test, written out: walk the extra 1s and the digits of hash160 * 2^32 above the last `cut`; a key
// goes on to the checksum if the checksum could carry into those digits, if there are none, or if the state can still
// both match and fail. bc1q: walk the 32 hash160 characters.
const survivesEarlyTest = (m, cut, h, live, sure) => {
  let q = m.start, prev = -1;
  const step = (d) => { q = m.next[q * m.nsym + (m.rep ? (d === prev ? 1 : 0) : m.cls[d])]; prev = d; };
  const H = BigInt("0x" + h.toString("hex"));
  if (m.type === "p2wpkh") { for (let i = 31; i >= 0; i--) step(Number((H >> BigInt(5 * i)) & 31n)); }
  else {
    const X = H << 32n, P = 58n ** BigInt(cut), Q = X / P;
    if (Q === 0n || X % P > P - 2n ** 32n) return true;
    for (let z = 0; z < 20 && h[z] === 0; z++) step(0);
    const d = []; for (let x = Q; x > 0n; x /= 58n) d.push(Number(x % 58n));
    for (let i = d.length - 1; i >= 0; i--) step(d[i]);
  }
  return live[q] === 1 && sure[q] === 0;
};

test("the share of keys that need the checksum matches a simulation of the worker's early test", () => {
  const r = rng(9), n = 20000;
  for (const [m, cut] of [
    [classMachine("p2pkh", "letters", 3), 7], [classMachine("p2pkh", "letters", 3), 8], [repeatMachine("p2pkh", 9), 7], [compileRegexp("^1[A-Z].*[a-z]{4}$").machine, 8],
    [classMachine("p2wpkh", "letters", 10), 6], [repeatMachine("p2wpkh", 8), 6],
  ]) {
    const { live, sure } = reachSets(m, cut), s = survival(m, cut); let k = 0;
    for (let i = 0; i < n; i++) k += survivesEarlyTest(m, cut, randomHash(r), live, sure);
    const sd = Math.sqrt(n * s * (1 - s));
    assert.ok(s > 0.01 && Math.abs(k - n * s) < 5 * sd, `${m.type} cut ${cut}: ${k} of ${n}, expected ${(n * s).toFixed(0)}`);
  }
});

test("live and sure states equal a walk over every ending", () => {
  const all = (m, q, steps) => {           // the accept flags at the end of every symbol sequence of this length
    if (!steps) return [m.accept[q] === 1];
    const syms = m.rep ? [0, 1] : [...new Set(m.cls)];
    return syms.flatMap((k) => all(m, m.next[q * m.nsym + k], steps - 1));
  };
  for (const m of [classMachine("p2pkh", "digits", 2), repeatMachine("p2pkh", 4), repeatMachine("p2wpkh", 3, "q"), compileRegexp("(ab|c)[1-3]").machine]) {
    for (const steps of [0, 1, 3, 6]) {
      const { live, sure } = reachSets(m, steps);
      for (let q = 0; q < m.n; q++) {
        const ends = all(m, q, steps);
        assert.equal(live[q], ends.some(Boolean) ? 1 : 0, `live q=${q} steps=${steps}`);
        assert.equal(sure[q], ends.every(Boolean) ? 1 : 0, `sure q=${q} steps=${steps}`);
      }
    }
  }
});

test("where the early test stops: late for rare patterns, not at all when most keys would pass it", () => {
  assert.equal(pickCut(classMachine("p2pkh", "capitals", 0)).cut, 8);
  assert.equal(pickCut(classMachine("p2pkh", "digits", 9)).cut, 8);
  // never slower than no early test at all: a key that needs the checksum holds up its neighbours (COST.group)
  for (const m of [classMachine("p2pkh", "letters", 0), repeatMachine("p2pkh", 9), compileRegexp("Satoshi").machine, compileRegexp("z{9}$").machine])
    assert.ok(pickCut(m).cost <= 1 + COST.p2pkh.full, JSON.stringify(pickCut(m)));
  assert.equal(pickCut(repeatMachine("p2pkh", 8)).cut, 0, "a run can still start in the last 8 characters of any key");
  assert.equal(pickCut(compileRegexp("xy$").machine).cut, 0, "a suffix is decided by the last characters");
  for (const m of [classMachine("p2wpkh", "letters", 0), repeatMachine("p2wpkh", 8), compileRegexp("xy$", { type: "p2wpkh" }).machine]) assert.equal(pickCut(m).cut, 6);
  const c = pickCut(classMachine("p2pkh", "digits", 9));
  assert.ok(c.share < 1e-4 && c.cost < 1.2, JSON.stringify(c));
});

test("the worker's fields: one byte per state and class, hex", () => {
  const unhex = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));
  const m = compileRegexp("(Ab|zz)$").machine, e = encodeMachine(m, 8);
  assert.deepEqual({ ...e, accept: undefined, cls: undefined, next: undefined }, { atype: 0, cut: 8, rep: 0, nstate: m.n, nsym: m.nsym, start: m.start, accept: undefined, cls: undefined, next: undefined });
  assert.equal(e.accept, Array.from(m.accept).join("")); assert.match(e.accept, /^[01]+$/);
  assert.deepEqual(unhex(e.cls), m.cls); assert.equal(e.cls.length, 2 * 58);
  assert.deepEqual(unhex(e.next), m.next); assert.equal(e.next.length, 2 * m.n * m.nsym);
  const rep = encodeMachine(repeatMachine("p2wpkh", 7), 6);
  assert.equal(rep.rep, 1); assert.equal(rep.cls, "-"); assert.equal(rep.atype, 1); assert.equal(rep.nsym, 2);
});
