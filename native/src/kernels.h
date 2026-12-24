// The search algorithm, ported from the WebGPU kernel (app/src/shaders/search.js):
//   * every thread owns a contiguous span of S = BATCH_KEYS * nb consecutive keys;
//   * keys are processed in batches of BATCH_KEYS = 2*H+1 around a "centre" point P_c:
//       P_c + k*G and P_c - k*G for k = 1..H, plus P_c itself;
//   * the H+1 divisors (kG.x - P_c.x) are inverted together (Montgomery's trick: ONE field inversion
//     per batch), giving every affine sum with 1 mul + 1 sqr (+1 mul for y, which only the parity needs);
//   * the next centre is P_c + BATCH_KEYS*G, using the last table entry.
// Preconditions (enforced by the host): every centre key exceeds 2^16, far above the batch table's multiples
// (at most BATCH_KEYS), so no table multiple can equal +/- a centre and no divisor is ever zero; thread count <= 2^OFF_BITS.
// (The offset-table additions that place each thread use complete point addition, so equal/opposite points are exact.)
#pragma once
#include "fe.h"

#ifndef BATCH_HALF
#define BATCH_HALF 128
#endif
#define BATCH_KEYS (2 * BATCH_HALF + 1)
#define KG_ENTRIES (BATCH_HALF + 1)   // entries 0..H-1 = (i+1)G ; entry H = BATCH_KEYS*G (the centre step)
#define MAX_HITS 16
#define MAX_WIN 32     // vanity: prefix windows (case-insensitive prefixes need several)
#define MAX_RES 64     // vanity: accepted suffix remainders (case-insensitive suffixes need several)
#define MAX_LIN 60     // vanity, bech32: parity rows of a suffix (5 per character, so up to 12 characters)
#define OFF_BITS 22
#ifndef KP_BLOCK
#define KP_BLOCK 128
#endif
// A/B switches for the puzzle scan, each on unless built with =0 (make EARLY_REJECT=0 FUSED_INV=0 CLOSEST=0):
//   KP_EARLY_REJECT  the hash compare stops at a word-2 mismatch (hash160_pub_match in fe.h)
//   KP_CLOSEST       the closest call: MODE 0 hashes every key fully (no word-2 early stop) and reports the key whose hash160
//                    shares the most leading bits with the target (see check_key). Overrides KP_EARLY_REJECT in MODE 0.
//   KP_FUSED_INV     the backward walk of the batch inversion and the key loop are one pass (A holds only the prefix products)
#ifndef KP_EARLY_REJECT
#define KP_EARLY_REJECT 1
#endif
#ifndef KP_CLOSEST
#define KP_CLOSEST 1
#endif
#ifndef KP_FUSED_INV
#define KP_FUSED_INV 1
#endif

struct SearchConsts {
  fe kg_x[KG_ENTRIES], kg_y[KG_ENTRIES];
  fe off_x[OFF_BITS], off_y[OFF_BITS];   // (2^b * S) * G, used to place thread t's start point
  u32 target[5];                          // hash160, little-endian words
  u32 cc_min;                             // closest call: a key is reported from this many matching leading bits on (the session's CC_KEEP-th best + 1 once it has that many, at least CC_FLOOR)
  // vanity mode only (never read by the puzzle kernel):
  u32 plo[MAX_WIN][5], phi[MAX_WIN][5];   // prefix windows on hash160 (any one matches), big-endian words (word 0 most significant)
  u32 nwin, nres;
  u32 has_suffix, pad_;
  u64 suf_mod;                            // address suffix: payload mod 58^k ...
  u64 suf_res[MAX_RES];                   // ... equals any one of these remainders
  // bech32 suffix (mode 3, or mode 1 with has_suffix and nlin > 0): parity(hash160 & lrow[i]) == bit i of lwant, for all i
  u32 nlin, pad2_;
  u64 lwant;
  u32 lrow[MAX_LIN][5];                   // big-endian words, like plo/phi
};
struct HitRec { u32 tid; u32 pad; u64 off; };   // off = key offset inside the thread's span
// The launch's closest call, kept next to the hits: the best bit count any key reached, and (when two threads raced) the
// tid/off of one of them. The host recomputes the count from the key, so a torn pair is dropped, never believed.
struct CcRec { u32 bits, tid; u64 off; };
#define CC_KEEP 5      // closest calls a session keeps track of: the page lists this many
#define CC_FLOOR 30    // fewer matching bits than this is never reported
#define CC_OFF 255     // cc_min that no key can reach (160 bits at most): the closest call is off

KP_CONST SearchConsts c_consts;
// Only now: a constant declared before c_consts would move it in constant memory, and with it the machine code of the
// puzzle kernels (same PTX, different offsets and scheduling).
#include "dfa.h"

#ifdef __CUDA_ARCH__   // (the host pass of a CUDA build counts like the CPU build: kangaroo.h walks on the host too)
#define kp_atomic_add(p, v) atomicAdd((p), (v))
#define kp_atomic_max(p, v) atomicMax((p), (v))
#else
#define kp_atomic_add(p, v) ((*(p))++)
KP_INLINE u32 kp_atomic_max(u32* p, u32 v) { const u32 old = *p; if (v > old) *p = v; return old; }
#endif

// Vanity predicate, shared by the GPU kernel and the CPU verification so they cannot disagree.
//   mode 1: hash160 inside one of the windows [plo, phi] (address prefix), and if has_suffix also the suffix test (rare, so cheap);
//   mode 2: suffix test only (costs a double SHA-256 per key);
//   mode 3: bech32 suffix only (a few parity tests per key). With nlin > 0, mode 1's suffix test is the bech32 one.
KP_HD KP_INLINE u32 kp_parity(u32 v) {
#ifdef __CUDA_ARCH__
  return (u32)__popc(v) & 1u;
#else
  return (u32)kp_popcount32(v) & 1u;
#endif
}
KP_HD KP_INLINE bool lin_match(const SearchConsts& c, const u32 b[5]) {
  for (u32 i = 0; i < c.nlin; i++) {
    const u32 x = (b[0] & c.lrow[i][0]) ^ (b[1] & c.lrow[i][1]) ^ (b[2] & c.lrow[i][2]) ^ (b[3] & c.lrow[i][3]) ^ (b[4] & c.lrow[i][4]);
    if (kp_parity(x) != (u32)((c.lwant >> i) & 1u)) return false;
  }
  return true;
}
KP_HD KP_INLINE bool vanity_match(const SearchConsts& c, int mode, const u32 h[5]) {
  u32 b[5];
  for (int i = 0; i < 5; i++) b[i] = kp_bswap(h[i]);
  if (mode == 3) return c.nlin > 0 && lin_match(c, b);
  if (mode == 1) {
    bool inside = false;
    for (u32 w = 0; w < c.nwin && !inside; w++) {
      bool ge = true, le = true;
      for (int i = 0; i < 5; i++) { if (b[i] < c.plo[w][i]) { ge = false; break; } if (b[i] > c.plo[w][i]) break; }
      if (!ge) continue;
      for (int i = 0; i < 5; i++) { if (b[i] > c.phi[w][i]) { le = false; break; } if (b[i] < c.phi[w][i]) break; }
      inside = le;
    }
    if (!inside) return false;
    if (!c.has_suffix) return true;
    if (c.nlin) return lin_match(c, b);
  }
  const u64 r = payload_mod(h, payload_checksum(h), c.suf_mod);
  for (u32 i = 0; i < c.nres; i++) if (r == c.suf_res[i]) return true;
  return false;
}

// MODE 0: exact hash160 (the puzzle search). With KP_CLOSEST the key is hashed fully (hash160_pub) and the 5 words compared;
// a cheap test of the top word against cc_min then decides whether it is worth counting the matching bits (a hit already
// passed it: all 160 bits match). Without KP_CLOSEST, hash160_pub_match stops early when word 2 cannot match.
// The closest call goes to the CcRec at hits[MAX_HITS]: atomicMax on the bit count, and the winner writes tid/off.
// MODE 1/2/3: vanity address search, see vanity_match. MODE 4/5: pattern machines (1... / bc1q), see dfa.h.
template <int MODE>
KP_DEV KP_INLINE void check_key(u32 ltid, u64 off, const fe& x, const fe& y, HitRec* hits, u32* hit_count) {
  const u32 prefix = 2u + (u32)(y.v[0] & 1u);
  bool match;
  if (MODE == 0 && !KP_CLOSEST && KP_EARLY_REJECT) match = hash160_pub_match(prefix, x, c_consts.target);
  else {
    u32 h[5];
    hash160_pub(prefix, x, h);
    if (MODE == 0) {
      match = h[0] == c_consts.target[0] && h[1] == c_consts.target[1] && h[2] == c_consts.target[2] &&
              h[3] == c_consts.target[3] && h[4] == c_consts.target[4];
#if KP_CLOSEST
      // cheap prefix test: the first cc_min bits (cc_min >= 32: the whole top word) must already agree
      const u32 d = kp_bswap(h[0]) ^ kp_bswap(c_consts.target[0]), m = c_consts.cc_min;
      if (m >= 32 ? d == 0 : (m == 0 || (d >> (32 - m)) == 0)) {
        const u32 n = cc_bits(h, c_consts.target);
        if (n >= m) {
          CcRec* cc = reinterpret_cast<CcRec*>(hits + MAX_HITS);
          if (kp_atomic_max(&cc->bits, n) < n) { cc->tid = ltid; cc->off = off; }
        }
      }
#endif
    }
    else match = MODE == 4 ? dfa_match_p2pkh(h) : MODE == 5 ? dfa_match_bech(h) : vanity_match(c_consts, MODE, h);
  }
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

// The two keys of table entry i around the centre (px, py): P + (i+1)G at offset c+1+i, P - (i+1)G at c-1-i.
// inv = 1 / (kg_x[i] - px).
template <int MODE>
KP_DEV KP_INLINE void check_pair(u32 ltid, u64 c, int i, const fe& inv, const fe& px, const fe& py, HitRec* hits, u32* hit_count) {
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

// Advance the centre by BATCH_KEYS*G (table entry H); inv = 1 / (kg_x[H] - px).
KP_DEV KP_INLINE void centre_step(fe& px, fe& py, const fe& inv) {
  const fe gx = c_consts.kg_x[BATCH_HALF], gy = c_consts.kg_y[BATCH_HALF];
  fe lam = fe_mul(fe_sub(gy, py), inv);
  fe nx = fe_sub(fe_sqr(lam), fe_add(px, gx));
  fe ny = fe_sub(fe_mul(lam, fe_sub(px, nx)), py);
  px = nx; py = ny;
}

// Process `nbatches` batches starting at batch index `batch0`. The centre of batch j sits at
// span offset H + j*BATCH_KEYS, so a batch covers offsets [j*BATCH_KEYS, (j+1)*BATCH_KEYS).
template <int MODE>
KP_DEV void search_thread(u32 tid, u32 tid_base, u64 batch0, u32 nbatches, fe* sx, fe* sy, HitRec* hits, u32* hit_count) {
  const u32 ltid = tid + tid_base;
  fe px = sx[tid], py = sy[tid];
#if KP_FUSED_INV
  fe A[BATCH_HALF];
#else
  fe A[KG_ENTRIES];
#endif
  for (u32 b = 0; b < nbatches; b++) {
    const u64 c = (u64)BATCH_HALF + (batch0 + b) * (u64)BATCH_KEYS;   // centre offset in the span
#if KP_FUSED_INV
    // Forward pass: running products A[i] = dx_0 * ... * dx_i of the divisors dx_i = kg_x[i] - px, for i < H. The
    // centre step's dx_H joins only the full product, in a register.
    A[0] = fe_sub(c_consts.kg_x[0], px);
    for (int i = 1; i < BATCH_HALF; i++) A[i] = fe_mul(A[i - 1], fe_sub(c_consts.kg_x[i], px));
    const fe dxh = fe_sub(c_consts.kg_x[BATCH_HALF], px);
    // One inversion, then walk back, using each inverse as soon as it is known: A is read once and never written.
    fe u = fe_inv(fe_mul(A[BATCH_HALF - 1], dxh));    // 1 / (dx_0 * ... * dx_H)
    const fe inv_c = fe_mul(u, A[BATCH_HALF - 1]);    // 1 / dx_H, for the centre step after the keys
    u = fe_mul(u, dxh);                                // 1 / A[H-1]
    check_key<MODE>(ltid, c, px, py, hits, hit_count);   // the centre itself
    for (int i = BATCH_HALF - 1; i > 0; i--) {
      const fe inv = fe_mul(u, A[i - 1]);              // 1 / dx_i
      u = fe_mul(u, fe_sub(c_consts.kg_x[i], px));     // 1 / A[i-1]
      check_pair<MODE>(ltid, c, i, inv, px, py, hits, hit_count);
    }
    check_pair<MODE>(ltid, c, 0, u, px, py, hits, hit_count);   // u = 1 / A[0] = 1 / dx_0
    centre_step(px, py, inv_c);
#else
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
    for (int i = 0; i < BATCH_HALF; i++) check_pair<MODE>(ltid, c, i, A[i], px, py, hits, hit_count);
    centre_step(px, py, A[BATCH_HALF]);   // inverse already in A[H]
#endif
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
