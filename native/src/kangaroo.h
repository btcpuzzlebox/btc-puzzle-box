// Pollard's kangaroo with the negation map (parameters version 2). The rules are shared with the reference in
// app/src/kangaroo.js (walkStep), which states them in full and checks every collision this walk reports; this file must
// agree with it step for step (tests/kangaroo-worker.test.mjs traces the CPU build against it; --kangtest compares the
// GPU with the CPU here). In short:
//   the search is centred: Q' = Q - centre*G (the host passes Q'); kangaroo g is wild when g is odd (point Q' + d*G),
//   tame when even (point d*G); d is its signed distance (256-bit two's complement).
//   step: i = x mod 512, the jump is negated when y is odd; table 1 normally, table 2 to leave a 2-cycle, table 3 to
//   leave a longer loop from its smallest point (see walkStep for the exact state rules).
//   distinguished: ((x >> 32) & (2^dp - 1)) == 0
// Each thread walks KANG_KPT kangaroos (g = tid + j*nthreads, side by side in memory for coalesced reads) and shares
// one field inversion between them per step (Montgomery's trick).
#pragma once
#include "fe.h"

#define KANG_K 512
#ifndef KANG_KPT
#define KANG_KPT 32            // kangaroos per thread (shared inversion): 32 measured ~40% faster than 16 on an RTX 4050 (Fermat
                               // inversion), and still ~30% faster with safegcd and the in-place layout (2026-12, 3 alternating runs)
#endif
#define KANG_MAX_DP 8192       // distinguished points reported per launch (more are counted, then the launch is shortened)
#define KANG_WINDOW 64         // loop detector: lo64(x) saved every 64 steps
#ifndef KSTEP_BLOCK
#define KSTEP_BLOCK 128        // table 1 (40 KB) sits in shared memory; 128 measured ~5% faster than 256 and well ahead of 64
                               // on an RTX 4050 (2026-12)
#endif

// Walk state word: bit 0 flag2 (leave a 2-cycle next), bits 1-2 mode (0 walk, 1 measure a loop, 2 seek its smallest
// point), bits 3-9 cnt, bits 10-16 mcnt, bits 17-24 since (steps since a loop escape, saturating at 255).
#define KS_INIT (255u << 17)
#define KSLOT_INIT (~0ULL)

struct KangTab {               // the jump tables and the centred key: 122,952 bytes, in GPU global memory
  fe jx[3][KANG_K], jy[3][KANG_K];   // J[t][i] = jump[t][i] * G
  u64 jd[3][KANG_K][2];              // jump sizes (128-bit)
  fe qx, qy;                         // Q' = Q - centre*G
  u64 dp_mask;                       // (2^dp - 1), applied to x >> 32
};
// pad: 0 a distinguished point; 1 kangaroo idx is stuck in a loop (the host starts it again; x and d are then unused)
struct DpRec { fe x; u64 d[4]; u32 idx; u32 pad; };

KP_HD KP_INLINE void d_addsub128(u64 d[4], const u64 j[2], bool sub) {
  if (!sub) {
    u128 t = (u128)d[0] + j[0]; d[0] = (u64)t;
    t = (u128)d[1] + j[1] + (u64)(t >> 64); d[1] = (u64)t;
    t = (u128)d[2] + (u64)(t >> 64); d[2] = (u64)t;
    d[3] += (u64)(t >> 64);
  } else {
    const u64 b0 = d[0] < j[0] ? 1 : 0; d[0] -= j[0];
    const u64 x1 = d[1] - j[1], b1 = (d[1] < j[1] ? 1 : 0) + (x1 < b0 ? 1 : 0); d[1] = x1 - b0;
    const u64 b2 = d[2] < b1 ? 1 : 0; d[2] -= b1;
    d[3] -= b2;
  }
}
KP_HD KP_INLINE bool kang_is_dp(const fe& x, u64 mask) {
  const u64 w = (x.v[0] >> 32) | (x.v[1] << 32);   // bits 32..95 of x
  return (w & mask) == 0;
}

// The point of kangaroo g from its distance: tame d*G, wild Q' + d*G (d signed). False for the point at infinity.
KP_HD bool kang_point(u32 g, const u64 d[4], const fe& qx, const fe& qy, aff* out) {
  const bool wild = (g & 1u) != 0, neg = (d[3] >> 63) != 0;
  u64 m[4] = {d[0], d[1], d[2], d[3]};
  if (neg) {   // |d|
    u64 c = 1; for (int l = 0; l < 4; l++) { m[l] = ~m[l] + c; c = (c && m[l] == 0) ? 1 : 0; }
  }
  if ((m[0] | m[1] | m[2] | m[3]) == 0) {
    if (!wild) return false;
    out->x = qx; out->y = qy; return true;
  }
  aff a;
  if (!scalar_mul_g(m, &a)) return false;
  if (neg) a.y = fe_neg(a.y);
  if (!wild) { *out = a; return true; }
  jac r = jac_add_aff(jac_from_aff(a.x, a.y), qx, qy);   // complete: d*G == Q' doubles, d*G == -Q' gives infinity
  return jac_to_aff(r, out);
}

KP_DEV void kang_init_one(u32 g, fe* kx, fe* ky, const u64* kd, const KangTab* T) {
  aff a; const u64* d = kd + 4 * (size_t)g;
  if (!kang_point(g, d, T->qx, T->qy, &a)) { a.x = fe_zero(); a.y = fe_zero(); }   // host re-seeds a kangaroo whose x is 0
  kx[g] = a.x; ky[g] = a.y;
}

// The table for this step (0, 1 or 2), and the state change that goes with choosing table 3 (walkStep's first lines).
KP_HD KP_INLINE u32 kang_table(u32 st, u64 slot, u64 lo) {
  if (((st >> 1) & 3u) == 2u && lo == slot) return 2;
  return (st & 1u) ? 1 : 0;
}
// The state after a step from lo64(x) = lo (index i, negated jump neg, table t) to lo2 (index i2, neg2). Returns true
// when the kangaroo is stuck (it fell back into a loop within KANG_WINDOW steps of an escape). Same order as walkStep.
KP_HD KP_INLINE bool kang_state(u32& st, u64& slot, u32 t, u64 lo, u32 i, bool neg, u64 lo2, u32 i2, bool neg2) {
  u32 mode = (st >> 1) & 3u, cnt = (st >> 3) & 127u, mcnt = (st >> 10) & 127u, since = (st >> 17) & 255u;
  if (t == 2) { mode = 0; cnt = 0; since = 0; }
  const u32 flag2 = (t == 0 && i2 == i && neg2 != neg && lo2 < lo) ? 1u : 0u;
  if (since < 255) since++;
  bool stuck = false;
  if (mode == 0) {
    cnt++;
    if (lo2 == slot && cnt >= 3) {
      if (since <= KANG_WINDOW) { stuck = true; cnt = 0; slot = lo2; }
      else { mode = 1; mcnt = cnt; slot = lo2; }
    } else if (cnt >= KANG_WINDOW) { slot = lo2; cnt = 0; }
  } else if (mode == 1) {
    if (lo2 < slot) slot = lo2;
    if (--mcnt == 0) { mode = 2; mcnt = cnt; }
  } else {
    if (--mcnt == 0) { mode = 0; cnt = 0; slot = lo2; }
  }
  st = flag2 | (mode << 1) | (cnt << 3) | (mcnt << 10) | (since << 17);
  return stuck;
}

// `steps` jumps for the thread's KANG_KPT kangaroos, read and written in place. Distinguished points (and stuck
// kangaroos) go to dps[] (count in *dpcnt). Table 1 comes in as pointers (on the GPU a per-block copy in shared memory;
// on the CPU the table itself); tables 2 and 3 are read from T (rarely used).
KP_HD void kang_thread(u32 tid, u32 nthreads, u32 steps, fe* kx, fe* ky, u64* kd, u32* kst, u64* kslot, DpRec* dps, u32* dpcnt,
                        const KangTab* T, const fe* JX, const fe* JY, const u64 (*JD)[2]) {
  fe A[KANG_KPT];
  unsigned char TB[KANG_KPT];
  for (u32 s = 0; s < steps; s++) {
    // forward: running products of dx_j = Jx - x_j, for the table each kangaroo uses this step
    for (int j = 0; j < KANG_KPT; j++) {
      const u32 g = tid + (u32)j * nthreads;
      const fe x = kx[g];
      const u32 st = kst[g];
      const u32 t = ((st >> 1) & 3u) == 2u ? kang_table(st, kslot[g], x.v[0]) : (st & 1u);
      const u32 i = (u32)(x.v[0] & (KANG_K - 1));
      TB[j] = (unsigned char)t;
      const fe dx = fe_sub(t ? T->jx[t][i] : JX[i], x);
      A[j] = j ? fe_mul(A[j - 1], dx) : dx;
    }
    fe u = fe_inv(A[KANG_KPT - 1]);
    for (int j = KANG_KPT - 1; j >= 0; j--) {
      const u32 g = tid + (u32)j * nthreads;
      const fe x = kx[g], y = ky[g];
      const u32 t = TB[j], i = (u32)(x.v[0] & (KANG_K - 1));
      const bool neg = (y.v[0] & 1) != 0;
      const fe jx = t ? T->jx[t][i] : JX[i];
      fe jy = t ? T->jy[t][i] : JY[i];
      if (neg) jy = fe_neg(jy);
      const fe dx = fe_sub(jx, x);
      const fe inv = j ? fe_mul(u, A[j - 1]) : u;
      u = fe_mul(u, dx);
      // affine add: (x, y) + (jx, jy)
      const fe lam = fe_mul(fe_sub(jy, y), inv);
      const fe x3 = fe_sub(fe_sub(fe_sqr(lam), x), jx);
      const fe y3 = fe_sub(fe_mul(lam, fe_sub(x, x3)), y);
      kx[g] = x3; ky[g] = y3;
      u64 D[4]; for (int l = 0; l < 4; l++) D[l] = kd[4 * (size_t)g + l];
      d_addsub128(D, t ? T->jd[t][i] : JD[i], neg);
      for (int l = 0; l < 4; l++) kd[4 * (size_t)g + l] = D[l];
      u32 st = kst[g]; u64 slot = kslot[g];
      const bool stuck = kang_state(st, slot, t, x.v[0], i, neg, x3.v[0], (u32)(x3.v[0] & (KANG_K - 1)), (y3.v[0] & 1) != 0);
      kst[g] = st; kslot[g] = slot;
      if (stuck || kang_is_dp(x3, T->dp_mask)) {
        const u32 k = kp_atomic_add(dpcnt, 1u);
        if (k < KANG_MAX_DP) {
          dps[k].x = x3; for (int l = 0; l < 4; l++) dps[k].d[l] = D[l];
          dps[k].idx = g; dps[k].pad = stuck ? 1u : 0u;
        }
      }
    }
  }
}

#ifdef __CUDACC__
__global__ void __launch_bounds__(KP_BLOCK) k_kinit(u32 n, fe* kx, fe* ky, const u64* kd, const KangTab* T) {
  u32 g = blockIdx.x * blockDim.x + threadIdx.x;
  if (g < n) kang_init_one(g, kx, ky, kd, T);
}
__global__ void __launch_bounds__(KSTEP_BLOCK) k_kstep(u32 nthreads, u32 steps, fe* kx, fe* ky, u64* kd, u32* kst, u64* kslot,
                                                       DpRec* dps, u32* dpcnt, const KangTab* T) {
  __shared__ fe s_jx[KANG_K], s_jy[KANG_K];
  __shared__ u64 s_jd[KANG_K][2];
  for (u32 i = threadIdx.x; i < KANG_K; i += blockDim.x) {   // before the bounds check: every thread reaches the barrier
    s_jx[i] = T->jx[0][i]; s_jy[i] = T->jy[0][i]; s_jd[i][0] = T->jd[0][i][0]; s_jd[i][1] = T->jd[0][i][1];
  }
  __syncthreads();
  u32 t = blockIdx.x * blockDim.x + threadIdx.x;
  if (t < nthreads) kang_thread(t, nthreads, steps, kx, ky, kd, kst, kslot, dps, dpcnt, T, s_jx, s_jy, s_jd);
}
#endif
