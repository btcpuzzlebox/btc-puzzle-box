// Pollard's kangaroo walk (parallel, distinguished points). The rules are shared with the reference in
// app/src/kangaroo.js, which checks every collision this walk reports:
//   jump index   = x mod 32 (x fully reduced, so the low limb's low bits)
//   distinguished: ((x >> 32) & (2^dp - 1)) == 0
//   kangaroo g is wild when g is odd (point = Q + d*G), tame when even (point = d*G); d is its 256-bit distance.
// Each thread walks KANG_KPT kangaroos and shares one field inversion between them per step (Montgomery's trick).
#pragma once
#include "fe.h"

#define KANG_K 32
#ifndef KANG_KPT
#define KANG_KPT 32            // kangaroos per thread (shared inversion): 32 measured ~40% faster than 16 on an RTX 4050
#endif
#define KANG_MAX_DP 8192       // distinguished points reported per launch (more are counted, then the launch is shortened)

struct KangConsts {
  fe jx[KANG_K], jy[KANG_K];   // jump points J[i] = jump[i] * G
  u64 jd[KANG_K][2];           // jump sizes (128-bit)
  fe qx, qy;                   // the public key
  u64 dp_mask;                 // (2^dp - 1), applied to x >> 32
};
struct DpRec { fe x; u64 d[4]; u32 idx; u32 pad; };

KP_CONST KangConsts c_kang;

KP_HD KP_INLINE void d_add128(u64 d[4], const u64 j[2]) {
  u128 t = (u128)d[0] + j[0]; d[0] = (u64)t;
  t = (u128)d[1] + j[1] + (u64)(t >> 64); d[1] = (u64)t;
  t = (u128)d[2] + (u64)(t >> 64); d[2] = (u64)t;
  d[3] += (u64)(t >> 64);
}
KP_DEV KP_INLINE bool kang_is_dp(const fe& x) {
  const u64 w = (x.v[0] >> 32) | (x.v[1] << 32);   // bits 32..95 of x
  return (w & c_kang.dp_mask) == 0;
}

// starting point of kangaroo g from its distance: tame d*G, wild Q + d*G. Q is passed in: the host (spot checks) must not
// read __constant__ memory, which only the GPU can see.
KP_HD bool kang_point(u32 g, const u64 d[4], const fe& qx, const fe& qy, aff* out) {
  aff a; const bool wild = (g & 1u) != 0;
  if ((d[0] | d[1] | d[2] | d[3]) == 0) {
    if (!wild) return false;
    out->x = qx; out->y = qy; return true;
  }
  if (!scalar_mul_g(d, &a)) return false;
  if (!wild) { *out = a; return true; }
  jac r = jac_add_aff(jac_from_aff(a.x, a.y), qx, qy);
  return jac_to_aff(r, out);
}

KP_DEV void kang_init_one(u32 g, fe* kx, fe* ky, const u64* kd) {
  aff a; const u64* d = kd + 4 * (size_t)g;
  if (!kang_point(g, d, c_kang.qx, c_kang.qy, &a)) { a.x = fe_zero(); a.y = fe_zero(); }   // host re-seeds a kangaroo whose x is 0
  kx[g] = a.x; ky[g] = a.y;
}

// `steps` jumps for the thread's KANG_KPT kangaroos. Distinguished points go to dps[] (count in *dpcnt).
// The jump table comes in as pointers: on the GPU a per-block copy in SHARED memory (each thread reads a different entry
// every step, and constant memory serializes different addresses within a warp); on the CPU the constants themselves.
KP_DEV void kang_thread(u32 tid, u32 steps, fe* kx, fe* ky, u64* kd, DpRec* dps, u32* dpcnt,
                        const fe* JX, const fe* JY, const u64 (*JD)[2]) {
  const u32 base = tid * KANG_KPT;
  fe X[KANG_KPT], Y[KANG_KPT], A[KANG_KPT];
  u64 D[KANG_KPT][4];
  for (int j = 0; j < KANG_KPT; j++) {
    X[j] = kx[base + j]; Y[j] = ky[base + j];
    for (int l = 0; l < 4; l++) D[j][l] = kd[4 * (size_t)(base + j) + l];
  }
  for (u32 s = 0; s < steps; s++) {
    // forward: running products of dx_j = Jx[i_j] - x_j
    for (int j = 0; j < KANG_KPT; j++) {
      const fe dx = fe_sub(JX[X[j].v[0] & (KANG_K - 1)], X[j]);
      A[j] = j ? fe_mul(A[j - 1], dx) : dx;
    }
    fe u = fe_inv(A[KANG_KPT - 1]);
    for (int j = KANG_KPT - 1; j >= 0; j--) {
      const u32 i = (u32)(X[j].v[0] & (KANG_K - 1));
      const fe jx = JX[i], jy = JY[i];
      const fe dx = fe_sub(jx, X[j]);
      const fe inv = j ? fe_mul(u, A[j - 1]) : u;
      u = fe_mul(u, dx);
      // affine add: (X, Y) + (jx, jy)
      const fe lam = fe_mul(fe_sub(jy, Y[j]), inv);
      const fe x3 = fe_sub(fe_sub(fe_sqr(lam), X[j]), jx);
      const fe y3 = fe_sub(fe_mul(lam, fe_sub(X[j], x3)), Y[j]);
      X[j] = x3; Y[j] = y3;
      d_add128(D[j], JD[i]);
      if (kang_is_dp(x3)) {
        const u32 k = kp_atomic_add(dpcnt, 1u);
        if (k < KANG_MAX_DP) {
          dps[k].x = x3; for (int l = 0; l < 4; l++) dps[k].d[l] = D[j][l];
          dps[k].idx = base + (u32)j; dps[k].pad = 0;
        }
      }
    }
  }
  for (int j = 0; j < KANG_KPT; j++) {
    kx[base + j] = X[j]; ky[base + j] = Y[j];
    for (int l = 0; l < 4; l++) kd[4 * (size_t)(base + j) + l] = D[j][l];
  }
}

#ifdef __CUDACC__
__global__ void __launch_bounds__(KP_BLOCK) k_kinit(u32 n, fe* kx, fe* ky, const u64* kd) {
  u32 g = blockIdx.x * blockDim.x + threadIdx.x;
  if (g < n) kang_init_one(g, kx, ky, kd);
}
__global__ void __launch_bounds__(KP_BLOCK) k_kstep(u32 nthreads, u32 steps, fe* kx, fe* ky, u64* kd, DpRec* dps, u32* dpcnt) {
  __shared__ fe s_jx[KANG_K], s_jy[KANG_K];
  __shared__ u64 s_jd[KANG_K][2];
  for (u32 i = threadIdx.x; i < KANG_K; i += blockDim.x) {   // before the bounds check: every thread reaches the barrier
    s_jx[i] = c_kang.jx[i]; s_jy[i] = c_kang.jy[i]; s_jd[i][0] = c_kang.jd[i][0]; s_jd[i][1] = c_kang.jd[i][1];
  }
  __syncthreads();
  u32 t = blockIdx.x * blockDim.x + threadIdx.x;
#ifdef KANG_CONST_TABLE   // benchmarking only: read the table from constant memory, as before
  if (t < nthreads) kang_thread(t, steps, kx, ky, kd, dps, dpcnt, c_kang.jx, c_kang.jy, c_kang.jd);
#else
  if (t < nthreads) kang_thread(t, steps, kx, ky, kd, dps, dpcnt, s_jx, s_jy, s_jd);
#endif
}
#endif
