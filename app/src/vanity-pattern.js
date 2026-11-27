// Vanity address patterns for mainnet P2PKH ("1...") addresses: turns a wanted prefix and/or suffix into the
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
export const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const MAX_SUFFIX_CHARS = 7;       // 58^7 < 2^47: the worker's 16-bit Horner step stays within 64 bits
export const MAX_PATTERN_CHARS = 11;     // prefix chars after the leading "1", plus suffix chars
export const MAX_WANT = 1000;

const num58 = (s) => { let n = 0n; for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch)); return n; };
const digits58 = (n) => { let d = 0; while (n > 0n) { n /= 58n; d++; } return d; };
const pow = (b, e) => b ** BigInt(e);

export const badChars = (s) => [...s].filter((ch) => !B58.includes(ch));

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

export const suffixParams = (suffix) => ({ mod: pow(58n, suffix.length), res: num58(suffix) });

export const hex40 = (n) => n.toString(16).padStart(40, "0");

// Everything the worker needs, or { error }. `prefix` may be typed with or without its leading "1".
export const buildPlan = ({ prefix = "", suffix = "", want = 1 } = {}) => {
  prefix = String(prefix).trim(); suffix = String(suffix).trim();
  if (prefix && !prefix.startsWith("1")) prefix = "1" + prefix;
  if (prefix === "1") prefix = "";
  const bad = badChars(prefix.slice(1) + suffix);
  if (bad.length) return { error: `"${bad.join('", "')}" cannot appear in a Bitcoin address (base58 leaves out 0, O, I and l)` };
  if (!prefix && !suffix) return { error: "Enter a prefix, a suffix, or both." };
  if (suffix.length > MAX_SUFFIX_CHARS) return { error: `Suffix is limited to ${MAX_SUFFIX_CHARS} characters.` };
  if (Math.max(0, prefix.length - 1) + suffix.length > MAX_PATTERN_CHARS) return { error: `At most ${MAX_PATTERN_CHARS} pattern characters in total.` };
  if (!Number.isInteger(want) || want < 1 || want > MAX_WANT) return { error: `Number of addresses must be 1 to ${MAX_WANT}.` };
  let probability = 1;
  const plan = { prefix, suffix, want, mode: prefix ? 1 : 2, plo: "-", phi: "-", sufMod: "0", sufRes: "0" };
  if (prefix) {
    const r = prefixRange(prefix);
    if (!r) return { error: `No Bitcoin address starts with "${prefix}": the 2nd character of a normal address is 1 to Q at most, and the prefix cannot be longer than the address.` };
    plan.plo = hex40(r.lo); plan.phi = hex40(r.hi);
    probability *= Number(r.hi - r.lo + 1n) / 2 ** 160;
  }
  if (suffix) {
    const s = suffixParams(suffix);
    plan.sufMod = s.mod.toString(); plan.sufRes = s.res.toString();
    probability /= Number(s.mod);
  }
  plan.probability = probability;
  plan.expectedKeys = 1 / probability;
  return plan;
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

// Final, exact check of a finished address against what was asked for.
export const addressMatches = (addr, prefix, suffix) => {
  if (prefix && prefix !== "1" && !prefix.startsWith("1")) prefix = "1" + prefix;
  return typeof addr === "string" && addr.startsWith(prefix || "") && addr.endsWith(suffix || "");
};
