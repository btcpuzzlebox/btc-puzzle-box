// Vanity address patterns for mainnet P2PKH ("1...") and P2WPKH ("bc1q...", bech32) addresses: turns a wanted prefix and/or suffix into the
// parameters the native worker searches for, and estimates how long that takes.
//
//   prefix: every address starting with p has its hash160 inside one contiguous window [lo, hi] (the base58 digits
//           of an address are the digits of hash160||checksum, so a prefix pins a numeric range). The GPU tests that
//           window; the checksum bytes are ignored there, which only ever lets extra candidates through, and every
//           candidate is verified exactly afterwards.
//   suffix: the last k base58 digits are the payload number modulo 58^k, so the GPU computes the checksum and that
//           remainder (a double SHA-256 per key, which is why suffix-only is the slower kind of search).
// The ~3.5% of addresses that use the shorter base58 encoding are not searched (a prefix cannot be turned into one
// window for both lengths); that costs at most that much speed and can never produce a wrong match.
// bech32 (bc1q, see buildBechPlan): characters after "bc1q" are hash160 bits (5 each), so a prefix is one exact window;
// the last 6 characters are the BIP173 checksum, which is affine over GF(2) in the hash160 bits, so every bit of a suffix
// character is parity(hash160 & row) == bit: a few AND/popcount tests per key on the GPU.
// The other kinds (made only of, repeated, regexp) are state machines from app/src/vanity-dfa.js (buildMachinePlan).
import { B58, BECH32, CLASSES, ALPHABET, classMachine, repeatMachine, compileRegexp, machineOdds, pickCut, encodeMachine } from "./vanity-dfa.js";

export { B58, BECH32 };   // the alphabets are defined with the state machines
export const MAX_SUFFIX_CHARS = 7;       // 58^7 < 2^47: the worker's 16-bit Horner step stays within 64 bits
export const MAX_PATTERN_CHARS = 11;     // prefix chars after the leading "1", plus suffix chars
export const MAX_WANT = 1000;
export const MAX_WINDOWS = 32;           // worker limits (native/src/kernels.h MAX_WIN / MAX_RES)
export const MAX_RESIDUES = 64;
const MAX_VARIANTS = 4096;               // refuse to even enumerate more spellings than this

const num58 = (s) => { let n = 0n; for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch)); return n; };
const digits58 = (n) => { let d = 0; while (n > 0n) { n /= 58n; d++; } return d; };
const pow = (b, e) => b ** BigInt(e);

export const badChars = (s) => [...s].filter((ch) => !B58.includes(ch));

// Valid spellings of a string when upper/lower case do not matter ("" if some character has none, e.g. 0 or l).
// A letter whose other case is not base58 (i/I, o/O, l/L) has one spelling only.
export const caseVariants = (text) => {
  const opts = [...text].map((ch) => [...new Set([ch.toLowerCase(), ch.toUpperCase()])].filter((c) => B58.includes(c)));
  if (opts.some((o) => o.length === 0)) return null;
  let n = 1; for (const o of opts) { n *= o.length; if (n > MAX_VARIANTS) return undefined; }
  return opts.reduce((acc, o) => acc.flatMap((a) => o.map((c) => a + c)), [""]);
};

// hash160 window (BigInt, inclusive) for an address prefix that starts with "1", or null if none can exist.
export const prefixRange = (prefix) => {
  if (!prefix.startsWith("1")) throw new Error("prefix must start with 1");
  const z = prefix.length - prefix.replace(/^1+/, "").length;     // leading zero bytes of the payload
  const rest = prefix.slice(z);
  const top = pow(256n, 25 - z) - 1n;
  const D = digits58(top), m = rest.length;
  if (m > D) return null;
  let lo = num58(rest + "1".repeat(D - m)), hi = num58(rest + "z".repeat(D - m));
  const max = (a, b) => (a > b ? a : b), min = (a, b) => (a < b ? a : b);
  lo = max(lo, max(pow(58n, D - 1), pow(256n, 24 - z)));
  hi = min(hi, min(pow(58n, D) - 1n, top));
  if (lo > hi) return null;
  return { lo: lo >> 32n, hi: hi >> 32n };
};

// Merged, sorted windows for a prefix (BigInt lo/hi).
export const prefixWindows = (prefix, ignoreCase) => {
  const list = ignoreCase ? caseVariants(prefix.slice(1)) : [prefix.slice(1)];
  if (!list) return list;     // null: impossible character, undefined: too many spellings
  const ws = [];
  for (const v of list) { const r = prefixRange("1" + v); if (r) ws.push(r); }
  ws.sort((a, b) => (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0));
  const out = [];
  for (const w of ws) {
    const last = out[out.length - 1];
    if (last && w.lo <= last.hi + 1n) { if (w.hi > last.hi) last.hi = w.hi; } else out.push({ lo: w.lo, hi: w.hi });
  }
  return out;
};

export const suffixParams = (suffix) => ({ mod: pow(58n, suffix.length), res: num58(suffix) });

export const hex40 = (n) => n.toString(16).padStart(40, "0");

// ---------------------------------------------------------------- bech32 (P2WPKH, bc1q...)
export const MAX_BECH_CHARS = 12;        // prefix + suffix characters; 5 rows per suffix character <= MAX_LIN (60)
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
// The 39 characters after "bc1" ("q" + 32 data + 6 checksum) of the P2WPKH address of a 160-bit hash160 (BigInt).
const bechTail = (h) => {
  const d = [0];
  for (let i = 31; i >= 0; i--) d.push(Number((h >> BigInt(5 * i)) & 31n));
  let chk = 1;
  for (const v of [3, 3, 0, 2, 3, ...d, 0, 0, 0, 0, 0, 0]) {
    const b = chk >>> 25; chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  chk = (chk ^ 1) >>> 0;
  for (let i = 0; i < 6; i++) d.push((chk >>> (5 * (5 - i))) & 31);
  return d;
};
export const bechAddressOfHash = (h) => "bc1" + bechTail(h).map((v) => BECH32[v]).join("");
const tailBits = (h, k) => bechTail(h).slice(-k).flatMap((v) => [4, 3, 2, 1, 0].map((j) => (v >> j) & 1));

// Inclusive hash160 window (BigInt) for the characters after "bc1q".
export const bechPrefixWindow = (p) => {
  let v = 0n; for (const ch of p) v = v * 32n + BigInt(BECH32.indexOf(ch));
  const sh = BigInt(160 - 5 * p.length);
  return { lo: v << sh, hi: (v << sh) | ((1n << sh) - 1n) };
};
// [{ row (BigInt), bit }]: the address ends with `suffix` exactly when parity(hash160 & row) == bit for every row.
// Each output bit is affine in hash160, so its row is read off the 160 unit vectors.
export const bechSuffixRows = (suffix) => {
  const k = suffix.length, base = tailBits(0n, k), cols = [];
  for (let i = 0; i < 160; i++) cols.push(tailBits(1n << BigInt(i), k));
  const want = [...suffix].flatMap((ch) => { const v = BECH32.indexOf(ch); return [4, 3, 2, 1, 0].map((j) => (v >> j) & 1); });
  return want.map((w, j) => {
    let row = 0n; for (let i = 0; i < 160; i++) if (cols[i][j] !== base[j]) row |= 1n << BigInt(i);
    return { row, bit: w ^ base[j] };
  });
};

const buildBechPlan = ({ prefix, suffix, want }) => {
  prefix = prefix.toLowerCase().replace(/^bc1q/, ""); suffix = suffix.toLowerCase();   // bech32 has one case: input in capitals is the same address
  const bad = [...new Set([...(prefix + suffix)].filter((ch) => !BECH32.includes(ch)))];
  if (bad.length) return { error: `"${bad.join('", "')}" cannot appear in a bc1q address (bech32 uses lower-case letters and digits, without 1, b, i and o)` };
  if (!prefix && !suffix) return { error: "Enter a prefix, a suffix, or both." };
  if (prefix.length + suffix.length > MAX_BECH_CHARS) return { error: `At most ${MAX_BECH_CHARS} pattern characters in total for bc1q addresses.` };
  if (!Number.isInteger(want) || want < 1 || want > MAX_WANT) return { error: `Number of addresses must be 1 to ${MAX_WANT}.` };
  const plan = { type: "p2wpkh", prefix: prefix ? "bc1q" + prefix : "", suffix, want, ignoreCase: false, mode: prefix ? 1 : 3, windows: [], rows: [] };
  if (prefix) { const w = bechPrefixWindow(prefix); plan.windows = [{ lo: hex40(w.lo), hi: hex40(w.hi) }]; }
  if (suffix) plan.rows = bechSuffixRows(suffix).map((r) => ({ row: hex40(r.row), bit: r.bit }));
  plan.probability = 32 ** -(prefix.length + suffix.length);
  plan.expectedKeys = 1 / plan.probability;
  return plan;
};

// Starts / ends with: everything the worker needs, or { error }. `prefix` may be typed with or without its leading "1"
// (or "bc1q"). type: "p2pkh" (1..., the default) or "p2wpkh" (bc1q...).
const buildEndsPlan = ({ prefix = "", suffix = "", want = 1, ignoreCase = false, type = "p2pkh" } = {}) => {
  if (type === "p2wpkh") return buildBechPlan({ prefix: String(prefix).trim(), suffix: String(suffix).trim(), want });
  if (type !== "p2pkh") return { error: "Unknown address type." };
  ignoreCase = !!ignoreCase;
  prefix = String(prefix).trim(); suffix = String(suffix).trim();
  if (prefix && !prefix.startsWith("1")) prefix = "1" + prefix;
  if (prefix === "1") prefix = "";
  const bad = ignoreCase ? [...(prefix.slice(1) + suffix)].filter((ch) => !caseVariants(ch) || caseVariants(ch).length === 0) : badChars(prefix.slice(1) + suffix);
  if (bad.length) return { error: `"${bad.join('", "')}" cannot appear in a Bitcoin address (base58 leaves out 0, O, I and l)` };
  if (!prefix && !suffix) return { error: "Enter a prefix, a suffix, or both." };
  if (suffix.length > MAX_SUFFIX_CHARS) return { error: `Suffix is limited to ${MAX_SUFFIX_CHARS} characters.` };
  if (Math.max(0, prefix.length - 1) + suffix.length > MAX_PATTERN_CHARS) return { error: `At most ${MAX_PATTERN_CHARS} pattern characters in total.` };
  if (!Number.isInteger(want) || want < 1 || want > MAX_WANT) return { error: `Number of addresses must be 1 to ${MAX_WANT}.` };
  let probability = 1;
  const plan = { type: "p2pkh", prefix, suffix, want, ignoreCase, mode: prefix ? 1 : 2, windows: [], residues: [], sufMod: "0" };
  const tooMany = `Too many upper/lower-case spellings to search at once. Use fewer letters, or turn off "ignore case".`;
  if (prefix) {
    const ws = prefixWindows(prefix, ignoreCase);
    if (ws === undefined) return { error: tooMany };
    if (!ws || ws.length === 0) return { error: `No Bitcoin address starts with "${prefix}": the 2nd character of a normal address is 1 to Q at most, and the prefix cannot be longer than the address.` };
    if (ws.length > MAX_WINDOWS) return { error: tooMany };
    plan.windows = ws.map((w) => ({ lo: hex40(w.lo), hi: hex40(w.hi) }));
    probability *= Number(ws.reduce((a, w) => a + (w.hi - w.lo + 1n), 0n)) / 2 ** 160;
  }
  if (suffix) {
    const mod = pow(58n, suffix.length);
    const list = ignoreCase ? caseVariants(suffix) : [suffix];
    if (list === undefined) return { error: tooMany };
    const res = [...new Set(list.map((v) => num58(v).toString()))].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    if (res.length > MAX_RESIDUES) return { error: tooMany };
    plan.sufMod = mod.toString(); plan.residues = res;
    probability *= res.length / Number(mod);
  }
  plan.probability = probability;
  plan.expectedKeys = 1 / probability;
  return plan;
};

export const MAX_RUN = 20;
export const MAX_EXCEPT = 40;
// Cost per key relative to a prefix search, measured as app/src/vanity-dfa.js COST was: a 1... suffix alone needs the
// double SHA-256 of every key, a bc1q one a few parity tests; with a prefix the suffix is tested only inside the window.
const ENDS_COST = { p2pkh: { 1: 1, 2: 2.06 }, p2wpkh: { 1: 1, 3: 1.04 } };
// Made only of, repeated, regexp: the machine for the worker's `vanitydfa` (plan.dfa), the odds, and the speed
// relative to a prefix search (plan.speed). The pattern itself (plan.pattern) is what app/src/vanity-check.js checks.
const buildMachinePlan = (wish) => {
  const type = wish.type === undefined ? "p2pkh" : wish.type;
  if (type !== "p2pkh" && type !== "p2wpkh") return { error: "Unknown address type." };
  const bech = type === "p2wpkh", want = wish.want === undefined ? 1 : wish.want;
  if (!Number.isInteger(want) || want < 1 || want > MAX_WANT) return { error: `Number of addresses must be 1 to ${MAX_WANT}.` };
  let pattern, m;
  if (wish.kind === "only") {
    const cls = wish.cls, except = wish.except === undefined ? 0 : wish.except;
    if (!Object.hasOwn(CLASSES, cls)) return { error: "Pick what the address is made of." };
    if (bech && cls === "capitals") return { error: "bc1q addresses have no capital letters." };
    if (!Number.isInteger(except) || except < 0 || except > MAX_EXCEPT) return { error: `Others allowed must be 0 to ${MAX_EXCEPT}.` };
    pattern = { kind: "only", type, cls, except }; m = classMachine(type, cls, except);
  } else if (wish.kind === "repeat") {
    const run = wish.run === undefined ? 8 : wish.run, ch = String(wish.char || "").trim(), char = bech ? ch.toLowerCase() : ch;
    if (!Number.isInteger(run) || run < 2 || run > MAX_RUN) return { error: `Times in a row must be 2 to ${MAX_RUN}.` };
    if ([...char].length > 1) return { error: "Enter one character, or leave it empty for any character." };
    if (char && !ALPHABET[type].includes(char)) return { error: `"${char}" cannot appear in a ${bech ? "bc1q" : "Bitcoin"} address.` };
    pattern = { kind: "repeat", type, run, char }; m = repeatMachine(type, run, char);
  } else if (wish.kind === "regexp") {
    const source = String(wish.source || "").trim(), ignoreCase = !bech && wish.ignoreCase === true;
    const r = compileRegexp(source, { type, ignoreCase });
    if (r.error) return { error: r.error };
    pattern = { kind: "regexp", type, source, ignoreCase }; m = r.machine;
  } else return { error: "Unknown kind of pattern." };
  const probability = machineOdds(m);
  if (!(probability > 0)) return { error: `No ${bech ? "bc1q" : "1..."} address can match this pattern.` };
  const { cut, cost } = pickCut(m);
  return { kind: pattern.kind, type, want, pattern, mode: "dfa", dfa: encodeMachine(m, cut), speed: 1 / cost,
           probability, expectedKeys: 1 / probability };
};

// Everything the worker needs, or { error }. wish.kind: "ends" (the default: prefix / suffix, see buildEndsPlan),
// "only" (cls, except), "repeat" (run, char) or "regexp" (source, ignoreCase); wish.type and wish.want for all.
export const buildPlan = (wish = {}) => {
  const kind = wish.kind === undefined ? "ends" : wish.kind;
  if (kind !== "ends") return buildMachinePlan(wish);
  const plan = buildEndsPlan(wish);
  if (plan.error) return plan;
  return { kind: "ends", ...plan, speed: 1 / ENDS_COST[plan.type][plan.mode],
           pattern: { kind: "ends", type: plan.type, prefix: plan.prefix, suffix: plan.suffix, ignoreCase: plan.ignoreCase } };
};

// Time to find ONE address, given a key rate (keys/s): the expected value and the chance-based figures.
export const estimate = (plan, keysPerSecond) => {
  const rate = keysPerSecond > 0 ? keysPerSecond : 4e8;
  const expected = plan.expectedKeys / rate;
  return { rate, expected, median: expected * Math.LN2, p90: expected * Math.log(10) };
};

export const fmtDuration = (s) => {
  if (!Number.isFinite(s)) return "never";
  if (s < 1) return "under a second";
  const u = [["year", 31557600], ["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]];
  if (s >= 1000 * 31557600) return "more than 1000 years";
  for (const [name, sec] of u) if (s >= sec) { const v = s / sec; const r = v >= 10 ? Math.round(v) : Math.round(v * 10) / 10; return `${r} ${name}${r === 1 ? "" : "s"}`; }
  return "under a second";
};

