// What a vanity pattern means, written once and plainly: whether an address matches it, which characters to mark in
// the found list, a sentence for the screen, and the pattern line of a key file. No imports on purpose: the main process
// re-checks every found address here, without the pattern compiler (app/src/vanity-dfa.js), so a fault in the compiler
// or on the GPU cannot let a wrong address through.
//
// A pattern is one of
//   { kind: "ends",   type, prefix, suffix, ignoreCase }       starts / ends with (prefix includes its "1" or "bc1q")
//   { kind: "only",   type, cls, except }                       made only of digits | capitals | small | letters,
//                                                               at most `except` other characters
//   { kind: "repeat", type, run, char }                         `run` equal characters in a row (char "" = any)
//   { kind: "regexp", type, source, ignoreCase }                JavaScript RegExp on the whole address
// with type "p2pkh" (1...) or "p2wpkh" (bc1q...). "only" and "repeat" look at the characters after the fixed start
// ("1" or "bc1q"); a regexp at the whole address. bc1q addresses have one case, so their regexps ignore it.
const FIXED = { p2pkh: "1", p2wpkh: "bc1q" };
const IN_CLASS = {
  digits: (ch) => ch >= "0" && ch <= "9",
  capitals: (ch) => ch >= "A" && ch <= "Z",
  small: (ch) => ch >= "a" && ch <= "z",
  letters: (ch) => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z"),
};
const CLASS_WORDS = { digits: "digits", capitals: "capitals", small: "small letters", letters: "letters" };

const regexpOf = (p) => new RegExp(p.source, p.ignoreCase || p.type === "p2wpkh" ? "iu" : "u");
const rest = (addr, p) => addr.slice(FIXED[p.type].length);

// Index (in the whole address) of the first run of p.run equal characters after the fixed start, or -1.
const runStart = (addr, p) => {
  const from = FIXED[p.type].length;
  for (let i = from, n = 0; i < addr.length; i++) {
    n = i > from && addr[i] === addr[i - 1] ? n + 1 : 1;
    if (n >= p.run && (!p.char || addr[i] === p.char)) return i - p.run + 1;
  }
  return -1;
};

export const matchesPattern = (addr, p) => {
  if (typeof addr !== "string" || !p || !FIXED[p.type] || !addr.startsWith(FIXED[p.type])) return false;
  switch (p.kind) {
    case "ends": {
      const f = (x) => (p.ignoreCase ? String(x || "").toLowerCase() : String(x || "")), a = f(addr);
      return a.startsWith(f(p.prefix)) && a.endsWith(f(p.suffix));
    }
    case "only": return Number.isInteger(p.except) && !!IN_CLASS[p.cls] && [...rest(addr, p)].filter((ch) => !IN_CLASS[p.cls](ch)).length <= p.except;
    case "repeat": return Number.isInteger(p.run) && p.run >= 1 && runStart(addr, p) >= 0;
    case "regexp": return regexpOf(p).test(addr);
    default: return false;
  }
};

// The characters to mark in a found address, in order: [{ at, len, what }], what "match" (the pattern) or "exception"
// (a character outside the class of an "only" pattern, whose spans cover everything after the fixed start).
export const matchSpans = (addr, p) => {
  if (!matchesPattern(addr, p)) return [];
  if (p.kind === "ends") {
    const out = [];
    if (p.prefix) out.push({ at: 0, len: p.prefix.length, what: "match" });
    if (p.suffix) out.push({ at: addr.length - p.suffix.length, len: p.suffix.length, what: "match" });
    return out;
  }
  if (p.kind === "only") {
    const out = [];
    for (let i = FIXED[p.type].length; i < addr.length; i++) {
      const what = IN_CLASS[p.cls](addr[i]) ? "match" : "exception", last = out[out.length - 1];
      if (last && last.what === what) last.len++; else out.push({ at: i, len: 1, what });
    }
    return out;
  }
  if (p.kind === "repeat") return [{ at: runStart(addr, p), len: p.run, what: "match" }];
  const m = regexpOf(p).exec(addr);
  return m[0].length ? [{ at: m.index, len: m[0].length, what: "match" }] : [];
};

// Words for the screen that follow "an address", without its type: "made only of digits, at most 9 others".
export const describePattern = (p) => {
  if (!p) return "";
  if (p.kind === "only") return `made only of ${CLASS_WORDS[p.cls]}` + (p.except ? `, at most ${p.except} other${p.except === 1 ? "" : "s"}` : "");
  if (p.kind === "repeat") return p.char ? `with ${p.char} ${p.run} times in a row` : `with one character ${p.run} times in a row`;
  if (p.kind === "regexp") return `matching ${p.source}` + (p.ignoreCase ? " (any case)" : "");
  const parts = [p.prefix && `starting with ${p.prefix}`, p.suffix && `ending with ${p.suffix}`].filter(Boolean);
  return parts.join(" and ") + (p.ignoreCase ? " (any case)" : "");
};

// The "pattern:" line of a key file. "ends" keeps the line older versions wrote, so their files read the same.
export const formatPattern = (p) => {
  const t = p.type === "p2wpkh" ? " type=p2wpkh" : "";
  if (p.kind === "only") return `kind=only class=${p.cls} except=${p.except}${t}`;
  if (p.kind === "repeat") return `kind=repeat run=${p.run} char=${p.char || "any"}${t}`;
  if (p.kind === "regexp") return `kind=regexp${p.ignoreCase ? " ignore-case=yes" : ""}${t} source=${JSON.stringify(p.source)}`;
  return `prefix=${p.prefix || "-"} suffix=${p.suffix || "-"}${p.ignoreCase ? " ignore-case=yes" : ""}${t}`;
};

// formatPattern's line back into a pattern, or null.
export const parsePattern = (line) => {
  const s = String(line || "").trim(), type = (t) => (t ? "p2wpkh" : "p2pkh");
  let m;
  if ((m = /^kind=only class=(digits|capitals|small|letters) except=(\d+)( type=p2wpkh)?$/.exec(s))) return { kind: "only", type: type(m[3]), cls: m[1], except: Number(m[2]) };
  if ((m = /^kind=repeat run=(\d+) char=(any|\S)( type=p2wpkh)?$/.exec(s))) return { kind: "repeat", type: type(m[3]), run: Number(m[1]), char: m[2] === "any" ? "" : m[2] };
  if ((m = /^kind=regexp( ignore-case=yes)?( type=p2wpkh)? source=(".*")$/.exec(s))) {
    try { const source = JSON.parse(m[3]); return typeof source === "string" ? { kind: "regexp", type: type(m[2]), source, ignoreCase: !!m[1] } : null; } catch { return null; }
  }
  if ((m = /^prefix=(\S*) suffix=(\S*)( ignore-case=yes)?( type=p2wpkh)?$/.exec(s))) {
    return { kind: "ends", type: type(m[4]), prefix: m[1] === "-" ? "" : m[1], suffix: m[2] === "-" ? "" : m[2], ignoreCase: !!m[3] };
  }
  return null;
};
