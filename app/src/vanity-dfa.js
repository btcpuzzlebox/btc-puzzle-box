// Vanity patterns beyond "starts / ends with": an address made only of one kind of character (a few exceptions
// allowed), one character repeated, or a regular expression. Each becomes a small state machine over the address's
// characters (a DFA), which the native worker runs on the GPU (command `vanitydfa`, native/src/dfa.h). The odds of a key
// are computed over the same machine: exactly for P2PKH; for P2WPKH the 6 checksum characters count as random (bechShare).
//
// What a machine reads: the characters after the address type's fixed start ("1" for P2PKH, "bc1q" for P2WPKH), each
// as its index in the address alphabet. Its start state is the state after that fixed start, so a regexp still sees the
// whole address. A P2PKH address is "1", one more "1" per leading zero byte of hash160, then the base58 digits of the
// number hash160||checksum; a P2WPKH one is "bc1q", 32 characters of hash160 bits and 6 of BIP173 checksum.
// "Repeated, any character" would need a state per character, so its machine reads one bit per character instead:
// 1 when the character equals the one before it (`rep`).
//
// The GPU skips the costly checksum for most keys: the digits above the last `cut` depend on hash160 alone (unless the
// checksum carries into them, which the worker detects), so it walks those first and drops a key that can no longer
// match. The share of keys that still need the checksum sets the speed (pickCut).
// Found addresses are checked again by app/src/vanity-check.js, which does not use this file.
export const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
export const ALPHABET = { p2pkh: B58, p2wpkh: BECH32 };
export const FIXED_START = { p2pkh: "1", p2wpkh: "bc1q" };
export const MAX_STATES = 256;           // native/src/dfa.h DFA_MAX_STATES: a state is one byte on the GPU
export const MAX_REGEXP_CHARS = 100;
const MAX_NFA = 600, MAX_DFA = 2000, MAX_COMPILE_STEPS = 3e6;   // past these the compiler would get slow; such patterns are refused
const WORK_LIMIT = 1e6;                  // backtracking steps the RegExp check of a found address may take (backtrackWork)
const ADDRESS_CHARS = { p2pkh: 34, p2wpkh: 42 };

// "Made only of": which characters count. bc1q addresses are lower case, so there Capitals never occur.
export const CLASSES = {
  digits: (ch) => ch >= "0" && ch <= "9",
  capitals: (ch) => ch >= "A" && ch <= "Z",
  small: (ch) => ch >= "a" && ch <= "z",
  letters: (ch) => (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z"),
};

// A machine: { type, alpha, rep, nsym, cls (class of each alphabet index; unused with rep), n, start, next (n * nsym),
// accept (n) }. State numbers and classes fit one byte (n <= MAX_STATES).
const machine = (type, rep, cls, nsym, n, start, next, accept) => ({ type, alpha: ALPHABET[type], rep, nsym, cls, n, start, next, accept });

// At most `except` characters after the fixed start outside class `cls`. State e = exceptions so far; e = except + 1: too many.
export const classMachine = (type, cls, except) => {
  const n = except + 2, dead = except + 1, next = new Uint8Array(n * 2), accept = new Uint8Array(n);
  for (let e = 0; e <= except; e++) { next[2 * e] = e; next[2 * e + 1] = e + 1; accept[e] = 1; }
  next[2 * dead] = next[2 * dead + 1] = dead;
  const inClass = CLASSES[cls];
  return machine(type, false, Uint8Array.from(ALPHABET[type], (ch) => (inClass(ch) ? 0 : 1)), 2, n, 0, next, accept);
};

// `run` equal characters in a row after the fixed start: `char` if given, else any. State r = length of the current run;
// state `run`: found (it stays there).
export const repeatMachine = (type, run, char = "") => {
  const n = run + 1, next = new Uint8Array(n * 2), accept = new Uint8Array(n);
  accept[run] = 1; next[2 * run] = next[2 * run + 1] = run;
  if (char) {
    for (let r = 0; r < run; r++) { next[2 * r] = 0; next[2 * r + 1] = r + 1; }
    return machine(type, false, Uint8Array.from(ALPHABET[type], (ch) => (ch === char ? 1 : 0)), 2, n, 0, next, accept);
  }
  for (let r = 0; r < run; r++) { next[2 * r] = 1; next[2 * r + 1] = r + 1; }   // a different character starts a run of one
  next[1] = 1;                                                                   // state 0 has no character before it
  return machine(type, true, new Uint8Array(ALPHABET[type].length), 2, n, 0, next, accept);
};

const symbolOf = (m, v, prev) => (m.rep ? (v === prev ? 1 : 0) : m.cls[v]);

// Does a whole address end in an accepting state? (The tests' walk; the GPU's is native/src/dfa.h.)
export const runMachine = (m, address) => {
  const fixed = FIXED_START[m.type];
  if (typeof address !== "string" || !address.startsWith(fixed)) return false;
  let q = m.start, prev = -1;
  for (const ch of address.slice(fixed.length)) {
    const v = m.alpha.indexOf(ch); if (v < 0) return false;
    q = m.next[q * m.nsym + symbolOf(m, v, prev)]; prev = v;
  }
  return m.accept[q] === 1;
};

// live: an accepting state is reachable in exactly `steps` more characters; sure: every `steps` characters end accepting.
export const reachSets = (m, steps) => {
  const syms = m.rep ? [0, 1] : [...new Set(m.cls)];
  let live = Uint8Array.from(m.accept), sure = Uint8Array.from(m.accept);
  for (let i = 0; i < steps; i++) {
    const l = new Uint8Array(m.n), s = new Uint8Array(m.n);
    for (let q = 0; q < m.n; q++) {
      l[q] = syms.some((k) => live[m.next[q * m.nsym + k]]) ? 1 : 0;
      s[q] = syms.every((k) => sure[m.next[q * m.nsym + k]]) ? 1 : 0;
    }
    live = l; sure = s;
  }
  return { live, sure };
};

// ---------------------------------------------------------------- odds
// W[i][q]: the chance that i uniform, independent characters from state q end in a state, weighted by `term`.
const backward = (m, term, steps) => {
  const A = m.alpha.length, freq = new Array(m.nsym).fill(0);
  if (m.rep) { freq[0] = 1 - 1 / A; freq[1] = 1 / A; } else for (const k of m.cls) freq[k] += 1 / A;
  const W = [Float64Array.from(term)];
  for (let i = 1; i <= steps; i++) {
    const p = W[i - 1], w = new Float64Array(m.n);
    for (let q = 0; q < m.n; q++) { let s = 0; for (let k = 0; k < m.nsym; k++) if (freq[k]) s += freq[k] * p[m.next[q * m.nsym + k]]; w[q] = s; }
    W.push(w);
  }
  return W;
};

const pow58 = (e) => 58n ** BigInt(e);
const digitsOf = (x) => { const d = []; while (x > 0n) { d.push(Number(x % 58n)); x /= 58n; } return d.reverse(); };

// P2PKH: the share of keys whose state, after "1", the extra 1s and the base58 digits of the payload number N above its
// last `cut` digits, is weighted by `term`. Exact digit by digit over every count z of leading zero bytes (0 to 23:
// "^11111" lives at z = 4) and every digit count, with N uniform over the numbers that have z leading zero bytes.
// (For cut > 0 the boundary numbers are counted as if all their 58^cut completions were there: a 2^-150 error.)
const p2pkhShare = (m, term, cut) => {
  const W = backward(m, term, 34);
  const step = (q, d, prev) => m.next[q * m.nsym + symbolOf(m, d, prev)];
  // D-digit numbers below X, weighted by term, starting from state q0 with `prev0` before them
  const below = (D, X, q0, prev0) => {
    if (X <= pow58(D - 1)) return 0;
    const full = X >= pow58(D), x = full ? null : digitsOf(X);
    let q = q0, prev = prev0, total = 0;
    for (let j = 0; j < D; j++) {
      const i = D - 1 - j, hi = full ? 58 : x[j], f = 58 ** i;
      for (let d = j === 0 ? 1 : 0; d < hi; d++) total += W[i][step(q, d, prev)] * f;
      if (full) break;
      q = step(q, x[j], prev); prev = x[j];
    }
    return total;
  };
  let share = 0, q = m.start, prev = -1;
  for (let z = 0; z <= 23; z++) {
    const lo = 256n ** BigInt(23 - z), hi = 256n ** BigInt(24 - z), pz = Number(hi - lo) / 2 ** 192;
    const qlo = lo / pow58(cut), qhi = hi / pow58(cut);    // Q = floor(N / 58^cut): the digits above the cut
    if (qhi === qlo) share += pz * term[q];                // every such N has no digit above the cut
    else {
      let cnt = 0, a = qlo;
      if (a === 0n) { cnt += term[q]; a = 1n; }
      for (let D = 1; pow58(D - 1) < qhi; D++) {
        const top = qhi < pow58(D) ? qhi : pow58(D), bot = a > pow58(D - 1) ? a : pow58(D - 1);
        if (top > bot) cnt += below(D, top, q, prev) - below(D, bot, q, prev);
      }
      share += pz * cnt / Number(qhi - qlo);
    }
    q = step(q, 0, prev); prev = 0;                        // one more leading "1" for the next z
  }
  return share;
};

// bc1q: the share of keys whose state after `steps` characters is weighted by `term`, the characters taken as uniform
// and independent. True for the 32 that carry hash160; the 6 checksum characters are a fixed function of those, so
// over all 38 it is an estimate. With `rep` the first character has none before it.
const bechShare = (m, term, steps) => {
  const W = backward(m, term, steps);
  return m.rep ? W[steps - 1][m.next[m.start * m.nsym]] : W[steps][m.start];
};

// The chance that one key's address matches.
export const machineOdds = (m) => (m.type === "p2wpkh" ? bechShare(m, m.accept, 38) : p2pkhShare(m, m.accept, 0));

// The share of keys that still need the checksum when the GPU stops its first walk `cut` characters before the end.
export const survival = (m, cut) => {
  const { live, sure } = reachSets(m, cut), term = live.map((l, q) => (l && !sure[q] ? 1 : 0));
  if (m.type === "p2wpkh") return bechShare(m, term, 38 - cut);
  // the checksum may carry into the digits above the cut: the worker gives those keys the full check
  return Math.min(1, 2 ** 32 / 58 ** cut + p2pkhShare(m, term, cut));
};

// Cost per key relative to the prefix search (EC point and hash160 only = 1): `walk` is the first walk over the digits
// that need no checksum, `full` the checksum and the whole address (P2PKH: a double SHA-256 and the base58 digits again;
// bc1q: the BIP173 checksum). Measured on an RTX 4050 per MHz of clock, against the prefix search run just before and
// after: a key that needs the checksum slows the GPU as if the `group` keys around it all did, not only its warp's 32.
export const COST = { p2pkh: { walk: 0.14, full: 1.2 }, p2wpkh: { walk: 0.06, full: 0.2 }, group: 160 };
const heldUp = (s) => 1 - (1 - Math.min(1, s)) ** COST.group;   // the share of the work that waits for a checksum
// Where the first walk stops: 7 or 8 characters before the end of a P2PKH address (8: the checksum carries into the
// digits above less often, but one more digit is left unknown), or not at all (0) when it would rarely drop a key.
export const pickCut = (m) => {
  const c = COST[m.type], at = (cut) => { const share = survival(m, cut); return { cut, share, cost: 1 + c.walk + heldUp(share) * c.full }; };
  if (m.type === "p2wpkh") return at(6);
  return [at(7), at(8)].reduce((best, o) => (o.cost < best.cost ? o : best), { cut: 0, share: 1, cost: 1 + c.full });
};

const hex2 = (a) => Array.from(a, (v) => v.toString(16).padStart(2, "0")).join("");
// The fields of the worker's `vanitydfa` command (electron/native.js writes the line).
export const encodeMachine = (m, cut) => ({
  atype: m.type === "p2wpkh" ? 1 : 0, cut, rep: m.rep ? 1 : 0, nstate: m.n, nsym: m.nsym, start: m.start,
  accept: Array.from(m.accept, (a) => (a ? "1" : "0")).join(""), cls: m.rep ? "-" : hex2(m.cls), next: hex2(m.next),
});

// ---------------------------------------------------------------- regular expressions
// The dialect is JavaScript's (the found address is checked with RegExp itself, flag u, and i when case is ignored),
// limited to what a state machine can do: characters, ., [...] and [^...] with ranges, \d \D \w \s \S and escaped
// punctuation, groups (...) (?:...) (?<name>...), |, the quantifiers ? * + {n} {n,} {n,m} (a lazy ? after one changes
// nothing for a yes/no match), and the anchors ^ and $. Not: back-references, look-around, \b \B \W, \u and \x escapes.
class PatternError extends Error {}
const refuse = (msg) => { throw new PatternError(msg); };
const SYNTAX = "^$\\.*+?()[]{}|/";
const charSet = (pred) => { const s = new Uint8Array(128); for (let c = 0; c < 128; c++) if (pred(c)) s[c] = 1; return s; };
const DIGIT = charSet((c) => c >= 48 && c <= 57);
const WORD = charSet((c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95);
const SPACE = charSet((c) => c === 32 || (c >= 9 && c <= 13));
const invert = (s) => s.map((v) => 1 - v);
const single = (c) => charSet((x) => x === c);

const parse = (src, fold) => {
  let i = 0;
  const caseClose = (s) => { if (!fold) return s; const o = s.slice(); for (let c = 65; c <= 90; c++) if (s[c] || s[c + 32]) o[c] = o[c + 32] = 1; return o; };
  const escape = (inClass) => {
    const c = src[i++];
    if (c === "d") return DIGIT; if (c === "D") return invert(DIGIT);
    if (c === "w") return WORD; if (c === "s") return SPACE; if (c === "S") return invert(SPACE);
    if (c === "W") refuse("\\W is not supported: list the characters you want in [...] instead.");
    if (c === "b" && inClass) return single(8);
    if (c === "b" || c === "B") refuse("Word boundaries (\\b, \\B) are not supported.");
    if ((c >= "1" && c <= "9") || c === "k") refuse("Back-references are not supported.");
    const ctl = { t: 9, n: 10, v: 11, f: 12, r: 13 }[c];
    if (ctl) return single(ctl);
    if (SYNTAX.includes(c) || (inClass && c === "-")) return single(c.charCodeAt(0));
    return refuse(`"\\${c}" is not supported.`);
  };
  const charClass = () => {
    const neg = src[i] === "^"; if (neg) i++;
    const s = new Uint8Array(128);
    const member = () => {                   // one character code, or a whole set for \d and the like
      if (src[i] !== "\\") return src.charCodeAt(i++);
      i++; const e = escape(true), n = e.reduce((a, v) => a + v, 0);
      return n === 1 ? e.indexOf(1) : e;
    };
    while (src[i] !== "]") {
      const lo = member();
      if (typeof lo !== "number") { lo.forEach((v, c) => { if (v) s[c] = 1; }); continue; }
      if (src[i] === "-" && src[i + 1] !== "]") { i++; const hi = member(); for (let c = lo; c <= hi; c++) s[c] = 1; }
      else s[lo] = 1;
    }
    i++;
    return neg ? invert(caseClose(s)) : caseClose(s);
  };
  const atom = () => {
    const c = src[i++];
    if (c === "(") {
      if (src.startsWith("?:", i)) i += 2;
      else if (/^\?<[A-Za-z_$]/.test(src.slice(i))) i = src.indexOf(">", i) + 1;   // a named group is a plain group here
      else if (src[i] === "?") refuse("Look-ahead, look-behind and flag groups are not supported.");
      const node = alt();
      i++;                                   // ")" (the RegExp constructor already checked the pattern)
      return node;
    }
    if (c === "[") return { t: "set", set: charClass() };
    if (c === ".") return { t: "set", set: charSet(() => true) };   // an address has no line breaks for . to skip
    if (c === "^") return { t: "bol" };
    if (c === "$") return { t: "eol" };
    if (c === "\\") return { t: "set", set: caseClose(escape(false)) };
    return { t: "set", set: caseClose(single(c.charCodeAt(0))) };
  };
  const quantified = (node) => {
    let min, max; const c = src[i];
    if (c === "*") { min = 0; max = Infinity; i++; }
    else if (c === "+") { min = 1; max = Infinity; i++; }
    else if (c === "?") { min = 0; max = 1; i++; }
    else if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
      min = Number(m[1]); max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]); i += m[0].length;
    } else return node;
    if (src[i] === "?") i++;
    return { t: "rep", node, min, max };
  };
  const seq = () => { const list = []; while (i < src.length && src[i] !== "|" && src[i] !== ")") list.push(quantified(atom())); return { t: "seq", list }; };
  const alt = () => { const list = [seq()]; while (src[i] === "|") { i++; list.push(seq()); } return list.length === 1 ? list[0] : { t: "alt", list }; };
  return alt();
};

// Thompson construction over the compiler's characters (the address alphabet plus the fixed start's other characters).
// A state: empty moves `eps`, `bol` (only at the very start), `eol` (only at the end), and character moves [mask, to].
const buildNfa = (ast, chars) => {
  const codes = [...chars].map((ch) => ch.charCodeAt(0)), st = [];
  const add = () => { if (st.length >= MAX_NFA) refuse("This pattern is too long to search for."); st.push({ eps: [], bol: [], eol: [], ch: [] }); return st.length - 1; };
  const frag = (node) => {
    if (node.t === "set") { const s = add(), e = add(); st[s].ch.push([Uint8Array.from(codes, (c) => node.set[c]), e]); return [s, e]; }
    if (node.t === "bol" || node.t === "eol") { const s = add(), e = add(); st[s][node.t].push(e); return [s, e]; }
    if (node.t === "seq") {
      const s = add(); let e = s;
      for (const n of node.list) { const [a, b] = frag(n); st[e].eps.push(a); e = b; }
      return [s, e];
    }
    if (node.t === "alt") {
      const s = add(), e = add();
      for (const n of node.list) { const [a, b] = frag(n); st[s].eps.push(a); st[b].eps.push(e); }
      return [s, e];
    }
    const s = add(); let e = s;                       // rep: min copies, then optional ones or a loop
    for (let k = 0; k < node.min; k++) { const [a, b] = frag(node.node); st[e].eps.push(a); e = b; }
    const out = add();
    if (node.max === Infinity) { const [a, b] = frag(node.node); st[e].eps.push(a, out); st[b].eps.push(a, out); }
    else { for (let k = node.min; k < node.max; k++) { const [a, b] = frag(node.node); st[e].eps.push(a, out); e = b; } st[e].eps.push(out); }
    return [s, out];
  };
  const [start, final] = frag(ast);
  return { st, start, final };
};

// An upper bound of the backtracking work of RegExp.test on an address that does not match, whatever the address: the
// number of (path, position) pairs over every start position. Addresses that leave the same states reading are kept
// together, each such state at the most paths any of them gives it (following one character per step instead can be
// led away from a slow branch by a busier one); past 32 such groups they are merged, which only loosens the bound.
// Nested repeats such as (\d+)+ and repeated choices that overlap such as (a|\w)* make it explode, chains such as .*.*.*.*
// grow as a power of the length; all are refused, so the check of a found key stays fast.
const backtrackWork = ({ st, start }, A, L) => {
  const n = st.length, out = (s) => [...st[s].eps, ...st[s].bol, ...st[s].eol];
  const indeg = new Int32Array(n), topo = [], ready = [];
  for (let s = 0; s < n; s++) for (const t of out(s)) indeg[t]++;
  for (let s = 0; s < n; s++) if (!indeg[s]) ready.push(s);
  while (ready.length) { const s = ready.pop(); topo.push(s); for (const t of out(s)) if (--indeg[t] === 0) ready.push(t); }
  if (topo.length < n) refuse("Repeating something that can be empty, such as (a*)*, is not supported.");
  // From each state through the empty steps: the paths in all (total) and the paths to each state that reads a character.
  const reads = [], at = new Int32Array(n).fill(-1);
  for (let s = 0; s < n; s++) if (st[s].ch.length) at[s] = reads.push(s) - 1;
  const m = reads.length, total = new Float64Array(n), paths = new Array(n);
  for (let k = n - 1; k >= 0; k--) {
    const s = topo[k], R = new Float64Array(m); total[s] = 1; if (at[s] >= 0) R[at[s]] = 1;
    for (const t of out(s)) { total[s] += total[t]; for (let j = 0; j < m; j++) R[j] += paths[t][j]; }
    paths[s] = R;
  }
  const reach = paths.map((R) => R.reduce((l, v, j) => (v && l.push(j, v), l), [])), to = reads.map((s) => st[s].ch[0][1]);
  const kinds = new Map();   // characters that move the same states give the same paths: one of each kind is enough
  for (let c = 0; c < A; c++) { const adv = []; reads.forEach((s, i) => st[s].ch[0][0][c] && adv.push(i)); const k = adv.join(); if (!kinds.has(k)) kinds.set(k, adv); }
  const fresh = paths[start];
  let groups = [fresh], work = total[start];
  for (let pos = 0; pos < L; pos++) {
    const next = new Map(); let most = 0;
    for (const G of groups) for (const adv of kinds.values()) {
      const U = fresh.slice(); let w = total[start];   // a new attempt starts at every position
      for (const i of adv) if (G[i]) { const t = to[i], R = reach[t]; w += G[i] * total[t]; for (let k = 0; k < R.length; k += 2) U[R[k]] += G[i] * R[k + 1]; }
      if (w > most) most = w;
      let key = ""; for (let j = 0; j < m; j++) if (U[j]) key += j + ",";
      const W = next.get(key); if (!W) next.set(key, U); else for (let j = 0; j < m; j++) if (U[j] > W[j]) W[j] = U[j];
    }
    groups = [...next.values()];
    if (groups.length > 32) groups = [groups.reduce((M, W) => M.map((v, j) => Math.max(v, W[j])))];
    work += most;
    if (!(work <= WORK_LIMIT)) return Infinity;
  }
  return work;
};

// Subset construction for "the pattern matches somewhere": a new attempt joins at every position, and once the final
// state is reached without needing $, the answer is yes whatever follows (state 0, accepting, absorbing).
const determinize = ({ st, start, final }, A) => {
  let steps = 0;
  const closure = (seeds, atStart, atEnd) => {
    const seen = new Set(), stack = [];
    const push = (s) => { if (!seen.has(s)) { seen.add(s); stack.push(s); } };
    seeds.forEach(push);
    while (stack.length) {
      const x = st[stack.pop()]; steps++;
      x.eps.forEach(push); if (atStart) x.bol.forEach(push); if (atEnd) x.eol.forEach(push);
    }
    if (steps > MAX_COMPILE_STEPS) refuse("This pattern is too complex to search for.");
    return [...seen].sort((a, b) => a - b);
  };
  const sets = [null], ids = new Map(), trans = [new Int32Array(A)], accept = [1], queue = [];
  const intern = (set) => {
    if (set.includes(final)) return 0;
    const key = set.join(",");
    let q = ids.get(key);
    if (q === undefined) {
      if (sets.length > MAX_DFA) refuse("This pattern needs too many states to search for.");
      q = sets.length; sets.push(set); ids.set(key, q); trans.push(new Int32Array(A));
      accept.push(closure(set, false, true).includes(final) ? 1 : 0); queue.push(q);
    }
    return q;
  };
  const q0 = intern(closure([start], true, false));
  for (let h = 0; h < queue.length; h++) {
    const q = queue[h], set = sets[q];
    for (let c = 0; c < A; c++) {
      const moved = [start];
      for (const s of set) for (const [mask, to] of st[s].ch) if (mask[c]) moved.push(to);
      trans[q][c] = intern(closure(moved, false, false));
    }
  }
  return { start: q0, trans, accept };
};

// The states reachable from `start` over the address alphabet (the compiler's first A characters), merged where they
// behave alike (Moore), with characters that behave alike sharing one symbol.
const minimize = (type, dfa, start, A) => {
  const idx = new Map([[start, 0]]), order = [start];
  for (let h = 0; h < order.length; h++) {
    for (let c = 0; c < A; c++) { const t = dfa.trans[order[h]][c]; if (!idx.has(t)) { idx.set(t, order.length); order.push(t); } }
  }
  const n = order.length, tr = order.map((q) => Int32Array.from({ length: A }, (_, c) => idx.get(dfa.trans[q][c])));
  let block = Int32Array.from(order, (q) => dfa.accept[q]), count = new Set(block).size;
  for (;;) {
    const ids = new Map(), nb = new Int32Array(n);
    for (let q = 0; q < n; q++) {
      let key = String(block[q]); for (let c = 0; c < A; c++) key += "," + block[tr[q][c]];
      let id = ids.get(key); if (id === undefined) { id = ids.size; ids.set(key, id); }
      nb[q] = id;
    }
    block = nb;
    if (ids.size === count) break;
    count = ids.size;
  }
  if (count > MAX_STATES) refuse(`This pattern needs ${count} states; the search handles at most ${MAX_STATES}. Try a shorter or simpler one.`);
  const rep = new Int32Array(count).fill(-1);
  for (let q = 0; q < n; q++) if (rep[block[q]] < 0) rep[block[q]] = q;
  const colKey = (c) => Array.from(rep, (q) => block[tr[q][c]]).join(","), classOf = new Map(), cls = new Uint8Array(A), first = [];
  for (let c = 0; c < A; c++) { const k = colKey(c); if (!classOf.has(k)) { classOf.set(k, classOf.size); first.push(c); } cls[c] = classOf.get(k); }
  const nsym = first.length, next = new Uint8Array(count * nsym), accept = new Uint8Array(count);
  for (let b = 0; b < count; b++) {
    accept[b] = dfa.accept[order[rep[b]]];
    for (let k = 0; k < nsym; k++) next[b * nsym + k] = block[tr[rep[b]][first[k]]];
  }
  return machine(type, false, cls, nsym, count, block[0], next, accept);
};

// { machine } or { error } for a regexp on whole addresses of `type`. A bc1q address has one case, so there case is
// always ignored.
export const compileRegexp = (source, { type = "p2pkh", ignoreCase = false } = {}) => {
  try {
    if (typeof source !== "string" || !source) refuse("Enter a regular expression.");
    if (source.length > MAX_REGEXP_CHARS) refuse(`A regular expression can have at most ${MAX_REGEXP_CHARS} characters.`);
    if (!/^[\x20-\x7e]*$/.test(source)) refuse("Use only plain (ASCII) characters in the regular expression.");
    const fold = ignoreCase || type === "p2wpkh";
    try { new RegExp(source, fold ? "iu" : "u"); } catch (e) { refuse(`Not a valid regular expression: ${String(e.message).replace(/^Invalid regular expression: /, "")}`); }
    const fixed = FIXED_START[type], chars = ALPHABET[type] + [...new Set(fixed)].filter((ch) => !ALPHABET[type].includes(ch)).join("");
    const nfa = buildNfa(parse(source, fold), chars);
    if (backtrackWork(nfa, chars.length, ADDRESS_CHARS[type]) > WORK_LIMIT) refuse("This pattern would be too slow to check: avoid repeats inside repeats, such as (\\d+)+, repeated choices that overlap, such as (a|\\w)*, and chains such as .*.*.*.");
    const dfa = determinize(nfa, chars.length);
    let q = dfa.start;
    for (const ch of fixed) q = dfa.trans[q][chars.indexOf(ch)];
    return { machine: minimize(type, dfa, q, ALPHABET[type].length) };
  } catch (e) {
    if (e instanceof PatternError) return { error: e.message };
    throw e;
  }
};
