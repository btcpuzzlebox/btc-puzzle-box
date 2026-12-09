// Runs the shared fe.h on the CPU against vectors from the independent Python reference.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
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

int main(int argc, char** argv) {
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
  printf("checked %ld vectors (fe ops %ld, neg %ld, inv %ld, scalar-mul %ld, sha %ld, rmd %ld, hash160 %ld, reduce512 %ld): %ld failures\n",
         n, cnt[0], cnt[1], cnt[2], cnt[3], cnt[4], cnt[5], cnt[6], cnt[7], bad);
  return bad ? 1 : 0;
}
