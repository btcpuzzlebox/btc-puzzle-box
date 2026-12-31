// Pollard's kangaroo for a public key whose private key lies in a known range [start, end]: parallel walks with
// distinguished points, using the negation map (a point and its mirror -P count as one, so the range is searched
// folded in half). This file is the REFERENCE: exact BigInt maths, the rules every implementation must share (jump
// tables, jump choice, loop escapes, distinguished-point test, collision maths), the distinguished-point store that finds
// the key, and a slow solver for small ranges used by the tests. The CUDA and Vulkan workers implement the same walk fast
// (native/src/kangaroo.h, native/vulkan/kstep.comp) and must agree with walkStep() step for step: kangaroos of different
// engines only meet if they follow the same rules (tests/kangaroo-worker.test.mjs traces the CPU worker against it).
//
// The search is centred: H = start + floor(w/2), Q' = Q - H*G, so the unknown k' = k - H lies in [-w/2, w/2).
//   tame kangaroo (even index): point d*G,       d starts uniform in [0, ceil(w/8)).
//   wild kangaroo (odd index):  point Q' + d*G,  d starts uniform in [-floor(w/2), w - floor(w/2)).
//   d is a signed distance. These start spreads were chosen by simulation (an abstract model of this exact walk, over
//   2^36..2^44 ranges): about 1.3 sqrt(w) jumps on average without DP overhead, ~1.4 with this file's DP-bit rule, against
//   2.4 sqrt(w) for the classic tame/wild walk this replaced (version 1 of the parameters).
//
// A step from P = (x, y): i = x mod 512, s = -1 if y is odd else +1, P += s*J[i], d += s*jump[i]. -P = (x, -y) has the
// other parity, so it moves to exactly -(P + s*J[i]): a walk and its mirror stay mirrors, and the walk is a function of
// the pair {P, -P}. The price is short loops, which every implementation escapes the same way, with kangaroo state that
// depends only on the walk itself (so two kangaroos that met keep walking together):
//   * 2-cycles (P -> P' -> P, about one jump in 1,024): after a plain jump P -> P', if P' would jump straight back
//     (same index, opposite sign) and lo64(x') < lo64(x), the next jump uses table 2 instead of table 1. So both
//     points of the pair leave from the one with the smaller x, however the kangaroo came in.
//   * longer loops (rare: ~1 in 2^18 jumps): every 64 steps the low 64 bits of x are saved; meeting them again after
//     3..64 steps means a loop of that length. One more lap finds the loop's smallest lo64(x), and from that point the
//     kangaroo takes one table-3 jump. If it lands back in a loop within 64 steps of such an escape it is "stuck" and is
//     started again elsewhere. If the smallest point is not met within one more lap (no real loop), the hunt is dropped.
// distinguished point: ((x >> 32) & (2^dp - 1)) == 0. Its (x, type, distance) is stored.
// collision: two DPs with the same x mean a1*Q' + d1*G = +-(a2*Q' + d2*G) (a = 1 for wild, 0 for tame), so
//   (a1 -+ a2) k' = +-d2 - d1 (mod n): tame/wild gives k' = +-d1 - d2 style keys, and two WILD kangaroos on mirrored
//   points give 2k' = -(d1 + d2). Every candidate is checked (k*G == Q) before it counts.
import { N, P, Gx, Gy, mod, modInv, pointAdd, scalarMul } from "./reference/secp.js";

export const VERSION = 2;
export const K_JUMPS = 512;
export const DP_SHIFT = 32n;   // distinguished-point bits start at bit 32 of x (bits 0-8 choose the jump)
export const LOOP_WINDOW = 64;
const M64 = (1n << 64n) - 1n;

// compressed public key (33 bytes hex) -> [x, y]
export const decompressPubkey = (hex) => {
  if (!/^0[23][0-9a-f]{64}$/i.test(hex)) throw new Error("not a compressed public key");
  const x = BigInt("0x" + hex.slice(2));
  if (x >= P) throw new Error("x out of range");
  const c = mod(x * x * x + 7n);
  let y = 1n, b = c, e = (P + 1n) / 4n;   // P % 4 == 3: sqrt = c^((P+1)/4)
  while (e > 0n) { if (e & 1n) y = mod(y * b); b = mod(b * b); e >>= 1n; }
  if (mod(y * y) !== c) throw new Error("not a point on the curve");
  if ((y & 1n) !== BigInt(parseInt(hex.slice(0, 2), 16) & 1)) y = P - y;
  return [x, y];
};

// floor(sqrt(n)) by Newton's method, from a power of two above it. Not seeded from Math.sqrt: a double keeps 53 bits, so
// on #160 that seed was off by about 10^8, and walking it back one step at a time froze the page for seconds.
export const bigSqrt = (n) => {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length >> 1) + 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
};

// 512 jump sizes in [1, 2*mean], pseudo-random from a fixed seed per table, so every implementation and every session
// derives the same tables. NOT evenly spaced: evenly spaced sizes (i*c) leave every kangaroo in its own residue class
// modulo c and walks almost never meet (found the hard way on #75, with the first walk).
const splitmix = (state) => {
  let z = (state.s = (state.s + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn);
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
  return z ^ (z >> 31n);
};
export const randomJumps = (mean, seed) => {
  const st = { s: seed }, top = 2n * mean;
  return Array.from({ length: K_JUMPS }, () => {
    const r = (splitmix(st) << 64n) | splitmix(st);   // 128 random bits (jumps stay below 2^128)
    return 1n + (r % top);
  });
};
const SEEDS = [0x6b616e6761726f31n, 0x6b616e6761726f32n, 0x6b616e6761726f33n];   // "kangaro1", "kangaro2", "kangaro3"

// The walk's parameters for a range. Everything that decides where a kangaroo goes is here and must not change during a
// search, or stored distinguished points stop matching (the store records `paramsId`).
//   kangaroos: the herd size (all GPUs together); it sets the DP bits only.
//   dpBits:    chosen so a kangaroo makes ~8 DPs over the expected work (DP overhead small next to sqrt(w)), capped at 32.
// Table 1 has mean jump 4*sqrt(w) (the walk wanders, it does not drift, so the size barely matters: 1x and 16x measured
// the same); tables 2 and 3 (the loop escapes) have means 2x and 4x that. All jumps stay below 2^128 for w < 2^160.
export const kangarooParams = ({ start, end, kangaroos = 1 << 17, dpBits } = {}) => {
  const w = end - start + 1n;
  if (w < 16n) throw new Error("range too small for kangaroo");
  const sqrtW = bigSqrt(w);
  const log2 = (x) => x.toString(2).length - 1;
  const mean = 4n * sqrtW;
  const jumps = [randomJumps(mean, SEEDS[0]), randomJumps(2n * mean, SEEDS[1]), randomJumps(4n * mean, SEEDS[2])];
  const dp = dpBits !== undefined ? dpBits : Math.max(0, Math.min(32, log2(sqrtW) - log2(BigInt(kangaroos)) - 3));
  const centre = start + w / 2n;
  const id = `v2-k${K_JUMPS}-m${mean.toString(16)}-dp${dp}-n${kangaroos}`;
  return { version: VERSION, start, end, w, sqrtW, centre, kangaroos, mean, jumps, dpBits: dp, paramsId: id,
           expectedJumps: (14n * sqrtW) / 10n };
};

// Q' = Q - centre*G (null if Q is centre*G itself: then the key is the centre)
export const centredPoint = (Q, centre) => { const C = scalarMul(centre); return pointAdd(Q, C && [C[0], mod(-C[1])]); };
// where a kangaroo starts: d for kangaroo `index`, from rng(lo, hi) -> BigInt in [lo, hi)
export const startDistance = (index, w, rng) => ((index & 1) === 0 ? rng(0n, (w + 7n) / 8n) : rng(-(w / 2n), w - w / 2n));
// the point of a kangaroo: tame d*G, wild Q' + d*G (d signed; null for the point at infinity)
export const kangarooPoint = (wild, d, Qc) => { const D = d === 0n ? null : scalarMul(d); return wild ? pointAdd(Qc, D) : D; };

export const jumpIndex = (x) => Number(x & BigInt(K_JUMPS - 1));
export const isDistinguished = (x, dpBits) => ((x >> DP_SHIFT) & ((1n << BigInt(dpBits)) - 1n)) === 0n;

// Kangaroo walk state besides the point and distance (the GPU packs it in one 32-bit word and a 64-bit slot).
export const initialState = () => ({ flag2: false, mode: 0, cnt: 0, mcnt: 0, since: 255, slot: M64 });
export const packState = (s) => ((s.flag2 ? 1 : 0) | (s.mode << 1) | (s.cnt << 3) | (s.mcnt << 10) | (s.since << 17)) >>> 0;
export const unpackState = (v, slot) => ({ flag2: (v & 1) !== 0, mode: (v >>> 1) & 3, cnt: (v >>> 3) & 127, mcnt: (v >>> 10) & 127, since: (v >>> 17) & 255, slot });

// The jump points J[t][i] = jumps[t][i]*G, computed when first used (scalar multiplication is slow in BigInt).
export const jumpTable = (params) => {
  const cache = new Map();
  return (t, i) => { const k = t * K_JUMPS + i; let p = cache.get(k); if (!p) { p = scalarMul(params.jumps[t][i]); cache.set(k, p); } return p; };
};

// One step of one kangaroo: { pt, d, st } -> the same, updated in place. Returns { stuck } (true: start it again).
// The order of the state updates is the contract with kangaroo.h and kstep.comp.
export const walkStep = (k, params, J) => {
  const [x, y] = k.pt, st = k.st, lo = x & M64;
  const i = jumpIndex(x), neg = (y & 1n) === 1n;
  let t = 0;
  if (st.mode === 2 && lo === st.slot) { t = 2; st.mode = 0; st.cnt = 0; st.since = 0; }   // escape a loop at its smallest point
  else if (st.flag2) t = 1;                                                                // leave a 2-cycle
  const jp = J(t, i), jump = params.jumps[t][i];
  const next = pointAdd(k.pt, neg ? [jp[0], mod(-jp[1])] : jp);
  k.d += neg ? -jump : jump;
  if (!next) return { stuck: true };   // the point at infinity (practically never): start again
  const lo2 = next[0] & M64, i2 = jumpIndex(next[0]), neg2 = (next[1] & 1n) === 1n;
  st.flag2 = t === 0 && i2 === i && neg2 !== neg && lo2 < lo;
  k.pt = next;
  if (st.since < 255) st.since++;
  let stuck = false;
  if (st.mode === 0) {
    st.cnt++;
    if (lo2 === st.slot && st.cnt >= 3) {
      if (st.since <= LOOP_WINDOW) { stuck = true; st.cnt = 0; st.slot = lo2; }
      else { st.mode = 1; st.mcnt = st.cnt; st.slot = lo2; }
    } else if (st.cnt >= LOOP_WINDOW) { st.slot = lo2; st.cnt = 0; }
  } else if (st.mode === 1) {
    if (lo2 < st.slot) st.slot = lo2;
    if (--st.mcnt === 0) { st.mode = 2; st.mcnt = st.cnt; }
  } else if (st.mode === 2) {
    if (--st.mcnt === 0) { st.mode = 0; st.cnt = 0; st.slot = lo2; }
  }
  return { stuck };
};

const ptEq = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];
const INV2 = modInv(2n, N);
// The key from two DPs on the same x (types 'tame' | 'wild', signed distances), or null. Every candidate is checked.
export const resolveCollision = (a, b, Q, centre) => {
  const a1 = a.type === "wild" ? 1n : 0n, a2 = b.type === "wild" ? 1n : 0n;
  for (const sg of [1n, -1n]) {            // a1 k' + d1 = sg (a2 k' + d2)
    const A = a1 - sg * a2, B = sg * b.dist - a.dist;
    if (A === 0n) continue;
    const kc = A === 1n ? B : A === -1n ? -B : A === 2n ? B * INV2 : -B * INV2;
    const k = mod(kc + centre, N);
    if (k !== 0n && ptEq(scalarMul(k), Q)) return k;
  }
  return null;
};

// The distinguished-point store (in memory; electron/dp-store.js is the on-disk one with the same answers). Keys on the
// full x. add() returns { key } when a collision gives the key, { same: true } when two kangaroos met without telling
// anything (both tame, or wild on the same side: the kangaroo is re-seeded), or null for a new point.
export class DpStore {
  constructor({ Q, centre, paramsId }) { this.Q = Q; this.centre = centre; this.paramsId = paramsId; this.map = new Map(); this.tame = 0; this.wild = 0; }
  get size() { return this.map.size; }
  add({ x, type, dist }) {
    const kx = typeof x === "bigint" ? x.toString(16) : String(x).toLowerCase().replace(/^0x/, "").replace(/^0+(?=.)/, "");
    const d = typeof dist === "bigint" ? dist : parseDistance(dist);
    const prev = this.map.get(kx);
    if (!prev) { this.map.set(kx, { type, dist: d }); type === "tame" ? this.tame++ : this.wild++; return null; }
    const key = resolveCollision(prev, { type, dist: d }, this.Q, this.centre);
    return key ? { key } : { same: true };
  }
}
// a distance as the workers print it: 64 hex digits, two's complement over 256 bits
export const parseDistance = (h) => { const v = BigInt("0x" + String(h).replace(/^0x/, "")); return v >= 1n << 255n ? v - (1n << 256n) : v; };

// Slow, exact solver for small ranges (tests, and the self-check of the store). rng(lo, hi) -> BigInt in [lo, hi).
export const solveReference = ({ Q, start, end, herd = 8, dpBits, maxJumps = 1n << 26n, rng }) => {
  const params = kangarooParams({ start, end, kangaroos: herd, dpBits });
  const Qc = centredPoint(Q, params.centre);
  if (!Qc) return { key: params.centre, jumps: 0n, dps: 0, params };
  const J = jumpTable(params), store = new DpStore({ Q, centre: params.centre, paramsId: params.paramsId });
  const kang = [];
  const seed = (i) => {
    for (;;) {
      const d = startDistance(i, params.w, rng), pt = kangarooPoint((i & 1) === 1, d, Qc);
      if (pt) { kang[i] = { pt, d, st: initialState() }; return; }
    }
  };
  for (let i = 0; i < herd; i++) seed(i);
  let jumps = 0n;
  while (jumps < maxJumps) {
    for (let i = 0; i < herd; i++) {
      const k = kang[i];
      const r = walkStep(k, params, J); jumps++;
      if (r.stuck) { seed(i); continue; }
      if (isDistinguished(k.pt[0], params.dpBits)) {
        const res = store.add({ x: k.pt[0], type: i & 1 ? "wild" : "tame", dist: k.d });
        if (res && res.key) return { key: res.key, jumps, dps: store.size, params };
        if (res && res.same) seed(i);
      }
    }
  }
  return { key: null, jumps, dps: store.size, params };
};

export { Gx, Gy };
