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
  printf("checked %ld vectors (fe ops %ld, neg %ld, inv %ld, scalar-mul %ld, sha %ld, rmd %ld, hash160 %ld, reduce512 %ld): %ld failures\n",
         n, cnt[0], cnt[1], cnt[2], cnt[3], cnt[4], cnt[5], cnt[6], cnt[7], bad);
  return bad ? 1 : 0;
}
