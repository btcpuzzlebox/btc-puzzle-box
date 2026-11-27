// The search algorithm, ported from the WebGPU kernel (app/src/shaders/search.js):
//   * every thread owns a contiguous span of S = BATCH_KEYS * nb consecutive keys;
//   * keys are processed in batches of BATCH_KEYS = 2*H+1 around a "centre" point P_c:
//       P_c + k*G and P_c - k*G for k = 1..H, plus P_c itself;
//   * the H+1 divisors (kG.x - P_c.x) are inverted together (Montgomery's trick: ONE field inversion
//     per batch), giving every affine sum with 1 mul + 1 sqr (+1 mul for y, which only the parity needs);
//   * the next centre is P_c + BATCH_KEYS*G, using the last table entry.
// Preconditions (enforced by the host): every centre key is > 2^48, so no table multiple can equal
// +/- a centre and no divisor is ever zero; thread count <= 2^OFF_BITS.
#pragma once
#include "fe.h"

#ifndef BATCH_HALF
#define BATCH_HALF 128
#endif
#define BATCH_KEYS (2 * BATCH_HALF + 1)
#define KG_ENTRIES (BATCH_HALF + 1)   // entries 0..H-1 = (i+1)G ; entry H = BATCH_KEYS*G (the centre step)
#define MAX_HITS 16
#define OFF_BITS 22
#ifndef KP_BLOCK
#define KP_BLOCK 128
#endif

struct SearchConsts {
  fe kg_x[KG_ENTRIES], kg_y[KG_ENTRIES];
  fe off_x[OFF_BITS], off_y[OFF_BITS];   // (2^b * S) * G, used to place thread t's start point
  u32 target[5];                          // hash160, little-endian words
  // vanity mode only (never read by the puzzle kernel):
  u32 plo[5], phi[5];                     // prefix window on hash160, as big-endian words (word 0 most significant)
  u32 has_suffix, pad_;
  u64 suf_mod, suf_res;                   // address suffix: payload mod 58^k == residue
};
struct HitRec { u32 tid; u32 pad; u64 off; };   // off = key offset inside the thread's span

KP_CONST SearchConsts c_consts;

#ifdef __CUDACC__
#define kp_atomic_add(p, v) atomicAdd((p), (v))
#else
#define kp_atomic_add(p, v) ((*(p))++)
#endif

// Vanity predicate, shared by the GPU kernel and the CPU verification so they cannot disagree.
//   mode 1: hash160 inside [plo, phi] (address prefix), and if has_suffix also the suffix test (rare, so cheap);
//   mode 2: suffix test only (costs a double SHA-256 per key).
KP_HD KP_INLINE bool vanity_match(const SearchConsts& c, int mode, const u32 h[5]) {
  if (mode == 1) {
    u32 b[5];
    for (int i = 0; i < 5; i++) b[i] = kp_bswap(h[i]);
    for (int i = 0; i < 5; i++) { if (b[i] < c.plo[i]) return false; if (b[i] > c.plo[i]) break; }
    for (int i = 0; i < 5; i++) { if (b[i] > c.phi[i]) return false; if (b[i] < c.phi[i]) break; }
    if (!c.has_suffix) return true;
  }
  return payload_mod(h, payload_checksum(h), c.suf_mod) == c.suf_res;
}

// MODE 0: exact hash160 (the puzzle search; this path is byte-for-byte what it always was).
// MODE 1/2: vanity address search, see vanity_match.
template <int MODE>
KP_DEV KP_INLINE void check_key(u32 ltid, u64 off, const fe& x, const fe& y, HitRec* hits, u32* hit_count) {
  u32 h[5];
  hash160_pub(2u + (u32)(y.v[0] & 1u), x, h);
  bool match;
  if (MODE == 0) match = h[0] == c_consts.target[0] && h[1] == c_consts.target[1] && h[2] == c_consts.target[2] &&
                         h[3] == c_consts.target[3] && h[4] == c_consts.target[4];
  else match = vanity_match(c_consts, MODE, h);
  if (match) {
    u32 i = kp_atomic_add(hit_count, 1u);
    if (i < MAX_HITS) { hits[i].tid = ltid; hits[i].pad = 0; hits[i].off = off; }
  }
}

// Place a thread's first centre: base + ltid*S*G, via the binary-weighted offset table. `tid` indexes the
// state arrays; the LOGICAL thread id is ltid = tid + tid_base (tid_base is 0 in production; the self-test
// uses it to exercise the highest thread ids with only a few thousand threads).
KP_DEV void init_thread(u32 tid, u32 tid_base, const aff& base, fe* sx, fe* sy) {
  const u32 ltid = tid + tid_base;
  jac r = jac_from_aff(base.x, base.y);
  for (int b = 0; b < OFF_BITS; b++)
    if ((ltid >> b) & 1u) r = jac_add_aff(r, c_consts.off_x[b], c_consts.off_y[b]);
  aff a;
  if (!jac_to_aff(r, &a)) { a.x = fe_zero(); a.y = fe_zero(); }   // host treats x==0 as "init failed"
  sx[tid] = a.x; sy[tid] = a.y;
}

// Process `nbatches` batches starting at batch index `batch0`. The centre of batch j sits at
// span offset H + j*BATCH_KEYS, so a batch covers offsets [j*BATCH_KEYS, (j+1)*BATCH_KEYS).
template <int MODE>
KP_DEV void search_thread(u32 tid, u32 tid_base, u64 batch0, u32 nbatches, fe* sx, fe* sy, HitRec* hits, u32* hit_count) {
  const u32 ltid = tid + tid_base;
  fe px = sx[tid], py = sy[tid];
  fe A[KG_ENTRIES];
  for (u32 b = 0; b < nbatches; b++) {
    const u64 c = (u64)BATCH_HALF + (batch0 + b) * (u64)BATCH_KEYS;   // centre offset in the span

    // Forward pass: running products of the divisors dx_i = kg_x[i] - px.
    A[0] = fe_sub(c_consts.kg_x[0], px);
    for (int i = 1; i < KG_ENTRIES; i++) A[i] = fe_mul(A[i - 1], fe_sub(c_consts.kg_x[i], px));
    // One inversion, then walk back to individual inverses.
    fe u = fe_inv(A[KG_ENTRIES - 1]);
    for (int i = KG_ENTRIES - 1; i > 0; i--) {
      fe dxi = fe_sub(c_consts.kg_x[i], px);
      fe inv_i = fe_mul(u, A[i - 1]);
      u = fe_mul(u, dxi);
      A[i] = inv_i;
    }
    A[0] = u;

    check_key<MODE>(ltid, c, px, py, hits, hit_count);   // the centre itself
    for (int i = 0; i < BATCH_HALF; i++) {
      const fe inv = A[i];
      const fe gx = c_consts.kg_x[i], gy = c_consts.kg_y[i];
      const fe sum_x = fe_add(px, gx);
      // P + (i+1)G
      fe lam = fe_mul(fe_sub(gy, py), inv);
      fe x3 = fe_sub(fe_sqr(lam), sum_x);
      fe y3 = fe_sub(fe_mul(lam, fe_sub(px, x3)), py);
      check_key<MODE>(ltid, c + 1 + (u64)i, x3, y3, hits, hit_count);
      // P - (i+1)G  (negated y of the table point)
      lam = fe_mul(fe_sub(fe_neg(gy), py), inv);
      x3 = fe_sub(fe_sqr(lam), sum_x);
      y3 = fe_sub(fe_mul(lam, fe_sub(px, x3)), py);
      check_key<MODE>(ltid, c - 1 - (u64)i, x3, y3, hits, hit_count);
    }

    // Advance the centre by BATCH_KEYS*G (table entry H, inverse already in A[H]).
    const fe gx = c_consts.kg_x[BATCH_HALF], gy = c_consts.kg_y[BATCH_HALF];
    fe lam = fe_mul(fe_sub(gy, py), A[BATCH_HALF]);
    fe nx = fe_sub(fe_sqr(lam), fe_add(px, gx));
    fe ny = fe_sub(fe_mul(lam, fe_sub(px, nx)), py);
    px = nx; py = ny;
  }
  sx[tid] = px; sy[tid] = py;
}

#ifdef __CUDACC__
__global__ void __launch_bounds__(KP_BLOCK) k_init(u32 n, u32 tid_base, aff base, fe* sx, fe* sy) {
  u32 tid = blockIdx.x * blockDim.x + threadIdx.x;
  if (tid < n) init_thread(tid, tid_base, base, sx, sy);
}
template <int MODE>
__global__ void __launch_bounds__(KP_BLOCK) k_search(u32 n, u32 tid_base, u64 batch0, u32 nb, fe* sx, fe* sy, HitRec* hits, u32* cnt) {
  u32 tid = blockIdx.x * blockDim.x + threadIdx.x;
  if (tid < n) search_thread<MODE>(tid, tid_base, batch0, nb, sx, sy, hits, cnt);
}
#endif
