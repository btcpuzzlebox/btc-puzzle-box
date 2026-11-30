// kp_u128 (the Windows 128-bit type, native/src/u128.h) against GCC's unsigned __int128, on random and edge values.
// Build: g++ -O2 -std=c++17 -w -o u128_test u128_test.cpp && ./u128_test
#include <cstdio>
#include <random>
#include "../src/fe.h"
typedef unsigned __int128 n128;
static n128 N(kp_u128 a) { return ((n128)a.hi << 64) | a.lo; }
static kp_u128 K(n128 a) { return kp_u128::make((u64)(a >> 64), (u64)a); }
static int fails = 0;
static void eq(n128 want, kp_u128 got, const char* op) { if (want != N(got) && fails++ < 10) printf("FAIL %s\n", op); }
int main() {
  std::mt19937_64 r(12345);
  const u64 edge[] = {0, 1, 2, 9, 10, 15, 0xFFFFFFFFull, 0x100000000ull, 0x8000000000000000ull, ~0ull, 0x1000003D1ull};
  auto pick = [&](int i) -> n128 {
    switch (i % 4) { case 0: return ((n128)r() << 64) | r(); case 1: return r();
      case 2: return ((n128)edge[r() % 11] << 64) | edge[r() % 11]; default: return (n128)edge[r() % 11]; } };
  for (int i = 0; i < 200000; i++) {
    const n128 a = pick(i), b = pick(i / 4 + 1); const kp_u128 A = K(a), B = K(b); const int s = (int)(r() % 140);
    eq(a + b, A + B, "+"); eq(a - b, A - B, "-"); eq(a * b, A * B, "*");
    eq(a | b, A | B, "|"); eq(a & b, A & B, "&"); eq(a ^ b, A ^ B, "^"); eq(~a, ~A, "~");
    eq(s >= 128 ? 0 : a << s, A << s, "<<"); eq(s >= 128 ? 0 : a >> s, A >> s, ">>");
    if (b) { eq(a / b, A / B, "/"); eq(a % b, A % B, "%"); }
    if ((a < b) != (A < B) || (a == b) != (A == B) || (a >= b) != (A >= B)) { if (fails++ < 10) printf("FAIL compare\n"); }
    if ((u64)a != (u64)A || (bool)a != (bool)A) { if (fails++ < 10) printf("FAIL cast\n"); }
    // to double: used only for speed figures; two roundings may differ from __int128's one by an ulp
    const double d = (double)a, D = (double)A; if ((d > D ? d - D : D - d) > d * 2.3e-16 && fails++ < 10) printf("FAIL double\n");
    const u64 x = r(), y = r(); if (kp_mulhi64(x, y) != (u64)(((n128)x * y) >> 64) && fails++ < 10) printf("FAIL mulhi\n");
  }
  eq((n128)(u64)-1, kp_u128(-1) & kp_u128(~0ull), "signed ctor");
  if (N(kp_u128(-1)) != ~(n128)0) { fails++; printf("FAIL -1\n"); }
  for (int k = 0; k < 64; k++) if (kp_clz64(1ull << k) != 63 - k) { fails++; printf("FAIL clz %d\n", k); }
  for (int k = 0; k < 1000; k++) { const uint32_t v = (uint32_t)r(); if (kp_popcount32(v) != __builtin_popcount(v)) { fails++; printf("FAIL popcount\n"); break; } }
  printf(fails ? "u128: %d FAILURES\n" : "u128: all checks passed\n", fails);
  return fails ? 1 : 0;
}
