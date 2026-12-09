// Runs the shared fe.h on the CPU against vectors from the independent Python reference.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#define KP_ACCEL_TEST   // the SHA-NI and MULX/ADX paths of fe.h (x86-64), to run them against the portable ones
#include "../src/fe.h"

static int hexv(char c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; }
static fe fe_hex(const std::string& s) {      // 64 hex chars, big-endian
  fe r; for (int i = 0; i < 4; i++) { u64 v = 0; for (int j = 0; j < 16; j++) v = (v << 4) | hexv(s[(3 - i) * 16 + j]); r.v[i] = v; }
  return r;
}
static std::string to_hex(const fe& a) { char b[65]; for (int i = 0; i < 4; i++) snprintf(b + i * 16, 17, "%016llx", (unsigned long long)a.v[3 - i]); return b; }
static std::vector<uint8_t> bytes_hex(const std::string& s) { std::vector<uint8_t> o; for (size_t i = 0; i + 1 < s.size(); i += 2) o.push_back(hexv(s[i]) * 16 + hexv(s[i + 1])); return o; }

// hash160_pub_match (the scan's early-reject compare) against hash160_pub: true for the key's own hash160, false when
// any one word has any one of several bits flipped (word 2 is the early reject, the others the full compare).
static bool h160_match_agrees(u32 prefix, const fe& x) {
  u32 h[5]; hash160_pub(prefix, x, h);
  if (!hash160_pub_match(prefix, x, h)) return false;
  for (int w = 0; w < 5; w++) for (int bit : {0, 1, 13, 31}) {
    u32 t[5]; memcpy(t, h, sizeof t); t[w] ^= 1u << bit;
    if (hash160_pub_match(prefix, x, t)) return false;
  }
  return true;
}

// cc_bits against a byte-wise reference: the 20 bytes in order, the bits of each from the most significant down.
static u32 cc_bits_ref(const u32 h[5], const u32 t[5]) {
  u32 n = 0;
  for (int byte = 0; byte < 20; byte++) {
    const unsigned a = (h[byte / 4] >> (8 * (byte % 4))) & 0xFF, b = (t[byte / 4] >> (8 * (byte % 4))) & 0xFF;
    for (int bit = 7; bit >= 0; bit--) { if (((a >> bit) & 1) != ((b >> bit) & 1)) return n; n++; }
  }
  return n;
}

#if defined(KP_CPU_ACCEL) && !defined(_MSC_VER)
// the same field code built for BMI2, as the worker's hot loops are (worker.cu, KP_RANGES)
KP_TARGET("bmi2") __attribute__((noinline, flatten)) static bool scalar_mul_g_bmi2(const u64 k[4], aff* o) { return scalar_mul_g(k, o); }
KP_TARGET("bmi2") __attribute__((noinline, flatten)) static fe fe_inv_bmi2(const fe& a) { return fe_inv(a); }
#endif

int main(int argc, char** argv) {
#ifdef KP_CPU_ACCEL
  // the vectors below run on the paths named by the second argument: none (--no-accel) or whatever this processor has;
  // the accelerated-against-portable section further down runs on either, if the processor has them
  const char* have = kp_accel_init(false); const bool cpu_sha = kp_use_sha, cpu_mulx = kp_use_mulx;
  if (argc > 2 && std::string(argv[2]) == "--no-accel") kp_accel_init(true);
  printf("paths: %s (processor has: %s)\n", kp_use_sha || kp_use_mulx ? (kp_use_sha && kp_use_mulx ? "sha_ni,mulx" : kp_use_sha ? "sha_ni" : "mulx") : "portable", have);
#endif
  FILE* f = fopen(argc > 1 ? argv[1] : "vectors.txt", "r");
  if (!f) { puts("no vectors file"); return 2; }
  char line[1024]; long n = 0, bad = 0; long cnt[8] = {0};
  auto fail = [&](const char* k, const char* l) { if (bad++ < 5) printf("FAIL %s: %s", k, l); };
  while (fgets(line, sizeof line, f)) {
    char kind[16]; char a[200], b[200], c[200];
    int got = sscanf(line, "%15s %199s %199s %199s", kind, a, b, c);
    std::string K = kind; n++;
    if (K == "MUL" || K == "ADD" || K == "SUB") {
      fe x = fe_hex(a), y = fe_hex(b);
      fe r = K == "MUL" ? fe_mul(x, y) : K == "ADD" ? fe_add(x, y) : fe_sub(x, y);
      if (to_hex(r) != c) fail(kind, line); cnt[0]++;
    } else if (K == "NEG") { if (to_hex(fe_neg(fe_hex(a))) != b) fail(kind, line); cnt[1]++; }
    else if (K == "RED") {
      fe hi = fe_hex(a), lo = fe_hex(b); u64 t[8];
      for (int i = 0; i < 4; i++) { t[i] = lo.v[i]; t[4 + i] = hi.v[i]; }
      if (to_hex(fe_reduce512(t)) != c) fail(kind, line); cnt[7]++;
    }
    else if (K == "INV") { if (to_hex(fe_inv(fe_hex(a))) != b) fail(kind, line); cnt[2]++; }
    else if (K == "PT") {
      fe k = fe_hex(a); aff r;
      if (!scalar_mul_g(k.v, &r) || to_hex(r.x) != b || to_hex(r.y) != c) fail(kind, line); cnt[3]++;
    } else if (K == "SHA33") {
      u32 out[8]; sha256_pub33((u32)atoi(a), fe_hex(b), out);
      std::string h; char t[9]; for (int i = 0; i < 8; i++) { snprintf(t, 9, "%08x", out[i]); h += t; }
      if (h != c) fail(kind, line); cnt[4]++;
    } else if (K == "RMD32") {
      auto in = bytes_hex(a); u32 m[8], out[5];
      for (int i = 0; i < 8; i++) m[i] = in[4*i] | (in[4*i+1] << 8) | (in[4*i+2] << 16) | ((u32)in[4*i+3] << 24);
      ripemd160_32(m, out);
      std::string h; char t[3]; for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) { snprintf(t, 3, "%02x", (out[i] >> (8*j)) & 0xff); h += t; }
      if (h != b) fail(kind, line); cnt[5]++;
    } else if (K == "H160") {
      fe k = fe_hex(a); aff r; scalar_mul_g(k.v, &r);
      u32 out[5]; hash160_pub(2 + (u32)(r.y.v[0] & 1), r.x, out);
      std::string h; char t[3]; for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) { snprintf(t, 3, "%02x", (out[i] >> (8*j)) & 0xff); h += t; }
      if (h != b) fail(kind, line); cnt[6]++;
      if (!h160_match_agrees(2 + (u32)(r.y.v[0] & 1), r.x)) fail("H160MATCH", line);
    } else if (got < 1) { n--; }
  }
  // fe_inv (safegcd) against the Fermat chain: edge values, then random ones; and a * fe_inv(a) == 1; and fe_sqr(a) == fe_mul(a, a)
  {
    long sg = 0;
    if (!fe_is_zero(fe_inv(fe_zero()))) fail("SAFEGCD", "inv(0) != 0\n");
    std::vector<fe> xs;
    const u64 P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};
    for (u64 k = 1; k < 64; k++) { fe a = {{k, 0, 0, 0}}; xs.push_back(a); fe b = {{P[0] - k, ~0ULL, ~0ULL, ~0ULL}}; xs.push_back(b); }
    for (int i = 0; i < 256; i++) { fe a = fe_zero(); a.v[i >> 6] = 1ULL << (i & 63); if (!fe_ge_p(a)) xs.push_back(a); }
    for (int i = 0; i < 256; i++) { fe a = {{P[0], P[1], P[2], P[3]}}; a.v[i >> 6] ^= 1ULL << (i & 63); if (!fe_ge_p(a) && !fe_is_zero(a)) xs.push_back(a); }
    u64 s = 0x9e3779b97f4a7c15ULL;
    auto rnd = [&]() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; };
    for (int i = 0; i < 1000000; i++) {
      fe a = {{rnd(), rnd(), rnd(), rnd()}};
      const int shape = i & 7;   // sparse and short inputs too
      if (shape == 1) a.v[3] = a.v[2] = a.v[1] = 0; else if (shape == 2) a.v[0] &= 0xFF; else if (shape == 3) a.v[3] = ~0ULL;
      if (!fe_ge_p(a) && !fe_is_zero(a)) xs.push_back(a);
    }
    for (const fe& a : xs) {
      const fe r = fe_inv(a);
      if (!fe_eq(r, fe_inv_fermat(a)) || !fe_eq(fe_mul(a, r), fe_one()) || !fe_eq(fe_sqr(a), fe_mul(a, a))) { if (bad++ < 5) printf("FAIL SAFEGCD %s\n", to_hex(a).c_str()); }
      sg++;
    }
    printf("safegcd inverse vs Fermat, square vs multiply: %ld values\n", sg);
  }
  // hash160_pub_match on random x (not necessarily on the curve: the hash does not care) and both prefixes
  {
    long hm = 0; u64 s = 0x2545f4914f6cdd1dULL;
    auto rnd = [&]() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; };
    for (int i = 0; i < 20000; i++) {
      fe x = {{rnd(), rnd(), rnd(), rnd()}};
      if (!h160_match_agrees(2 + (u32)(i & 1), x)) { if (bad++ < 5) printf("FAIL H160MATCH %s\n", to_hex(x).c_str()); }
      hm++;
    }
    printf("early-reject hash160 compare vs hash160_pub: %ld random keys, plus every H160 vector\n", hm);
  }
  // closest call: cc_bits against the byte-wise reference (random hashes, equal hashes, a difference in one bit anywhere,
  // in byte 19 only), and the host-side recompute of a real key's hash160 agreeing with hash160_pub
  {
    long cn = 0; u64 s = 0x9e3779b97f4a7c15ULL;
    auto rnd = [&]() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; };
    auto check = [&](const u32 h[5], const u32 t[5], int want) {
      const u32 got = cc_bits(h, t);
      if (got != cc_bits_ref(h, t) || (want >= 0 && got != (u32)want)) { if (bad++ < 5) printf("FAIL CCBITS got %u want %d ref %u\n", got, want, cc_bits_ref(h, t)); }
      cn++;
    };
    u32 z[5] = {0, 0, 0, 0, 0}, ones[5] = {~0u, ~0u, ~0u, ~0u, ~0u};
    check(z, z, 160); check(ones, ones, 160); check(z, ones, 0);
    for (int bit = 0; bit < 160; bit++) {   // flip bit `bit` (counted from the first byte's top bit): that many bits match
      u32 t[5]; memcpy(t, z, sizeof t);
      const int byte = bit / 8, inbyte = 7 - bit % 8;
      t[byte / 4] ^= (u32)1 << (8 * (byte % 4) + inbyte);
      check(z, t, bit);
    }
    { u32 t[5] = {0, 0, 0, 0, 0}; t[4] = 0x01000000u; check(z, t, 152 + 7); t[4] = 0x80000000u; check(z, t, 152); }   // a difference only in byte 19
    for (int i = 0; i < 200000; i++) {
      u32 h[5], t[5]; for (int w = 0; w < 5; w++) { h[w] = (u32)rnd(); t[w] = (i & 1) ? h[w] : (u32)rnd(); }
      if (i & 1) t[rnd() % 5] ^= (u32)1 << (rnd() % 32);
      if (i % 7 == 0) { h[0] = t[0]; h[1] = t[1]; }
      check(h, t, -1);
    }
    for (int i = 0; i < 64; i++) {   // the recompute the worker does: key -> hash160 -> count, against the target of the key itself
      fe k = {{rnd(), rnd() & 0xFFFF, 0, 0}}; aff a; if (!scalar_mul_g(k.v, &a)) continue;
      u32 h[5], t[5]; hash160_pub(2 + (u32)(a.y.v[0] & 1), a.x, h); memcpy(t, h, sizeof t);
      check(h, t, 160); t[2] ^= 0x00010000u; check(h, t, 87);   // byte 10, lowest bit
    }
    printf("closest-call bit count vs byte-wise reference: %ld cases\n", cn);
  }
#ifdef KP_CPU_ACCEL
  {   // SHA-NI and MULX/ADX against the portable code: known answers, edge values, random values
    long an = 0, abad = 0;
    auto afail = [&](const char* what) { if (abad++ < 5) printf("FAIL ACCEL %s\n", what); };
    const bool sha_was = kp_use_sha;
    uint64_t s = 0x9E3779B97F4A7C15ULL;
    auto rnd = [&]() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; };
    auto words_hex = [](const u32 w[8]) { std::string h; char t[9]; for (int i = 0; i < 8; i++) { snprintf(t, 9, "%08x", w[i]); h += t; } return h; };
    // SHA-256, one block each: NIST's "" and "abc" (padded by hand), on both paths
    u32 blk[16] = {0x80000000u}; u32 o1[8], o2[8];
    const std::string empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const std::string abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    sha256_compress_portable(blk, o1); an++; if (words_hex(o1) != empty) afail("sha256 \"\" portable");
    if (cpu_sha) { sha256_compress_ni(blk, o2); an++; if (words_hex(o2) != empty) afail("sha256 \"\" sha_ni"); }
    memset(blk, 0, sizeof blk); blk[0] = 0x61626380u; blk[15] = 24;
    sha256_compress_portable(blk, o1); an++; if (words_hex(o1) != abc) afail("sha256 abc portable");
    if (cpu_sha) { sha256_compress_ni(blk, o2); an++; if (words_hex(o2) != abc) afail("sha256 abc sha_ni"); }
    // hash160 of the compressed public key of k = 1 (the generator), through hash160_pub on each path
    {
      const std::string want = "751e76e8199196d454941c45d1b3a323f1433bd6"; const aff g = secp_g();
      for (int pass = 0; pass < 2; pass++) {
        if (pass == 1) { if (!cpu_sha) break; kp_use_sha = true; } else kp_use_sha = false;
        u32 h[5]; hash160_pub(2 + (u32)(g.y.v[0] & 1), g.x, h);
        std::string hs; char t[3]; for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) { snprintf(t, 3, "%02x", (h[i] >> (8 * j)) & 0xff); hs += t; }
        an++; if (hs != want) afail(pass ? "hash160_pub(G) sha_ni" : "hash160_pub(G) portable");
      }
      kp_use_sha = sha_was;
    }
    if (cpu_sha) for (int i = 0; i < 300000; i++) {   // random blocks, and the hash160 chain on random x
      u32 b[16]; for (int j = 0; j < 16; j++) b[j] = (i % 5 == 0 && j % 2) ? ~0u : (u32)rnd();
      sha256_compress_portable(b, o1); sha256_compress_ni(b, o2); an++;
      if (memcmp(o1, o2, sizeof o1)) afail("sha256 random block");
    }
    if (cpu_sha) for (int i = 0; i < 20000; i++) {
      fe x = {{rnd(), rnd(), rnd(), rnd()}}; x.v[3] &= 0x7FFFFFFFFFFFFFFFULL; u32 h1[5], h2[5], p = 2 + (u32)(rnd() & 1);
      kp_use_sha = false; hash160_pub(p, x, h1); kp_use_sha = true; hash160_pub(p, x, h2); an++;
      if (memcmp(h1, h2, sizeof h1)) afail("hash160_pub random");
    }
    kp_use_sha = sha_was;
#if !defined(_MSC_VER)
    if (cpu_mulx) {   // (the BMI2 build of the field code: the portable source compiled for it; not built with MSVC)
      // field multiply and square: edge values (limbs at 0 and 2^64-1, p-1, p-2, carries) in every pair, then random ones
      const u64 M = ~0ULL; const u64 P0 = FE_P0;
      std::vector<fe> E = {
        {{0, 0, 0, 0}}, {{1, 0, 0, 0}}, {{2, 0, 0, 0}}, {{P0 - 1, M, M, M}}, {{P0 - 2, M, M, M}}, {{P0 - 1, M, M, M}},
        {{M, M, M, 0}}, {{0, 0, 0, M}}, {{M, 0, 0, 0}}, {{0, M, 0, 0}}, {{0, 0, M, 0}}, {{0, 0, 0, 1ULL << 63}}, {{1, 0, 0, 1ULL << 63}},
        {{0, 0, 1, 0}}, {{FE_C, 0, 0, 0}}, {{FE_C - 1, 0, 0, 0}}, {{0, 0, 0, 0x8000000000000000ULL - 1}}, {{M, M, 0, 0}}, {{0, 0, M, M}},
        {{M, 0, M, 0}}, {{0, M, 0, M}}, {{0x0000000100000000ULL, 0, 0, 0}}, {{M - 1, M, M, M - 1}}, {{P0, M, M, M - 1}}};
      for (const fe& a : E) for (const fe& b : E) {
        an += 2; if (!fe_eq(fe_mul_bmi2(a, b), fe_mul_portable(a, b))) afail("fe_mul edge");
        if (!fe_eq(fe_sqr_bmi2(a), fe_sqr_portable(a)) || !fe_eq(fe_sqr_bmi2(a), fe_mul_portable(a, a))) afail("fe_sqr edge");
      }
      for (int i = 0; i < 1000000; i++) {
        fe a = {{rnd(), rnd(), rnd(), rnd()}}, b = {{rnd(), rnd(), rnd(), rnd()}};
        if (i % 3 == 0) { a.v[1] = a.v[2] = a.v[3] = M; b.v[0] = M; }   // long carry chains
        if (i % 7 == 0) { b.v[3] = b.v[2] = M; a.v[0] = 0; }
        if (fe_ge_p(a)) fe_add_c(a);
        if (fe_ge_p(b)) fe_add_c(b);
        an += 2; if (!fe_eq(fe_mul_bmi2(a, b), fe_mul_portable(a, b))) afail("fe_mul random");
        if (!fe_eq(fe_sqr_bmi2(a), fe_sqr_portable(a)) || !fe_eq(fe_sqr_bmi2(a), fe_mul_portable(a, a))) afail("fe_sqr random");
      }
      for (int i = 0; i < 200000; i++) {   // the reduction on its own, any 512-bit value
        u64 t[8]; for (int j = 0; j < 8; j++) t[j] = (i % 4 == 0) ? M : (i % 4 == 1 && j < 4) ? 0 : rnd();
        an++; if (!fe_eq(fe_reduce512_bmi2(t), fe_reduce512(t))) afail("fe_reduce512 random");
      }
      // a whole point multiplication and inversion, the BMI2 build against the portable one
      for (int i = 0; i < 30; i++) {
        u64 k[4] = {rnd(), rnd(), rnd() >> (i % 40), 0}; aff r1, r2;
        bool b1 = scalar_mul_g(k, &r1), b2 = scalar_mul_g_bmi2(k, &r2);
        an++; if (b1 != b2 || !fe_eq(r1.x, r2.x) || !fe_eq(r1.y, r2.y) || !fe_eq(fe_inv(r1.x), fe_inv_bmi2(r1.x))) afail("scalar_mul_g / fe_inv");
      }
    }
#endif
    printf("accelerated paths (%s) against the portable code: %ld cases, %ld failures\n", have, an, abad);
    bad += abad;
  }
#endif
  printf("checked %ld vectors (fe ops %ld, neg %ld, inv %ld, scalar-mul %ld, sha %ld, rmd %ld, hash160 %ld, reduce512 %ld): %ld failures\n",
         n, cnt[0], cnt[1], cnt[2], cnt[3], cnt[4], cnt[5], cnt[6], cnt[7], bad);
  return bad ? 1 : 0;
}
