// secp256k1 field + point arithmetic and hash160 for the Vulkan engine (AMD, Intel; NVIDIA too, for testing).
// A port of native/src/fe.h, function for function, to GLSL with 32-bit limbs: AMD and Intel GPUs multiply 32-bit
// words natively and emulate 64-bit ones, so umulExtended / uaddCarry / usubBorrow are the fast path there.
// The memory layout is the same as fe.h's: four little-endian 64-bit limbs ARE eight little-endian 32-bit limbs, so
// the constants, thread state and hit buffers are shared with the C++ host byte for byte.
// Correctness: the worker's self-test (known answers at every start) and the GPU-vs-CPU differential test
// (puzzlebox-vulkan --difftest) run this code against the CPU reference.

struct FE { uint v[8]; };            // little-endian 32-bit limbs, always fully reduced (< p) between operations
struct Aff { FE x; FE y; };
struct Jac { FE x; FE y; FE z; };    // z == 0 means the point at infinity

// p = 2^256 - 2^32 - 977: limbs 0xFFFFFC2F, 0xFFFFFFFE, then six 0xFFFFFFFF.  C = 2^256 mod p = 2^32 + 977.
const uint P_0 = 0xFFFFFC2Fu, P_1 = 0xFFFFFFFEu, C_0 = 0x3D1u;

FE fe_zero() { FE r; for (int i = 0; i < 8; i++) r.v[i] = 0u; return r; }
FE fe_one()  { FE r = fe_zero(); r.v[0] = 1u; return r; }
bool fe_is_zero(FE a) { uint o = 0u; for (int i = 0; i < 8; i++) o |= a.v[i]; return o == 0u; }
bool fe_eq(FE a, FE b) { uint o = 0u; for (int i = 0; i < 8; i++) o |= a.v[i] ^ b.v[i]; return o == 0u; }
bool fe_ge_p(FE a) {
  for (int i = 7; i >= 2; i--) if (a.v[i] != 0xFFFFFFFFu) return false;
  return a.v[1] > P_1 || (a.v[1] == P_1 && a.v[0] >= P_0);
}
// r += C modulo 2^256 (final carry dropped). Used to subtract p: x - p == x + C - 2^256.
void fe_add_c(inout FE r) {
  uint c, c1, c2;
  r.v[0] = uaddCarry(r.v[0], C_0, c);
  r.v[1] = uaddCarry(r.v[1], 1u, c1);
  r.v[1] = uaddCarry(r.v[1], c, c2);
  c = c1 + c2;
  for (int i = 2; i < 8; i++) r.v[i] = uaddCarry(r.v[i], c, c);
}
// r -= C modulo 2^256. Used to add p: x + p == x - C + 2^256.
void fe_sub_c(inout FE r) {
  uint b, b1, b2;
  r.v[0] = usubBorrow(r.v[0], C_0, b);
  r.v[1] = usubBorrow(r.v[1], 1u, b1);
  r.v[1] = usubBorrow(r.v[1], b, b2);
  b = b1 + b2;
  for (int i = 2; i < 8; i++) r.v[i] = usubBorrow(r.v[i], b, b);
}

FE fe_add(FE a, FE b) {
  FE r; uint c = 0u;
  for (int i = 0; i < 8; i++) { uint c1, c2; uint s = uaddCarry(a.v[i], b.v[i], c1); r.v[i] = uaddCarry(s, c, c2); c = c1 + c2; }
  if (c != 0u || fe_ge_p(r)) fe_add_c(r);
  return r;
}
FE fe_sub(FE a, FE b) {
  FE r; uint br = 0u;
  for (int i = 0; i < 8; i++) { uint b1, b2; uint d = usubBorrow(a.v[i], b.v[i], b1); r.v[i] = usubBorrow(d, br, b2); br = b1 + b2; }
  if (br != 0u) fe_sub_c(r);
  return r;
}
FE fe_neg(FE a) {
  if (fe_is_zero(a)) return a;
  FE p; p.v[0] = P_0; p.v[1] = P_1; for (int i = 2; i < 8; i++) p.v[i] = 0xFFFFFFFFu;
  FE r; uint br = 0u;
  for (int i = 0; i < 8; i++) { uint b1, b2; uint d = usubBorrow(p.v[i], a.v[i], b1); r.v[i] = usubBorrow(d, br, b2); br = b1 + b2; }
  return r;
}

// 512-bit value (16 little-endian limbs) -> reduced field element, folding the high half with 2^256 = C (mod p):
// L + H*2^256 == L + H*977 + H*2^32.
FE fe_reduce512(uint t[16]) {
  FE r; uint64_t acc = 0ul;
  for (int i = 0; i < 8; i++) {
    uint hi, lo; umulExtended(t[8 + i], 977u, hi, lo);
    acc += uint64_t(t[i]) + ((uint64_t(hi) << 32) | uint64_t(lo)) + (i > 0 ? uint64_t(t[7 + i]) : 0ul);   // < 2^44
    r.v[i] = uint(acc); acc >>= 32;
  }
  uint64_t e = acc + uint64_t(t[15]);          // what spilled past 2^256 (H[7] lands in limb 8): < 2^45
  acc = uint64_t(r.v[0]) + e * 977ul;           r.v[0] = uint(acc); acc >>= 32;
  acc += uint64_t(r.v[1]) + (e & 0xFFFFFFFFul); r.v[1] = uint(acc); acc >>= 32;
  acc += uint64_t(r.v[2]) + (e >> 32);          r.v[2] = uint(acc); acc >>= 32;
  for (int i = 3; i < 8; i++) { acc += uint64_t(r.v[i]); r.v[i] = uint(acc); acc >>= 32; }
  if (acc != 0ul) fe_add_c(r);                  // wrapped past 2^256 once more: the value is tiny, adding C cannot wrap again
  if (fe_ge_p(r)) fe_add_c(r);
  return r;
}

// 256x256 -> 512 schoolbook on 32-bit limbs, then reduce. a*b + t + carry < 2^64, so the carry word never overflows.
FE fe_mul(FE a, FE b) {
  uint t[16];
  for (int i = 0; i < 16; i++) t[i] = 0u;
  for (int i = 0; i < 8; i++) {
    uint carry = 0u;
    for (int j = 0; j < 8; j++) {
      uint hi, lo, c1, c2;
      umulExtended(a.v[i], b.v[j], hi, lo);
      lo = uaddCarry(lo, t[i + j], c1);
      lo = uaddCarry(lo, carry, c2);
      t[i + j] = lo;
      carry = hi + c1 + c2;
    }
    t[i + 8] = carry;
  }
  return fe_reduce512(t);
}
FE fe_sqr(FE a) { return fe_mul(a, a); }
FE fe_sqr_n(FE a, int n) { for (int i = 0; i < n; i++) a = fe_sqr(a); return a; }

// a^(p-2) with the standard secp256k1 addition chain (255 squarings, 15 multiplications).
FE fe_inv(FE a) {
  FE x2 = fe_mul(fe_sqr(a), a);
  FE x3 = fe_mul(fe_sqr(x2), a);
  FE x6 = fe_mul(fe_sqr_n(x3, 3), x3);
  FE x9 = fe_mul(fe_sqr_n(x6, 3), x3);
  FE x11 = fe_mul(fe_sqr_n(x9, 2), x2);
  FE x22 = fe_mul(fe_sqr_n(x11, 11), x11);
  FE x44 = fe_mul(fe_sqr_n(x22, 22), x22);
  FE x88 = fe_mul(fe_sqr_n(x44, 44), x44);
  FE x176 = fe_mul(fe_sqr_n(x88, 88), x88);
  FE x220 = fe_mul(fe_sqr_n(x176, 44), x44);
  FE x223 = fe_mul(fe_sqr_n(x220, 3), x3);
  FE t = fe_mul(fe_sqr_n(x223, 23), x22);
  t = fe_mul(fe_sqr_n(t, 5), a);
  t = fe_mul(fe_sqr_n(t, 3), x2);
  t = fe_mul(fe_sqr_n(t, 2), a);
  return t;
}

// ------------------------------------------------------------------ curve (y^2 = x^3 + 7)
Jac jac_inf() { Jac r; r.x = fe_one(); r.y = fe_one(); r.z = fe_zero(); return r; }
Jac jac_from_aff(FE x, FE y) { Jac r; r.x = x; r.y = y; r.z = fe_one(); return r; }

Jac jac_double(Jac p) {
  if (fe_is_zero(p.z) || fe_is_zero(p.y)) return jac_inf();
  FE A = fe_sqr(p.x), B = fe_sqr(p.y), C = fe_sqr(B);
  FE t = fe_sqr(fe_add(p.x, B));
  t = fe_sub(fe_sub(t, A), C);
  FE D = fe_add(t, t);
  FE E = fe_add(fe_add(A, A), A);
  FE F = fe_sqr(E);
  Jac r;
  r.x = fe_sub(F, fe_add(D, D));
  FE C8 = fe_add(C, C); C8 = fe_add(C8, C8); C8 = fe_add(C8, C8);
  r.y = fe_sub(fe_mul(E, fe_sub(D, r.x)), C8);
  FE z = fe_mul(p.y, p.z);
  r.z = fe_add(z, z);
  return r;
}

// Jacobian + affine (madd-2007-bl) with the exceptional cases handled.
Jac jac_add_aff(Jac p, FE qx, FE qy) {
  if (fe_is_zero(p.z)) return jac_from_aff(qx, qy);
  FE z1z1 = fe_sqr(p.z);
  FE u2 = fe_mul(qx, z1z1);
  FE s2 = fe_mul(qy, fe_mul(p.z, z1z1));
  FE h = fe_sub(u2, p.x);
  FE r = fe_sub(s2, p.y); r = fe_add(r, r);
  if (fe_is_zero(h)) return fe_is_zero(r) ? jac_double(p) : jac_inf();
  FE hh = fe_sqr(h);
  FE i = fe_add(hh, hh); i = fe_add(i, i);
  FE j = fe_mul(h, i);
  FE v = fe_mul(p.x, i);
  Jac o;
  o.x = fe_sub(fe_sub(fe_sqr(r), j), fe_add(v, v));
  FE y1j = fe_mul(p.y, j);
  o.y = fe_sub(fe_mul(r, fe_sub(v, o.x)), fe_add(y1j, y1j));
  FE z = fe_mul(p.z, h);
  o.z = fe_add(z, z);
  return o;
}

bool jac_to_aff(Jac p, out Aff o) {
  if (fe_is_zero(p.z)) { o.x = fe_zero(); o.y = fe_zero(); return false; }
  FE zi = fe_inv(p.z);
  FE zi2 = fe_sqr(zi);
  o.x = fe_mul(p.x, zi2);
  o.y = fe_mul(p.y, fe_mul(zi2, zi));
  return true;
}

Aff secp_g() {
  Aff g;
  g.x.v[0] = 0x16F81798u; g.x.v[1] = 0x59F2815Bu; g.x.v[2] = 0x2DCE28D9u; g.x.v[3] = 0x029BFCDBu;
  g.x.v[4] = 0xCE870B07u; g.x.v[5] = 0x55A06295u; g.x.v[6] = 0xF9DCBBACu; g.x.v[7] = 0x79BE667Eu;
  g.y.v[0] = 0xFB10D4B8u; g.y.v[1] = 0x9C47D08Fu; g.y.v[2] = 0xA6855419u; g.y.v[3] = 0xFD17B448u;
  g.y.v[4] = 0x0E1108A8u; g.y.v[5] = 0x5DA4FBFCu; g.y.v[6] = 0x26A3C465u; g.y.v[7] = 0x483ADA77u;
  return g;
}

// k*G for a 256-bit scalar (8 little-endian limbs). False for k == 0 (mod n) / infinity. Only the differential test
// uses it on the GPU: the search builds its tables on the CPU.
bool scalar_mul_g(FE k, out Aff o) {
  Aff g = secp_g();
  Jac r = jac_inf();
  for (int bit = 255; bit >= 0; bit--) {
    r = jac_double(r);
    if (((k.v[bit >> 5] >> (bit & 31)) & 1u) != 0u) r = jac_add_aff(r, g.x, g.y);
  }
  return jac_to_aff(r, o);
}

// ------------------------------------------------------------------ SHA-256 / RIPEMD-160
uint rotr32(uint x, int n) { return (x >> n) | (x << (32 - n)); }
uint rotl32(uint x, int n) { return (x << n) | (x >> (32 - n)); }
uint bswap32(uint x) { return (x >> 24) | ((x >> 8) & 0xFF00u) | ((x << 8) & 0xFF0000u) | (x << 24); }

const uint SHA_K[64] = uint[64](
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u);

// One SHA-256 block, message words already big-endian-loaded in w[0..15].
void sha256_compress(uint inw[16], out uint o[8]) {
  uint w[64];
  for (int i = 0; i < 16; i++) w[i] = inw[i];
  for (int i = 16; i < 64; i++) {
    uint s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint a = 0x6a09e667u, b = 0xbb67ae85u, c = 0x3c6ef372u, d = 0xa54ff53au;
  uint e = 0x510e527fu, f = 0x9b05688cu, g = 0x1f83d9abu, h = 0x5be0cd19u;
  for (int i = 0; i < 64; i++) {
    uint S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
    uint ch = (e & f) ^ (~e & g);
    uint t1 = h + S1 + ch + SHA_K[i] + w[i];
    uint S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
    uint mj = (a & b) ^ (a & c) ^ (b & c);
    uint t2 = S0 + mj;
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  o[0] = a + 0x6a09e667u; o[1] = b + 0xbb67ae85u; o[2] = c + 0x3c6ef372u; o[3] = d + 0xa54ff53au;
  o[4] = e + 0x510e527fu; o[5] = f + 0x9b05688cu; o[6] = g + 0x1f83d9abu; o[7] = h + 0x5be0cd19u;
}

// SHA-256 of the 33-byte compressed public key (prefix || x big-endian). Output: 8 big-endian words.
void sha256_pub33(uint prefix, FE x, out uint o[8]) {
  uint X[8];
  for (int k = 0; k < 8; k++) X[k] = x.v[7 - k];   // most significant 32-bit limb first
  uint w[16];
  w[0] = (prefix << 24) | (X[0] >> 8);
  for (int i = 1; i < 8; i++) w[i] = (X[i - 1] << 24) | (X[i] >> 8);
  w[8] = (X[7] << 24) | 0x00800000u;                // last x byte, then the 0x80 pad byte
  for (int i = 9; i < 15; i++) w[i] = 0u;
  w[15] = 33u * 8u;
  sha256_compress(w, o);
}

const uint RMD_RL[80] = uint[80](0u, 1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u, 9u, 10u, 11u, 12u, 13u, 14u, 15u,
  7u, 4u, 13u, 1u, 10u, 6u, 15u, 3u, 12u, 0u, 9u, 5u, 2u, 14u, 11u, 8u, 3u, 10u, 14u, 4u, 9u, 15u, 8u, 1u, 2u, 7u, 0u, 6u, 13u, 11u, 5u, 12u,
  1u, 9u, 11u, 10u, 0u, 8u, 12u, 4u, 13u, 3u, 7u, 15u, 14u, 5u, 6u, 2u, 4u, 0u, 5u, 9u, 7u, 12u, 2u, 10u, 14u, 1u, 3u, 8u, 11u, 6u, 15u, 13u);
const uint RMD_RR[80] = uint[80](5u, 14u, 7u, 0u, 9u, 2u, 11u, 4u, 13u, 6u, 15u, 8u, 1u, 10u, 3u, 12u,
  6u, 11u, 3u, 7u, 0u, 13u, 5u, 10u, 14u, 15u, 8u, 12u, 4u, 9u, 1u, 2u, 15u, 5u, 1u, 3u, 7u, 14u, 6u, 9u, 11u, 8u, 12u, 2u, 10u, 0u, 4u, 13u,
  8u, 6u, 4u, 1u, 3u, 11u, 15u, 0u, 5u, 12u, 2u, 13u, 9u, 7u, 10u, 14u, 12u, 15u, 10u, 4u, 1u, 5u, 8u, 7u, 6u, 2u, 13u, 14u, 0u, 3u, 9u, 11u);
const int RMD_SL[80] = int[80](11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
  7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12, 11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
  11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12, 9, 15, 5, 11, 6, 8, 13, 12, 5, 12, 13, 14, 11, 8, 5, 6);
const int RMD_SR[80] = int[80](8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
  9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11, 9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
  15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8, 8, 5, 12, 9, 12, 5, 14, 6, 8, 13, 6, 5, 15, 13, 11, 11);
const uint RMD_KL[5] = uint[5](0x00000000u, 0x5A827999u, 0x6ED9EBA1u, 0x8F1BBCDCu, 0xA953FD4Eu);
const uint RMD_KR[5] = uint[5](0x50A28BE6u, 0x5C4DD124u, 0x6D703EF3u, 0x7A6D76E9u, 0x00000000u);

// RIPEMD-160 of a 32-byte message given as 8 little-endian words. Output: 5 little-endian words.
void ripemd160_32(uint m[8], out uint o[5]) {
  uint X[16];
  for (int i = 0; i < 8; i++) X[i] = m[i];
  X[8] = 0x80u;
  for (int i = 9; i < 14; i++) X[i] = 0u;
  X[14] = 256u; X[15] = 0u;
  uint al = 0x67452301u, bl = 0xEFCDAB89u, cl = 0x98BADCFEu, dl = 0x10325476u, el = 0xC3D2E1F0u;
  uint ar = al, br = bl, cr = cl, dr = dl, er = el;
  for (int j = 0; j < 80; j++) {
    int rnd = j >> 4;
    uint fl, fr;
    if (rnd == 0)      { fl = bl ^ cl ^ dl;            fr = br ^ (cr | ~dr); }
    else if (rnd == 1) { fl = (bl & cl) | (~bl & dl);  fr = (br & dr) | (cr & ~dr); }
    else if (rnd == 2) { fl = (bl | ~cl) ^ dl;         fr = (br | ~cr) ^ dr; }
    else if (rnd == 3) { fl = (bl & dl) | (cl & ~dl);  fr = (br & cr) | (~br & dr); }
    else               { fl = bl ^ (cl | ~dl);         fr = br ^ cr ^ dr; }
    uint t = rotl32(al + fl + X[RMD_RL[j]] + RMD_KL[rnd], RMD_SL[j]) + el;
    al = el; el = dl; dl = rotl32(cl, 10); cl = bl; bl = t;
    t = rotl32(ar + fr + X[RMD_RR[j]] + RMD_KR[rnd], RMD_SR[j]) + er;
    ar = er; er = dr; dr = rotl32(cr, 10); cr = br; br = t;
  }
  uint t = 0xEFCDAB89u + cl + dr;
  o[1] = 0x98BADCFEu + dl + er;
  o[2] = 0x10325476u + el + ar;
  o[3] = 0xC3D2E1F0u + al + br;
  o[4] = 0x67452301u + bl + cr;
  o[0] = t;
}

// hash160 of the compressed pubkey (prefix 02/03 + x). Output: 5 little-endian words (as fe.h's hash160_pub).
void hash160_pub(uint prefix, FE x, out uint o[5]) {
  uint s[8];
  sha256_pub33(prefix, x, s);
  uint m[8];
  for (int i = 0; i < 8; i++) m[i] = bswap32(s[i]);   // digest bytes -> LE words
  ripemd160_32(m, o);
}
