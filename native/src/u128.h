// 128-bit unsigned integer for the worker. GCC and Clang (Linux, also under nvcc) have unsigned __int128, which is
// what u128 is there: nothing changes for the Linux build. MSVC (Windows, also as nvcc's host compiler) has none, so
// there u128 is kp_u128 below: two 64-bit halves with the same arithmetic, modulo 2^128. kp_u128 is always compiled,
// so tests/u128_test.cpp checks it against unsigned __int128 on Linux, and PUZZLEBOX_U128_STRUCT forces it in a Linux
// build (make test U128=struct) to run the whole worker test suite on it.
// Needs u64, KP_HD and KP_INLINE (fe.h defines them before including this).
#pragma once
#include <type_traits>
#if defined(_MSC_VER) && !defined(__CUDA_ARCH__)
#include <intrin.h>
#endif

// high 64 bits of a 64x64-bit product
KP_HD KP_INLINE u64 kp_mulhi64(u64 a, u64 b) {
#if defined(__CUDA_ARCH__)
  return __umul64hi(a, b);
#elif defined(_MSC_VER) && defined(_M_X64)
  return __umulh(a, b);
#else
  const u64 al = (uint32_t)a, ah = a >> 32, bl = (uint32_t)b, bh = b >> 32;
  const u64 ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
  const u64 mid = (ll >> 32) + (uint32_t)lh + (uint32_t)hl;
  return hh + (lh >> 32) + (hl >> 32) + (mid >> 32);
#endif
}

struct kp_u128 {
  u64 lo, hi;
  KP_HD KP_INLINE kp_u128() : lo(0), hi(0) {}
  template <typename T, typename = typename std::enable_if<std::is_integral<T>::value>::type>
  KP_HD KP_INLINE kp_u128(T v) : lo((u64)v), hi((std::is_signed<T>::value && v < 0) ? ~0ULL : 0) {}
  KP_HD KP_INLINE static kp_u128 make(u64 h, u64 l) { kp_u128 r; r.hi = h; r.lo = l; return r; }

  template <typename T, typename = typename std::enable_if<std::is_integral<T>::value>::type>
  KP_HD KP_INLINE explicit operator T() const { return (T)lo; }
  KP_HD KP_INLINE explicit operator bool() const { return (lo | hi) != 0; }
  KP_HD KP_INLINE explicit operator double() const { return (double)hi * 18446744073709551616.0 + (double)lo; }

  KP_HD KP_INLINE friend kp_u128 operator+(kp_u128 a, kp_u128 b) { const u64 l = a.lo + b.lo; return make(a.hi + b.hi + (l < a.lo), l); }
  KP_HD KP_INLINE friend kp_u128 operator-(kp_u128 a, kp_u128 b) { return make(a.hi - b.hi - (a.lo < b.lo), a.lo - b.lo); }
  KP_HD KP_INLINE friend kp_u128 operator*(kp_u128 a, kp_u128 b) {
    return make(kp_mulhi64(a.lo, b.lo) + a.lo * b.hi + a.hi * b.lo, a.lo * b.lo);
  }
  KP_HD KP_INLINE friend kp_u128 operator|(kp_u128 a, kp_u128 b) { return make(a.hi | b.hi, a.lo | b.lo); }
  KP_HD KP_INLINE friend kp_u128 operator&(kp_u128 a, kp_u128 b) { return make(a.hi & b.hi, a.lo & b.lo); }
  KP_HD KP_INLINE friend kp_u128 operator^(kp_u128 a, kp_u128 b) { return make(a.hi ^ b.hi, a.lo ^ b.lo); }
  KP_HD KP_INLINE kp_u128 operator~() const { return make(~hi, ~lo); }
  KP_HD KP_INLINE friend kp_u128 operator<<(kp_u128 a, int n) {
    if (n <= 0) return a; if (n >= 128) return kp_u128();
    if (n >= 64) return make(a.lo << (n - 64), 0);
    return make((a.hi << n) | (a.lo >> (64 - n)), a.lo << n);
  }
  KP_HD KP_INLINE friend kp_u128 operator>>(kp_u128 a, int n) {
    if (n <= 0) return a; if (n >= 128) return kp_u128();
    if (n >= 64) return make(0, a.hi >> (n - 64));
    return make(a.hi >> n, (a.lo >> n) | (a.hi << (64 - n)));
  }
  KP_HD KP_INLINE friend bool operator==(kp_u128 a, kp_u128 b) { return a.lo == b.lo && a.hi == b.hi; }
  KP_HD KP_INLINE friend bool operator!=(kp_u128 a, kp_u128 b) { return !(a == b); }
  KP_HD KP_INLINE friend bool operator<(kp_u128 a, kp_u128 b) { return a.hi != b.hi ? a.hi < b.hi : a.lo < b.lo; }
  KP_HD KP_INLINE friend bool operator>(kp_u128 a, kp_u128 b) { return b < a; }
  KP_HD KP_INLINE friend bool operator<=(kp_u128 a, kp_u128 b) { return !(b < a); }
  KP_HD KP_INLINE friend bool operator>=(kp_u128 a, kp_u128 b) { return !(a < b); }
  // division by shift and subtract: only the host's bookkeeping divides (decimal output, random chunk offsets)
  KP_HD static void divmod(kp_u128 n, kp_u128 d, kp_u128& q, kp_u128& r) {
    q = kp_u128(); r = kp_u128();
    if (!d) return;   // like unsigned __int128, dividing by zero is the caller's bug; here it yields 0
    for (int i = 127; i >= 0; i--) {
      r = r << 1; r.lo |= (i >= 64 ? n.hi >> (i - 64) : n.lo >> i) & 1;
      if (r >= d) { r = r - d; if (i >= 64) q.hi |= 1ULL << (i - 64); else q.lo |= 1ULL << i; }
    }
  }
  KP_HD friend kp_u128 operator/(kp_u128 a, kp_u128 b) { kp_u128 q, r; divmod(a, b, q, r); return q; }
  KP_HD friend kp_u128 operator%(kp_u128 a, kp_u128 b) { kp_u128 q, r; divmod(a, b, q, r); return r; }

  KP_HD KP_INLINE kp_u128& operator+=(kp_u128 b) { return *this = *this + b; }
  KP_HD KP_INLINE kp_u128& operator-=(kp_u128 b) { return *this = *this - b; }
  KP_HD KP_INLINE kp_u128& operator*=(kp_u128 b) { return *this = *this * b; }
  KP_HD KP_INLINE kp_u128& operator/=(kp_u128 b) { return *this = *this / b; }
  KP_HD KP_INLINE kp_u128& operator%=(kp_u128 b) { return *this = *this % b; }
  KP_HD KP_INLINE kp_u128& operator|=(kp_u128 b) { return *this = *this | b; }
  KP_HD KP_INLINE kp_u128& operator&=(kp_u128 b) { return *this = *this & b; }
  KP_HD KP_INLINE kp_u128& operator<<=(int n) { return *this = *this << n; }
  KP_HD KP_INLINE kp_u128& operator>>=(int n) { return *this = *this >> n; }
};

#if defined(_MSC_VER) || defined(PUZZLEBOX_U128_STRUCT)
typedef kp_u128 u128;
#else
typedef unsigned __int128 u128;
#endif

// portable bit helpers (GCC builtins are not in MSVC)
KP_HD KP_INLINE int kp_popcount32(uint32_t v) {
#if defined(__CUDA_ARCH__)
  return __popc(v);
#elif defined(_MSC_VER)
  v = v - ((v >> 1) & 0x55555555u); v = (v & 0x33333333u) + ((v >> 2) & 0x33333333u);
  return (int)((((v + (v >> 4)) & 0x0F0F0F0Fu) * 0x01010101u) >> 24);
#else
  return __builtin_popcount(v);
#endif
}
// count of leading zero bits of a 32-bit word; v must not be 0
KP_HD KP_INLINE int kp_clz(uint32_t v) {
#if defined(__CUDA_ARCH__)
  return __clz((int)v);
#elif defined(_MSC_VER)
  unsigned long i; _BitScanReverse(&i, v); return 31 - (int)i;
#else
  return __builtin_clz(v);
#endif
}
// count of leading zero bits; v must not be 0
inline int kp_clz64(u64 v) {
#if defined(_MSC_VER)
  unsigned long i; _BitScanReverse64(&i, v); return 63 - (int)i;
#else
  return __builtin_clzll(v);
#endif
}
