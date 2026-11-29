// Pollard's kangaroo for a public key whose private key lies in a known range [start, end] (parallel version with
// distinguished points, van Oorschot-Wiener). This file is the REFERENCE: exact BigInt maths, the rules every
// implementation must share (jump table, jump choice, distinguished-point test, collision maths), the distinguished-
// point store that finds the key, and a slow solver for small ranges used by the tests. The CUDA worker implements the
// same walk fast; its distinguished points are checked here.
//
//   tame kangaroo: point T = s*G, it knows its absolute scalar s (starts at start + random in [0, w)).
//   wild kangaroo: point W = Q + e*G, it knows e (starts at random in [0, w/2)).
//   step: i = x mod K; T += J[i] (s += jump[i]); likewise for wild (e += jump[i]). J[i] = jump[i]*G.
//   distinguished point: ((x >> 32) & (2^dp - 1)) == 0. Its (x, type, distance) is stored.
//   collision: a tame and a wild DP with the same x mean T = W or T = -W, so
//              k = s - e   or   k = -s - e   (mod n); the candidate whose k*G == Q is the key.
// Same-type collisions (two tame or two wild kangaroos merging) find nothing; the walker re-seeds that kangaroo.
import { N, P, mod, pointAdd, scalarMul } from "./reference/secp.js";

export const K_JUMPS = 32;
export const DP_SHIFT = 32n;   // distinguished-point bits start at bit 32 of x (bits 0-4 choose the jump)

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

// The walk's parameters for a range. Everything that decides where a kangaroo goes is here and must not change during a
// search, or stored distinguished points stop matching (the store records `paramsId`).
//   kangaroos: the nominal herd size (all GPUs together); the mean jump is set for it: m = kangaroos * sqrt(w) / 4.
//   dpBits:    chosen so a kangaroo walks far less than the expected total before its first DP (overhead << sqrt(w)).
export const kangarooParams = ({ start, end, kangaroos = 1 << 17, dpBits } = {}) => {
  const w = end - start + 1n;
  if (w < 16n) throw new Error("range too small for kangaroo");
  const sqrtW = bigSqrt(w);
  const log2 = (x) => x.toString(2).length - 1;
  let mean = (BigInt(kangaroos) * sqrtW) / 4n;
  if (mean < 1n) mean = 1n;
  if (mean > w / 4n) mean = w / 4n > 0n ? w / 4n : 1n;
  const jumps = randomJumps(mean);
  // capped at 32: at ~2.5e8 jumps/s that is a few DPs a minute (visible progress, ~150 MB a year of store)
  const dp = dpBits !== undefined ? dpBits : Math.max(0, Math.min(32, log2(sqrtW) - log2(BigInt(kangaroos)) - 3));
  const id = `k${K_JUMPS}-m${mean.toString(16)}-dp${dp}-n${kangaroos}`;
  return { start, end, w, sqrtW, kangaroos, mean, jumps, dpBits: dp, paramsId: id, expectedJumps: 2n * sqrtW };
};

// 32 jump sizes, pseudo-random in [1, 2*mean] (mean ~ mean), from a fixed seed so every implementation and every
// session derives the same table. NOT evenly spaced: evenly spaced sizes (i*c) all leave a residue of at most 1 modulo
// c, so every kangaroo stays in its own residue class and walks almost never meet (found the hard way on #75).
const splitmix = (state) => {
  let z = (state.s = (state.s + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn);
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
  return z ^ (z >> 31n);
};
export const randomJumps = (mean) => {
  const st = { s: 0x6b616e6761726f6fn }, top = 2n * mean;   // seed: "kangaroo"
  return Array.from({ length: K_JUMPS }, () => {
    const r = (splitmix(st) << 64n) | splitmix(st);   // 128 random bits (jumps stay below 2^128)
    return 1n + (r % top);
  });
};

export const bigSqrt = (n) => {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
};

export const jumpPoints = (params) => params.jumps.map((j) => scalarMul(j));
export const jumpIndex = (x) => Number(x & BigInt(K_JUMPS - 1));
export const isDistinguished = (x, dpBits) => ((x >> DP_SHIFT) & ((1n << BigInt(dpBits)) - 1n)) === 0n;

const ptEq = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];
// k such that k*G == Q from a tame scalar s and a wild distance e that met on the same x (checks both signs)
export const resolveCollision = (s, e, Q) => {
  for (const k of [mod(s - e, N), mod(-s - e, N)]) {
    if (k !== 0n && ptEq(scalarMul(k), Q)) return k;
  }
  return null;
};

// The distinguished-point store. Keys on the full x (hex). add() returns { key } when a tame and a wild DP meet and the
// key checks out, { same: true } for a same-type merge (that kangaroo should be re-seeded), or null.
export class DpStore {
  constructor({ Q, paramsId }) { this.Q = Q; this.paramsId = paramsId; this.map = new Map(); this.tame = 0; this.wild = 0; }
  get size() { return this.map.size; }
  add({ x, type, dist }) {
    const kx = typeof x === "bigint" ? x.toString(16) : String(x).toLowerCase().replace(/^0x/, "").replace(/^0+(?=.)/, "");
    const d = typeof dist === "bigint" ? dist : BigInt("0x" + String(dist).replace(/^0x/, ""));
    const prev = this.map.get(kx);
    if (!prev) { this.map.set(kx, { type, dist: d }); type === "tame" ? this.tame++ : this.wild++; return null; }
    if (prev.type === type) return { same: true };
    const s = type === "tame" ? d : prev.dist, e = type === "tame" ? prev.dist : d;
    const key = resolveCollision(s, e, this.Q);
    return key ? { key } : null;
  }
}

// Slow, exact solver for small ranges (tests, and the self-check of the store). rng(lo, hi) -> BigInt in [lo, hi).
export const solveReference = ({ Q, start, end, herd = 8, dpBits, maxJumps = 1n << 26n, rng }) => {
  const params = kangarooParams({ start, end, kangaroos: herd, dpBits });
  const J = jumpPoints(params), store = new DpStore({ Q, paramsId: params.paramsId });
  const kang = [];
  const seed = (i) => {
    const tame = i % 2 === 0;
    const d = tame ? start + rng(0n, params.w) : rng(0n, params.w / 2n > 0n ? params.w / 2n : 1n);
    const pt = tame ? scalarMul(d) : (d === 0n ? Q : pointAdd(Q, scalarMul(d)));
    kang[i] = { tame, d, pt };
  };
  for (let i = 0; i < herd; i++) seed(i);
  let jumps = 0n;
  while (jumps < maxJumps) {
    for (let i = 0; i < herd; i++) {
      const k = kang[i];
      if (!k.pt) { seed(i); continue; }   // point at infinity (vanishingly rare): start that kangaroo again
      const j = jumpIndex(k.pt[0]);
      k.pt = pointAdd(k.pt, J[j]); k.d += params.jumps[j]; jumps++;
      if (k.pt && isDistinguished(k.pt[0], params.dpBits)) {
        const r = store.add({ x: k.pt[0], type: k.tame ? "tame" : "wild", dist: k.d });
        if (r && r.key) return { key: r.key, jumps, dps: store.size, params };
        if (r && r.same) seed(i);
      }
    }
  }
  return { key: null, jumps, dps: store.size, params };
};
