// secp256k1 field + point arithmetic and hash160, written ONCE and compiled two ways:
//   * nvcc (device + host)         -> the GPU worker
//   * plain g++ (no CUDA needed)   -> unit tests and the CPU reference worker
// Everything here is pure (no globals), so the CPU build exercises exactly the code the GPU runs.
// Correctness first: portable u128 arithmetic, no inline PTX. See README for the optimisation path.
#pragma once
#include <stdint.h>
#include <stddef.h>

#ifdef __CUDACC__
#define KP_HD __host__ __device__
#define KP_DEV __device__
#define KP_CONST __constant__
#define KP_INLINE __forceinline__
#define KP_UNROLL _Pragma("unroll")
#else
#define KP_HD
#define KP_DEV
#define KP_CONST static
#define KP_INLINE inline
#define KP_UNROLL
#endif

typedef uint64_t u64;
typedef uint32_t u32;
#include "u128.h"   // u128: unsigned __int128 with GCC/Clang, a two-limb struct with MSVC (Windows)

// CPU speed-ups chosen at run time (cpuid), so one portable x86-64 binary uses SHA-NI and MULX/ADX where the processor has
// them: GCC and Clang compile the fast functions with a per-function target attribute, MSVC needs nothing. Only the CPU
// build (and tests/unit_test.cpp, with KP_ACCEL_TEST) has them; the CUDA, Vulkan and ARM builds see none of this.
#if (defined(PUZZLEBOX_CPU) || defined(KP_ACCEL_TEST)) && !defined(__CUDACC__) && !defined(PUZZLEBOX_VULKAN) && \
    (defined(__x86_64__) || defined(_M_X64))
#define KP_CPU_ACCEL 1
#include <immintrin.h>
#if defined(_MSC_VER)
#include <intrin.h>
#define KP_TARGET(t)
#define KP_FLATTEN
#else
#include <cpuid.h>
#define KP_TARGET(t) __attribute__((target(t)))
#define KP_FLATTEN __attribute__((flatten))   // inline everything the function calls, so it is all built for its target
#define KP_BMI2_BUILD 1
#endif
#ifndef KP_SHA_NI
#define KP_SHA_NI 1   // make SHA_NI=0 / MULX=0: build without one of the two, for an A/B --bench
#endif
#ifndef KP_MULX
#define KP_MULX 1
#endif
#if defined(_MSC_VER)
#define KP_MULX_BUILD 0   // MSVC has no per-function target: the processor's MULX is left alone there
#else
#define KP_MULX_BUILD KP_MULX
#endif
inline bool kp_use_sha = false, kp_use_mulx = false;   // set once by kp_accel_init, before any thread starts; kp_use_mulx: run the BMI2 builds of the hot loops (worker.cu)
// Reads cpuid; portable_only (--no-accel, PUZZLEBOX_CPU_PORTABLE=1) leaves both off. Returns the paths in use, "portable" for none.
inline const char* kp_accel_init(bool portable_only) {
  bool sha = false, mulx = false;
  if (!portable_only) {
    unsigned a = 0, b = 0, c = 0, d = 0, maxleaf = 0, c1 = 0;
#if defined(_MSC_VER)
    int r[4]; __cpuid(r, 0); maxleaf = (unsigned)r[0];
    __cpuid(r, 1); c1 = (unsigned)r[2];
    if (maxleaf >= 7) { __cpuidex(r, 7, 0); b = (unsigned)r[1]; }
#else
    maxleaf = __get_cpuid_max(0, nullptr);
    if (__get_cpuid(1, &a, &b, &c, &d)) c1 = c;
    if (maxleaf >= 7) { __cpuid_count(7, 0, a, b, c, d); } else b = 0;
#endif
    sha = (b & (1u << 29)) && (c1 & (1u << 19)) && (c1 & (1u << 9));   // SHA extensions + SSE4.1 + SSSE3
    mulx = (b & (1u << 8)) != 0;                                          // BMI2 (MULX); the compiler emits no ADCX/ADOX, so ADX is not needed
  }
  kp_use_sha = sha && KP_SHA_NI; kp_use_mulx = mulx && KP_MULX_BUILD;
  sha = kp_use_sha; mulx = kp_use_mulx;
  return sha ? (mulx ? "sha_ni,mulx" : "sha_ni") : (mulx ? "mulx" : "portable");
}
#endif

// Field element: 4 little-endian 64-bit limbs, always fully reduced (< p) between operations.
struct fe { u64 v[4]; };
struct aff { fe x, y; };
struct jac { fe x, y, z; };   // z == 0 means the point at infinity

#define FE_C  0x1000003D1ULL            // 2^256 mod p  (= 2^32 + 977)
#define FE_P0 0xFFFFFFFEFFFFFC2FULL     // low limb of p; the other three limbs are all ones

KP_HD KP_INLINE fe fe_zero() { fe r = {{0, 0, 0, 0}}; return r; }
KP_HD KP_INLINE fe fe_one()  { fe r = {{1, 0, 0, 0}}; return r; }
KP_HD KP_INLINE bool fe_is_zero(const fe& a) { return (a.v[0] | a.v[1] | a.v[2] | a.v[3]) == 0; }
KP_HD KP_INLINE bool fe_eq(const fe& a, const fe& b) {
  return ((a.v[0] ^ b.v[0]) | (a.v[1] ^ b.v[1]) | (a.v[2] ^ b.v[2]) | (a.v[3] ^ b.v[3])) == 0;
}
KP_HD KP_INLINE bool fe_ge_p(const fe& a) {
  return a.v[3] == ~0ULL && a.v[2] == ~0ULL && a.v[1] == ~0ULL && a.v[0] >= FE_P0;
}
// r += C modulo 2^256 (final carry dropped). Used to subtract p: x - p == x + C - 2^256.
KP_HD KP_INLINE void fe_add_c(fe& r) {
  u128 t = (u128)r.v[0] + FE_C;
  r.v[0] = (u64)t;
  u64 c = (u64)(t >> 64);
  KP_UNROLL for (int i = 1; i < 4; i++) { t = (u128)r.v[i] + c; r.v[i] = (u64)t; c = (u64)(t >> 64); }
}
// r -= C modulo 2^256. Used to add p: x + p == x - C + 2^256.
KP_HD KP_INLINE void fe_sub_c(fe& r) {
  u128 t = (u128)r.v[0] - FE_C;
  r.v[0] = (u64)t;
  u64 b = (u64)(t >> 64) & 1;
  KP_UNROLL for (int i = 1; i < 4; i++) { t = (u128)r.v[i] - b; r.v[i] = (u64)t; b = (u64)(t >> 64) & 1; }
}

KP_HD KP_INLINE fe fe_add(const fe& a, const fe& b) {
  fe r; u64 c = 0;
  KP_UNROLL for (int i = 0; i < 4; i++) { u128 t = (u128)a.v[i] + b.v[i] + c; r.v[i] = (u64)t; c = (u64)(t >> 64); }
  if (c || fe_ge_p(r)) fe_add_c(r);
  return r;
}
KP_HD KP_INLINE fe fe_sub(const fe& a, const fe& b) {
  fe r; u64 br = 0;
  KP_UNROLL for (int i = 0; i < 4; i++) { u128 t = (u128)a.v[i] - b.v[i] - br; r.v[i] = (u64)t; br = (u64)(t >> 64) & 1; }
  if (br) fe_sub_c(r);
  return r;
}
KP_HD KP_INLINE fe fe_neg(const fe& a) {
  if (fe_is_zero(a)) return a;
  fe r; u64 br = 0;
  const u64 p[4] = {FE_P0, ~0ULL, ~0ULL, ~0ULL};
  KP_UNROLL for (int i = 0; i < 4; i++) { u128 t = (u128)p[i] - a.v[i] - br; r.v[i] = (u64)t; br = (u64)(t >> 64) & 1; }
  return r;
}

// 512-bit value (little-endian limbs) -> reduced field element, folding the high half with 2^256 = C (mod p).
// Separate from fe_mul so the rare overflow branches can be tested with crafted inputs.
KP_HD KP_INLINE fe fe_reduce512(const u64 t[8]) {
  u64 r[4]; u64 carry = 0;
  KP_UNROLL for (int i = 0; i < 4; i++) {
    u128 x = (u128)t[4 + i] * FE_C + t[i] + carry;   // < 2^98, no overflow
    r[i] = (u64)x;
    carry = (u64)(x >> 64);                           // < 2^34
  }
  u128 x = (u128)carry * FE_C + r[0];
  r[0] = (u64)x;
  u64 c = (u64)(x >> 64);
  KP_UNROLL for (int i = 1; i < 4; i++) { x = (u128)r[i] + c; r[i] = (u64)x; c = (u64)(x >> 64); }
  fe res = {{r[0], r[1], r[2], r[3]}};
  if (c) fe_add_c(res);          // wrapped past 2^256: value is tiny, adding C cannot wrap again
  if (fe_ge_p(res)) fe_add_c(res);
  return res;
}

// 256x256 -> 512 schoolbook, then reduce. (A PTX version with 32-bit carry chains was measured 7% slower in the kangaroo
// walk on an RTX 4050: nvcc's own code for these 64-bit products is better. 2026-12.)
KP_HD KP_INLINE fe fe_mul_portable(const fe& a, const fe& b) {
  u64 t[8];
  KP_UNROLL for (int i = 0; i < 8; i++) t[i] = 0;
  KP_UNROLL for (int i = 0; i < 4; i++) {
    u64 carry = 0;
    KP_UNROLL for (int j = 0; j < 4; j++) {
      u128 x = (u128)a.v[i] * b.v[j] + t[i + j] + carry;
      t[i + j] = (u64)x;
      carry = (u64)(x >> 64);
    }
    t[i + 4] = carry;
  }
  return fe_reduce512(t);
}

// a^2: the 6 cross products once, doubled, plus the 4 squares (10 limb products instead of 16). Checked against
// fe_mul(a, a) by tests/unit_test.cpp and, on the GPU, by tests/gpu_fe_test.cu.
KP_HD KP_INLINE fe fe_sqr_portable(const fe& a) {
  u64 t[8];
  KP_UNROLL for (int i = 0; i < 8; i++) t[i] = 0;
  KP_UNROLL for (int i = 0; i < 3; i++) {
    u64 carry = 0;
    KP_UNROLL for (int j = i + 1; j < 4; j++) {
      u128 x = (u128)a.v[i] * a.v[j] + t[i + j] + carry;
      t[i + j] = (u64)x;
      carry = (u64)(x >> 64);
    }
    t[i + 4] = carry;
  }
  KP_UNROLL for (int i = 7; i > 0; i--) t[i] = (t[i] << 1) | (t[i - 1] >> 63);   // the cross sum is below 2^511
  t[0] <<= 1;
  u64 carry = 0;
  KP_UNROLL for (int i = 0; i < 4; i++) {
    const u128 sq = (u128)a.v[i] * a.v[i];
    u128 x = (u128)t[2 * i] + (u64)sq + carry; t[2 * i] = (u64)x;
    x = (u128)t[2 * i + 1] + (u64)(sq >> 64) + (u64)(x >> 64); t[2 * i + 1] = (u64)x;
    carry = (u64)(x >> 64);
  }
  return fe_reduce512(t);
}

#if defined(KP_CPU_ACCEL) && !defined(_MSC_VER)
// MULX: the same portable source, compiled for BMI2 by a per-function target attribute. Hand-written intrinsics for
// fe_mul and fe_sqr, picked per call, measured 15% SLOWER (the call and the lost inlining cost more than MULX saves); a whole
// hot loop built this way keeps the inlining (see search_range_bmi2 and friends in worker.cu). These two are the
// field operations on their own, for tests/unit_test.cpp to run against fe_mul_portable and fe_sqr_portable.
KP_TARGET("bmi2") __attribute__((noinline, flatten)) static fe fe_mul_bmi2(const fe& a, const fe& b) { return fe_mul_portable(a, b); }
KP_TARGET("bmi2") __attribute__((noinline, flatten)) static fe fe_sqr_bmi2(const fe& a) { return fe_sqr_portable(a); }
KP_TARGET("bmi2") __attribute__((noinline, flatten)) static fe fe_reduce512_bmi2(const u64 t[8]) { return fe_reduce512(t); }
#endif
KP_HD KP_INLINE fe fe_mul(const fe& a, const fe& b) { return fe_mul_portable(a, b); }
KP_HD KP_INLINE fe fe_sqr(const fe& a) { return fe_sqr_portable(a); }

KP_HD KP_INLINE fe fe_sqr_n(fe a, int n) { for (int i = 0; i < n; i++) a = fe_sqr(a); return a; }

// a^(p-2) with the standard secp256k1 addition chain (255 squarings, 15 multiplications). Kept as the independent
// check of fe_inv below (tests/unit_test.cpp compares the two).
KP_HD fe fe_inv_fermat(const fe& a) {
  fe x2 = fe_mul(fe_sqr(a), a);
  fe x3 = fe_mul(fe_sqr(x2), a);
  fe x6 = fe_mul(fe_sqr_n(x3, 3), x3);
  fe x9 = fe_mul(fe_sqr_n(x6, 3), x3);
  fe x11 = fe_mul(fe_sqr_n(x9, 2), x2);
  fe x22 = fe_mul(fe_sqr_n(x11, 11), x11);
  fe x44 = fe_mul(fe_sqr_n(x22, 22), x22);
  fe x88 = fe_mul(fe_sqr_n(x44, 44), x44);
  fe x176 = fe_mul(fe_sqr_n(x88, 88), x88);
  fe x220 = fe_mul(fe_sqr_n(x176, 44), x44);
  fe x223 = fe_mul(fe_sqr_n(x220, 3), x3);
  fe t = fe_mul(fe_sqr_n(x223, 23), x22);
  t = fe_mul(fe_sqr_n(t, 5), a);
  t = fe_mul(fe_sqr_n(t, 3), x2);
  t = fe_mul(fe_sqr_n(t, 2), a);
  return t;
}

// ------------------------------------------------------------------ inversion by safegcd (Bernstein-Yang divsteps)
// The constant-time variant of libsecp256k1's modinv64 (MIT), written again for this file: 10 rounds of 59 divsteps on
// numbers in signed base 2^62. About 5x cheaper than the Fermat chain, and with no data-dependent branch, so every thread
// of a warp follows the same path. fe_inv(0) == 0, like the Fermat chain.
struct kp_s128 { u64 lo; int64_t hi; };   // signed 128-bit accumulator: only what safegcd needs
KP_HD KP_INLINE kp_s128 s128_mul(int64_t a, int64_t b) {
  kp_s128 r; r.lo = (u64)a * (u64)b;
#if defined(__CUDA_ARCH__)
  r.hi = (int64_t)__mul64hi((long long)a, (long long)b);
#else
  u64 h = kp_mulhi64((u64)a, (u64)b);   // unsigned high half, corrected for the signs
  if (a < 0) h -= (u64)b;
  if (b < 0) h -= (u64)a;
  r.hi = (int64_t)h;
#endif
  return r;
}
KP_HD KP_INLINE void s128_mac(kp_s128& r, int64_t a, int64_t b) {
  const kp_s128 p = s128_mul(a, b);
  const u64 l = r.lo + p.lo;
  r.hi += p.hi + (int64_t)(l < r.lo); r.lo = l;
}
KP_HD KP_INLINE void s128_sar62(kp_s128& r) { r.lo = (r.lo >> 62) | ((u64)r.hi << 2); r.hi >>= 62; }

#define SG_M62 (~0ULL >> 2)
#define SG_P0 (-(int64_t)0x1000003D1LL)   // p in signed 62-bit limbs: {-(2^32+977), 0, 0, 0, 256}
#define SG_P4 ((int64_t)256)
#define SG_PINV62 0x27C7F6E22DDACACFULL     // p^-1 mod 2^62

struct sg_t2 { int64_t u, v, q, r; };

// 59 divsteps on the low bits of f and g; returns the new zeta (= -(delta + 1/2)), the matrix scaled by 2^62.
KP_HD KP_INLINE int64_t sg_divsteps59(int64_t zeta, u64 f, u64 g, sg_t2* t) {
  u64 u = 8, v = 0, q = 0, r = 8;
  for (int i = 3; i < 62; i++) {
    u64 m1 = (u64)(zeta >> 63);          // all ones when zeta < 0
    const u64 m2 = 0 - (g & 1);          // all ones when g is odd
    const u64 x = (f ^ m1) - m1, y = (u ^ m1) - m1, z = (v ^ m1) - m1;
    g += x & m2; q += y & m2; r += z & m2;
    m1 &= m2;                            // swap-and-negate only when zeta < 0 and g is odd
    zeta = (zeta ^ (int64_t)m1) - 1;
    f += g & m1; u += q & m1; v += r & m1;
    g >>= 1; u <<= 1; v <<= 1;
  }
  t->u = (int64_t)u; t->v = (int64_t)v; t->q = (int64_t)q; t->r = (int64_t)r;
  return zeta;
}

// [d, e] <- t * [d, e] / 2^62 (mod p), keeping both in (-2p, p).
KP_HD KP_INLINE void sg_update_de(int64_t d[5], int64_t e[5], const sg_t2& t) {
  const int64_t sd = d[4] >> 63, se = e[4] >> 63;
  int64_t md = (t.u & sd) + (t.v & se), me = (t.q & sd) + (t.r & se);
  kp_s128 cd = s128_mul(t.u, d[0]), ce = s128_mul(t.q, d[0]);
  s128_mac(cd, t.v, e[0]); s128_mac(ce, t.r, e[0]);
  md -= (int64_t)((SG_PINV62 * cd.lo + (u64)md) & SG_M62);
  me -= (int64_t)((SG_PINV62 * ce.lo + (u64)me) & SG_M62);
  s128_mac(cd, SG_P0, md); s128_mac(ce, SG_P0, me);
  s128_sar62(cd); s128_sar62(ce);                       // the low 62 bits are zero now
  KP_UNROLL for (int i = 1; i < 5; i++) {
    s128_mac(cd, t.u, d[i]); s128_mac(cd, t.v, e[i]);
    s128_mac(ce, t.q, d[i]); s128_mac(ce, t.r, e[i]);
    if (i == 4) { s128_mac(cd, SG_P4, md); s128_mac(ce, SG_P4, me); }   // p's limbs 1..3 are zero
    d[i - 1] = (int64_t)(cd.lo & SG_M62); s128_sar62(cd);
    e[i - 1] = (int64_t)(ce.lo & SG_M62); s128_sar62(ce);
  }
  d[4] = (int64_t)cd.lo; e[4] = (int64_t)ce.lo;
}

// [f, g] <- t * [f, g] / 2^62 (exact).
KP_HD KP_INLINE void sg_update_fg(int64_t f[5], int64_t g[5], const sg_t2& t) {
  kp_s128 cf = s128_mul(t.u, f[0]), cg = s128_mul(t.q, f[0]);
  s128_mac(cf, t.v, g[0]); s128_mac(cg, t.r, g[0]);
  s128_sar62(cf); s128_sar62(cg);
  KP_UNROLL for (int i = 1; i < 5; i++) {
    s128_mac(cf, t.u, f[i]); s128_mac(cf, t.v, g[i]);
    s128_mac(cg, t.q, f[i]); s128_mac(cg, t.r, g[i]);
    f[i - 1] = (int64_t)(cf.lo & SG_M62); s128_sar62(cf);
    g[i - 1] = (int64_t)(cg.lo & SG_M62); s128_sar62(cg);
  }
  f[4] = (int64_t)cf.lo; g[4] = (int64_t)cg.lo;
}

// r in (-2p, p) -> r * sign(f) in [0, p)
KP_HD KP_INLINE void sg_normalize(int64_t r[5], int64_t fsign) {
  int64_t add = r[4] >> 63;
  r[0] += SG_P0 & add; r[4] += SG_P4 & add;
  const int64_t neg = fsign >> 63;
  KP_UNROLL for (int i = 0; i < 5; i++) r[i] = (r[i] ^ neg) - neg;
  KP_UNROLL for (int i = 0; i < 4; i++) { r[i + 1] += r[i] >> 62; r[i] &= (int64_t)SG_M62; }
  add = r[4] >> 63;
  r[0] += SG_P0 & add; r[4] += SG_P4 & add;
  KP_UNROLL for (int i = 0; i < 4; i++) { r[i + 1] += r[i] >> 62; r[i] &= (int64_t)SG_M62; }
}

KP_HD fe fe_inv(const fe& a) {
  int64_t d[5] = {0, 0, 0, 0, 0}, e[5] = {1, 0, 0, 0, 0};
  int64_t f[5] = {SG_P0, 0, 0, 0, SG_P4};
  int64_t g[5] = {(int64_t)(a.v[0] & SG_M62), (int64_t)(((a.v[0] >> 62) | (a.v[1] << 2)) & SG_M62),
                  (int64_t)(((a.v[1] >> 60) | (a.v[2] << 4)) & SG_M62), (int64_t)(((a.v[2] >> 58) | (a.v[3] << 6)) & SG_M62),
                  (int64_t)(a.v[3] >> 56)};
  int64_t zeta = -1;
  for (int i = 0; i < 10; i++) {   // 590 divsteps: enough for any 256-bit input
    sg_t2 t;
    zeta = sg_divsteps59(zeta, (u64)f[0], (u64)g[0], &t);
    sg_update_de(d, e, t);
    sg_update_fg(f, g, t);
  }
  sg_normalize(d, f[4]);           // g == 0 and f == +-1 now; d * f is the inverse
  fe r;
  r.v[0] = (u64)d[0] | ((u64)d[1] << 62);
  r.v[1] = ((u64)d[1] >> 2) | ((u64)d[2] << 60);
  r.v[2] = ((u64)d[2] >> 4) | ((u64)d[3] << 58);
  r.v[3] = ((u64)d[3] >> 6) | ((u64)d[4] << 56);
  return r;
}

// ------------------------------------------------------------------ curve (y^2 = x^3 + 7)
KP_HD KP_INLINE jac jac_inf() { jac r; r.x = fe_one(); r.y = fe_one(); r.z = fe_zero(); return r; }
KP_HD KP_INLINE bool jac_is_inf(const jac& p) { return fe_is_zero(p.z); }
KP_HD KP_INLINE jac jac_from_aff(const fe& x, const fe& y) { jac r; r.x = x; r.y = y; r.z = fe_one(); return r; }

KP_HD jac jac_double(const jac& p) {
  if (fe_is_zero(p.z) || fe_is_zero(p.y)) return jac_inf();
  fe A = fe_sqr(p.x), B = fe_sqr(p.y), C = fe_sqr(B);
  fe t = fe_sqr(fe_add(p.x, B));
  t = fe_sub(fe_sub(t, A), C);
  fe D = fe_add(t, t);
  fe E = fe_add(fe_add(A, A), A);
  fe F = fe_sqr(E);
  jac r;
  r.x = fe_sub(F, fe_add(D, D));
  fe C8 = fe_add(C, C); C8 = fe_add(C8, C8); C8 = fe_add(C8, C8);
  r.y = fe_sub(fe_mul(E, fe_sub(D, r.x)), C8);
  fe z = fe_mul(p.y, p.z);
  r.z = fe_add(z, z);
  return r;
}

// Jacobian + affine (madd-2007-bl) with the exceptional cases handled.
KP_HD jac jac_add_aff(const jac& p, const fe& qx, const fe& qy) {
  if (fe_is_zero(p.z)) return jac_from_aff(qx, qy);
  fe z1z1 = fe_sqr(p.z);
  fe u2 = fe_mul(qx, z1z1);
  fe s2 = fe_mul(qy, fe_mul(p.z, z1z1));
  fe h = fe_sub(u2, p.x);
  fe r = fe_sub(s2, p.y); r = fe_add(r, r);
  if (fe_is_zero(h)) return fe_is_zero(r) ? jac_double(p) : jac_inf();
  fe hh = fe_sqr(h);
  fe i = fe_add(hh, hh); i = fe_add(i, i);
  fe j = fe_mul(h, i);
  fe v = fe_mul(p.x, i);
  jac o;
  o.x = fe_sub(fe_sub(fe_sqr(r), j), fe_add(v, v));
  fe y1j = fe_mul(p.y, j);
  o.y = fe_sub(fe_mul(r, fe_sub(v, o.x)), fe_add(y1j, y1j));
  fe z = fe_mul(p.z, h);
  o.z = fe_add(z, z);
  return o;
}

KP_HD bool jac_to_aff(const jac& p, aff* out) {
  if (fe_is_zero(p.z)) return false;
  fe zi = fe_inv(p.z);
  fe zi2 = fe_sqr(zi);
  out->x = fe_mul(p.x, zi2);
  out->y = fe_mul(p.y, fe_mul(zi2, zi));
  return true;
}

KP_HD KP_INLINE aff secp_g() {
  aff g;
  g.x.v[0] = 0x59F2815B16F81798ULL; g.x.v[1] = 0x029BFCDB2DCE28D9ULL;
  g.x.v[2] = 0x55A06295CE870B07ULL; g.x.v[3] = 0x79BE667EF9DCBBACULL;
  g.y.v[0] = 0x9C47D08FFB10D4B8ULL; g.y.v[1] = 0xFD17B448A6855419ULL;
  g.y.v[2] = 0x5DA4FBFC0E1108A8ULL; g.y.v[3] = 0x483ADA7726A3C465ULL;
  return g;
}

// k*G for a 256-bit scalar (little-endian limbs). Returns false for k == 0 (mod n) / infinity.
KP_HD bool scalar_mul_g(const u64 k[4], aff* out) {
  aff g = secp_g();
  jac r = jac_inf();
  for (int bit = 255; bit >= 0; bit--) {
    r = jac_double(r);
    if ((k[bit >> 6] >> (bit & 63)) & 1) r = jac_add_aff(r, g.x, g.y);
  }
  return jac_to_aff(r, out);
}

// ------------------------------------------------------------------ SHA-256 / RIPEMD-160
KP_HD KP_INLINE u32 kp_rotr(u32 x, int n) { return (x >> n) | (x << (32 - n)); }
KP_HD KP_INLINE u32 kp_rotl(u32 x, int n) { return (x << n) | (x >> (32 - n)); }
KP_HD KP_INLINE u32 kp_bswap(u32 x) {
  return (x >> 24) | ((x >> 8) & 0xFF00u) | ((x << 8) & 0xFF0000u) | (x << 24);
}

// One SHA-256 block, message words already big-endian-loaded in w[0..15].
KP_HD void sha256_compress_portable(const u32 in[16], u32 out[8]) {
  const u32 K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
  u32 w[64];
  KP_UNROLL for (int i = 0; i < 16; i++) w[i] = in[i];
  KP_UNROLL for (int i = 16; i < 64; i++) {
    u32 s0 = kp_rotr(w[i - 15], 7) ^ kp_rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
    u32 s1 = kp_rotr(w[i - 2], 17) ^ kp_rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  u32 a = 0x6a09e667, b = 0xbb67ae85, c = 0x3c6ef372, d = 0xa54ff53a;
  u32 e = 0x510e527f, f = 0x9b05688c, g = 0x1f83d9ab, h = 0x5be0cd19;
  KP_UNROLL for (int i = 0; i < 64; i++) {
    u32 S1 = kp_rotr(e, 6) ^ kp_rotr(e, 11) ^ kp_rotr(e, 25);
    u32 ch = (e & f) ^ (~e & g);
    u32 t1 = h + S1 + ch + K[i] + w[i];
    u32 S0 = kp_rotr(a, 2) ^ kp_rotr(a, 13) ^ kp_rotr(a, 22);
    u32 mj = (a & b) ^ (a & c) ^ (b & c);
    u32 t2 = S0 + mj;
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  out[0] = a + 0x6a09e667; out[1] = b + 0xbb67ae85; out[2] = c + 0x3c6ef372; out[3] = d + 0xa54ff53a;
  out[4] = e + 0x510e527f; out[5] = f + 0x9b05688c; out[6] = g + 0x1f83d9ab; out[7] = h + 0x5be0cd19;
}

#ifdef KP_CPU_ACCEL
// The same block with the SHA-256 instructions (cpuid "sha"). The words are loaded as they are: lane k of each 4-word group
// is word k, which is the order sha256msg1/msg2 and sha256rnds2 want, so no byte swap. The state starts at the standard
// initial values in the ABEF/CDGH layout, and the output adds them back, like the portable code does.
KP_TARGET("sha,sse4.1,ssse3") static void sha256_compress_ni(const u32 in[16], u32 out[8]) {
  alignas(16) static const u32 K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
  const __m128i iv_abcd = _mm_set_epi32((int)0xa54ff53a, (int)0x3c6ef372, (int)0xbb67ae85, 0x6a09e667);
  const __m128i iv_efgh = _mm_set_epi32((int)0x5be0cd19, (int)0x1f83d9ab, (int)0x9b05688c, 0x510e527f);
  __m128i tmp = _mm_shuffle_epi32(iv_abcd, 0xB1);          // CDAB
  __m128i s1 = _mm_shuffle_epi32(iv_efgh, 0x1B);           // EFGH
  __m128i s0 = _mm_alignr_epi8(tmp, s1, 8);                // ABEF
  s1 = _mm_blend_epi16(s1, tmp, 0xF0);                     // CDGH
  __m128i m[4];
  for (int i = 0; i < 4; i++) m[i] = _mm_loadu_si128((const __m128i*)(in + 4 * i));
  for (int g = 0; g < 16; g++) {
    if (g >= 4) {   // words 4g..4g+3 from the four groups before
      __m128i& w = m[g & 3];
      w = _mm_sha256msg2_epu32(_mm_add_epi32(_mm_sha256msg1_epu32(w, m[(g + 1) & 3]), _mm_alignr_epi8(m[(g + 3) & 3], m[(g + 2) & 3], 4)), m[(g + 3) & 3]);
    }
    __m128i k = _mm_add_epi32(m[g & 3], _mm_load_si128((const __m128i*)(K + 4 * g)));
    s1 = _mm_sha256rnds2_epu32(s1, s0, k);
    k = _mm_shuffle_epi32(k, 0x0E);
    s0 = _mm_sha256rnds2_epu32(s0, s1, k);
  }
  tmp = _mm_shuffle_epi32(s0, 0x1B);                       // FEBA
  s1 = _mm_shuffle_epi32(s1, 0xB1);                        // DCHG
  s0 = _mm_blend_epi16(tmp, s1, 0xF0);                     // DCBA
  s1 = _mm_alignr_epi8(s1, tmp, 8);                        // HGFE
  _mm_storeu_si128((__m128i*)out, _mm_add_epi32(s0, iv_abcd));
  _mm_storeu_si128((__m128i*)(out + 4), _mm_add_epi32(s1, iv_efgh));
}
#endif
KP_HD KP_INLINE void sha256_compress(const u32 in[16], u32 out[8]) {
#ifdef KP_CPU_ACCEL
  if (kp_use_sha) { sha256_compress_ni(in, out); return; }
#endif
  sha256_compress_portable(in, out);
}

// SHA-256 of the 33-byte compressed public key (prefix || x big-endian). Output: 8 big-endian words.
KP_HD void sha256_pub33(u32 prefix, const fe& x, u32 out[8]) {
  u32 X[8];
  X[0] = (u32)(x.v[3] >> 32); X[1] = (u32)x.v[3];
  X[2] = (u32)(x.v[2] >> 32); X[3] = (u32)x.v[2];
  X[4] = (u32)(x.v[1] >> 32); X[5] = (u32)x.v[1];
  X[6] = (u32)(x.v[0] >> 32); X[7] = (u32)x.v[0];
  u32 w[16];
  w[0] = (prefix << 24) | (X[0] >> 8);
  KP_UNROLL for (int i = 1; i < 8; i++) w[i] = (X[i - 1] << 24) | (X[i] >> 8);
  w[8] = (X[7] << 24) | 0x00800000u;             // last x byte, then the 0x80 pad byte
  KP_UNROLL for (int i = 9; i < 15; i++) w[i] = 0;
  w[15] = 33 * 8;
  sha256_compress(w, out);
}

// RIPEMD-160 of a 32-byte message given as 8 little-endian words. Output: 5 little-endian words.
KP_HD void ripemd160_32(const u32 m[8], u32 out[5]) {
  const uint8_t RL[80] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
                          7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
                          3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
                          1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
                          4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13};
  const uint8_t RR[80] = {5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
                          6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
                          15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
                          8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
                          12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11};
  const uint8_t SL[80] = {11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
                          7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
                          11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
                          11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
                          9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6};
  const uint8_t SR[80] = {8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
                          9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
                          9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
                          15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
                          8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11};
  const u32 KL[5] = {0x00000000u, 0x5A827999u, 0x6ED9EBA1u, 0x8F1BBCDCu, 0xA953FD4Eu};
  const u32 KR[5] = {0x50A28BE6u, 0x5C4DD124u, 0x6D703EF3u, 0x7A6D76E9u, 0x00000000u};
  u32 X[16];
  KP_UNROLL for (int i = 0; i < 8; i++) X[i] = m[i];
  X[8] = 0x80u;
  KP_UNROLL for (int i = 9; i < 14; i++) X[i] = 0;
  X[14] = 256; X[15] = 0;

  u32 al = 0x67452301u, bl = 0xEFCDAB89u, cl = 0x98BADCFEu, dl = 0x10325476u, el = 0xC3D2E1F0u;
  u32 ar = al, br = bl, cr = cl, dr = dl, er = el;
  KP_UNROLL for (int j = 0; j < 80; j++) {
    const int rnd = j >> 4;
    u32 fl, fr;
    switch (rnd) {
      case 0: fl = bl ^ cl ^ dl;            fr = br ^ (cr | ~dr); break;
      case 1: fl = (bl & cl) | (~bl & dl);  fr = (br & dr) | (cr & ~dr); break;
      case 2: fl = (bl | ~cl) ^ dl;         fr = (br | ~cr) ^ dr; break;
      case 3: fl = (bl & dl) | (cl & ~dl);  fr = (br & cr) | (~br & dr); break;
      default: fl = bl ^ (cl | ~dl);        fr = br ^ cr ^ dr; break;
    }
    u32 t = kp_rotl(al + fl + X[RL[j]] + KL[rnd], SL[j]) + el;
    al = el; el = dl; dl = kp_rotl(cl, 10); cl = bl; bl = t;
    t = kp_rotl(ar + fr + X[RR[j]] + KR[rnd], SR[j]) + er;
    ar = er; er = dr; dr = kp_rotl(cr, 10); cr = br; br = t;
  }
  u32 t = 0xEFCDAB89u + cl + dr;
  out[1] = 0x98BADCFEu + dl + er;
  out[2] = 0x10325476u + el + ar;
  out[3] = 0xC3D2E1F0u + al + br;
  out[4] = 0x67452301u + bl + cr;
  out[0] = t;
}

// hash160 of the compressed pubkey (prefix 02/03 + x). Output: 5 little-endian words, i.e. word i
// is the little-endian load of digest bytes [4i, 4i+4).
KP_HD KP_INLINE void hash160_pub(u32 prefix, const fe& x, u32 out[5]) {
  u32 s[8];
  sha256_pub33(prefix, x, s);
  u32 m[8];
  KP_UNROLL for (int i = 0; i < 8; i++) m[i] = kp_bswap(s[i]);   // digest bytes -> LE words
  ripemd160_32(m, out);
}

// The five RIPEMD-160 round functions of each line (rnd is a constant once the step loops are unrolled).
KP_HD KP_INLINE u32 rmd_fl(int rnd, u32 b, u32 c, u32 d) {
  switch (rnd) {
    case 0: return b ^ c ^ d;
    case 1: return (b & c) | (~b & d);
    case 2: return (b | ~c) ^ d;
    case 3: return (b & d) | (c & ~d);
    default: return b ^ (c | ~d);
  }
}
KP_HD KP_INLINE u32 rmd_fr(int rnd, u32 b, u32 c, u32 d) {
  switch (rnd) {
    case 0: return b ^ (c | ~d);
    case 1: return (b & d) | (c & ~d);
    case 2: return (b | ~c) ^ d;
    case 3: return (b & c) | (~b & d);
    default: return b ^ c ^ d;
  }
}

// The puzzle search's compare: hash160(prefix || x) == target (5 little-endian words, like hash160_pub's output).
// The same SHA-256 and RIPEMD-160 as hash160_pub, but output word 2 is 0x10325476 + rotl(left t of step 76, 10) +
// rotl(right t of step 75, 10), known 3 left and 4 right steps before the end: all but one key in 2^32 stop there.
// A word-2 match finishes the hash and compares all 5 words. hash160_pub and ripemd160_32 stay the plain reference
// (vanity, CPU verification, tests); tests/unit_test.cpp checks that the two agree.
KP_HD KP_INLINE bool hash160_pub_match(u32 prefix, const fe& x, const u32 target[5]) {
  const uint8_t RL[80] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
                          7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
                          3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
                          1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2,
                          4, 0, 5, 9, 7, 12, 2, 10, 14, 1, 3, 8, 11, 6, 15, 13};
  const uint8_t RR[80] = {5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
                          6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
                          15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
                          8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14,
                          12, 15, 10, 4, 1, 5, 8, 7, 6, 2, 13, 14, 0, 3, 9, 11};
  const uint8_t SL[80] = {11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
                          7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
                          11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
                          11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12,
                          9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6};
  const uint8_t SR[80] = {8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
                          9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
                          9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
                          15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8,
                          8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11};
  const u32 KL[5] = {0x00000000u, 0x5A827999u, 0x6ED9EBA1u, 0x8F1BBCDCu, 0xA953FD4Eu};
  const u32 KR[5] = {0x50A28BE6u, 0x5C4DD124u, 0x6D703EF3u, 0x7A6D76E9u, 0x00000000u};
  u32 s[8];
  sha256_pub33(prefix, x, s);
  u32 X[16];
  KP_UNROLL for (int i = 0; i < 8; i++) X[i] = kp_bswap(s[i]);   // digest bytes -> LE words
  X[8] = 0x80u;
  KP_UNROLL for (int i = 9; i < 14; i++) X[i] = 0;
  X[14] = 256; X[15] = 0;

  u32 al = 0x67452301u, bl = 0xEFCDAB89u, cl = 0x98BADCFEu, dl = 0x10325476u, el = 0xC3D2E1F0u;
  u32 ar = al, br = bl, cr = cl, dr = dl, er = el;
  // left steps 0..76, right steps 0..75
  KP_UNROLL for (int j = 0; j < 77; j++) {
    const int rnd = j >> 4;
    u32 t = kp_rotl(al + rmd_fl(rnd, bl, cl, dl) + X[RL[j]] + KL[rnd], SL[j]) + el;
    al = el; el = dl; dl = kp_rotl(cl, 10); cl = bl; bl = t;
    if (j < 76) {
      t = kp_rotl(ar + rmd_fr(rnd, br, cr, dr) + X[RR[j]] + KR[rnd], SR[j]) + er;
      ar = er; er = dr; dr = kp_rotl(cr, 10); cr = br; br = t;
    }
  }
  // bl is the left t of step 76, br the right t of step 75: together they fix output word 2
  if (0x10325476u + kp_rotl(bl, 10) + kp_rotl(br, 10) != target[2]) return false;
  // the rare word-2 match: left steps 77..79, right steps 76..79, then all 5 words
  KP_UNROLL for (int j = 76; j < 80; j++) {
    u32 t;
    if (j > 76) {
      t = kp_rotl(al + rmd_fl(4, bl, cl, dl) + X[RL[j]] + KL[4], SL[j]) + el;
      al = el; el = dl; dl = kp_rotl(cl, 10); cl = bl; bl = t;
    }
    t = kp_rotl(ar + rmd_fr(4, br, cr, dr) + X[RR[j]] + KR[4], SR[j]) + er;
    ar = er; er = dr; dr = kp_rotl(cr, 10); cr = br; br = t;
  }
  return 0xEFCDAB89u + cl + dr == target[0] && 0x98BADCFEu + dl + er == target[1] && 0x10325476u + el + ar == target[2] &&
         0xC3D2E1F0u + al + br == target[3] && 0x67452301u + bl + cr == target[4];
}

// Closest call: how many leading bits of hash160 `h` equal those of `target`, reading the 20 bytes in order, most
// significant bit first (0..160). Both are 5 little-endian words, like hash160_pub's output; the byte swap puts byte 0
// of each word in the top bits. Host and device, so the GPU's count and the CPU check cannot drift apart.
KP_HD KP_INLINE u32 cc_bits(const u32 h[5], const u32 target[5]) {
  for (int i = 0; i < 5; i++) {
    const u32 d = kp_bswap(h[i]) ^ kp_bswap(target[i]);
    if (d) return (u32)(32 * i + kp_clz((uint32_t)d));
  }
  return 160;
}

// ------------------------------------------------------------------ vanity helpers (P2PKH address pieces)
// Checksum of the mainnet P2PKH payload 0x00||hash160: the first 4 bytes of SHA256(SHA256(payload)), as one
// big-endian word. `h` is hash160 as 5 little-endian words (the hash160_pub output).
KP_HD u32 payload_checksum(const u32 h[5]) {
  unsigned char m[24];
  m[0] = 0;
  for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) m[1 + 4 * i + j] = (unsigned char)(h[i] >> (8 * j));
  m[21] = 0x80; m[22] = 0; m[23] = 0;
  u32 w[16];
  for (int i = 0; i < 6; i++) w[i] = ((u32)m[4 * i] << 24) | ((u32)m[4 * i + 1] << 16) | ((u32)m[4 * i + 2] << 8) | (u32)m[4 * i + 3];
  for (int i = 6; i < 15; i++) w[i] = 0;
  w[15] = 21 * 8;
  u32 s1[8]; sha256_compress(w, s1);
  u32 v[16];
  for (int i = 0; i < 8; i++) v[i] = s1[i];
  v[8] = 0x80000000u;
  for (int i = 9; i < 15; i++) v[i] = 0;
  v[15] = 32 * 8;
  u32 s2[8]; sha256_compress(v, s2);
  return s2[0];
}

// The 25-byte payload as an integer (the version byte is zero, so it is hash160 || checksum, 192 bits), modulo `mod`.
// `mod` must be below 2^47 so the 16-bit Horner step cannot overflow 64 bits.
KP_HD u64 payload_mod(const u32 h[5], u32 cks, u64 mod) {
  u64 r = 0;
  for (int i = 0; i < 5; i++) {
    r = ((r << 16) | ((h[i] >> 0) & 0xFFu) << 8 | ((h[i] >> 8) & 0xFFu)) % mod;
    r = ((r << 16) | ((h[i] >> 16) & 0xFFu) << 8 | ((h[i] >> 24) & 0xFFu)) % mod;
  }
  r = ((r << 16) | (u64)(cks >> 16)) % mod;
  r = ((r << 16) | (u64)(cks & 0xFFFFu)) % mod;
  return r;
}
