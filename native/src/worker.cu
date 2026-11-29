// krackpot-cuda: the search worker. Speaks a line protocol on stdin/stdout so the Electron tray app can
// drive it and keep all claiming logic where it already lives (the page).
//
//   stdin  (one command per line):  start <rangeStartHex> <rangeEndHex> <hash160Hex> <dutyPercent>
//                                   vanity <mode> <plo40|-> <phi40|-> <sufMod> <sufRes> <want> <dutyPercent>      one window, one remainder
//                                   vanityset <mode> <want> <duty> <sufMod> <nwin> <nres> [<lo40> <hi40>]... [<res>]...   several (case-insensitive)
//                                   vanitybech <mode 1|3> <want> <duty> <nwin> <nlin> [<lo40> <hi40>]... [<row40> <bit>]...   bc1q (P2WPKH)
//                                   stop | throttle <percent> | quit
//   stdout (one JSON object per line): ready | progress | hit | vhit | stopped | error | fatal | reject | log
//
// Built two ways from this single file:  nvcc -> GPU engine;  g++ -DKRACKPOT_CPU -> CPU reference engine
// (used by the tests; identical kernels, run sequentially).
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <iostream>
#include <mutex>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "kernels.h"
#include "kat.h"
#include "vkat.h"
#include "lowkat.h"
#include "bkat.h"

#ifndef KRACKPOT_CPU
#include <cuda_runtime.h>
#endif

// ------------------------------------------------------------------------------------ small utils
static std::mutex g_out_mu;
static void emit(const char* fmt, ...) {
  std::lock_guard<std::mutex> lk(g_out_mu);
  va_list ap; va_start(ap, fmt); vprintf(fmt, ap); va_end(ap);
  putchar('\n'); fflush(stdout);
}
static std::string jesc(const std::string& s) {
  std::string o; for (char c : s) { if (c == '"' || c == '\\') o += '\\'; if ((unsigned char)c >= 32) o += c; } return o;
}
static int hexv(char c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; }
static bool is_hex(const std::string& s) { if (s.empty()) return false; for (char c : s) if (!isxdigit((unsigned char)c)) return false; return true; }
static u128 parse_hex128(const std::string& s) { u128 v = 0; for (char c : s) v = (v << 4) | (u128)hexv(c); return v; }
static std::string hex128(u128 v) {
  if (v == 0) return "0"; std::string o; while (v) { o.insert(o.begin(), "0123456789abcdef"[(int)(v & 15)]); v >>= 4; } return o;
}
static std::string dec128(u128 v) {
  if (v == 0) return "0"; std::string o; while (v) { o.insert(o.begin(), char('0' + (int)(v % 10))); v /= 10; } return o;
}
static void limbs128(u128 v, u64 out[4]) { out[0] = (u64)v; out[1] = (u64)(v >> 64); out[2] = out[3] = 0; }
static void pkh_words(const std::string& hex40, u32 out[5]) {
  for (int i = 0; i < 5; i++) { u32 w = 0; for (int j = 3; j >= 0; j--) w = (w << 8) | (u32)(hexv(hex40[(4 * i + j) * 2]) * 16 + hexv(hex40[(4 * i + j) * 2 + 1])); out[i] = w; }
}
static u128 random128() {
  static std::random_device rd;
  return ((u128)rd() << 96) | ((u128)rd() << 64) | ((u128)rd() << 32) | (u128)rd();
}
static double now_s() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

// ------------------------------------------------------------------------------------ backend
struct Backend {
  std::string name, err;
  u32 default_threads = 0, st_small = 0, st_big = 0;
  u32 cap = 0;
#ifndef KRACKPOT_CPU
  int dev = 0, sm = 0;
  fe *dx = nullptr, *dy = nullptr;
  HitRec* dhits = nullptr; u32* dcnt = nullptr;
  cudaEvent_t e0{}, e1{};
  bool fail(const char* what, cudaError_t e) { err = std::string(what) + ": " + cudaGetErrorString(e); return false; }
  bool init(int device, int bps_override) {
    dev = device;
    cudaError_t e = cudaSetDevice(dev); if (e != cudaSuccess) return fail("cudaSetDevice", e);
    cudaDeviceProp p; e = cudaGetDeviceProperties(&p, dev); if (e != cudaSuccess) return fail("cudaGetDeviceProperties", e);
    name = p.name; sm = p.multiProcessorCount;
    int bps = 0;
    e = cudaOccupancyMaxActiveBlocksPerMultiprocessor(&bps, k_search<0>, KP_BLOCK, 0);
    if (e != cudaSuccess || bps < 1) bps = 4;
    if (bps_override > 0) bps = bps_override;
    default_threads = (u32)sm * (u32)bps * KP_BLOCK;
    st_small = 3000; st_big = 4096;
    e = cudaEventCreate(&e0); if (e != cudaSuccess) return fail("cudaEventCreate", e);
    e = cudaEventCreate(&e1); if (e != cudaSuccess) return fail("cudaEventCreate", e);
    return true;
  }
  bool alloc(u32 n) {
    if (n <= cap) return true;
    cudaFree(dx); cudaFree(dy); cudaFree(dhits); cudaFree(dcnt);
    cudaError_t e;
    if ((e = cudaMalloc(&dx, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc state", e);
    if ((e = cudaMalloc(&dy, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc state", e);
    if ((e = cudaMalloc(&dhits, MAX_HITS * sizeof(HitRec))) != cudaSuccess) return fail("cudaMalloc hits", e);
    if ((e = cudaMalloc(&dcnt, sizeof(u32))) != cudaSuccess) return fail("cudaMalloc cnt", e);
    cap = n; return true;
  }
  bool set_consts(const SearchConsts& c) {
    cudaError_t e = cudaMemcpyToSymbol(c_consts, &c, sizeof(c)); return e == cudaSuccess ? true : fail("set consts", e);
  }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) {
    k_init<<<(n + KP_BLOCK - 1) / KP_BLOCK, KP_BLOCK>>>(n, tid_base, base, dx, dy);
    cudaError_t e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_init launch", e);
    e = cudaDeviceSynchronize(); return e == cudaSuccess ? true : fail("k_init", e);
  }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode = 0) {
    cudaError_t e = cudaMemset(dcnt, 0, sizeof(u32)); if (e != cudaSuccess) return fail("memset", e);
    cudaEventRecord(e0);
    const unsigned grid = (n + KP_BLOCK - 1) / KP_BLOCK;
    if (mode == 0)      k_search<0><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 1) k_search<1><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 2) k_search<2><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else                k_search<3><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    cudaEventRecord(e1);
    e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_search launch", e);
    e = cudaEventSynchronize(e1); if (e != cudaSuccess) return fail("k_search", e);
    cudaEventElapsedTime(ms, e0, e1); return true;
  }
  bool read_hits(std::vector<HitRec>& out) {
    out.clear(); u32 c = 0;
    cudaError_t e = cudaMemcpy(&c, dcnt, sizeof(c), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read count", e);
    if (c == 0) return true;
    if (c > MAX_HITS) c = MAX_HITS;
    out.resize(c);
    e = cudaMemcpy(out.data(), dhits, c * sizeof(HitRec), cudaMemcpyDeviceToHost); return e == cudaSuccess ? true : fail("read hits", e);
  }
  bool read_state(u32 tid, fe* x, fe* y) {
    cudaError_t e = cudaMemcpy(x, dx + tid, sizeof(fe), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read state", e);
    e = cudaMemcpy(y, dy + tid, sizeof(fe), cudaMemcpyDeviceToHost); return e == cudaSuccess ? true : fail("read state", e);
  }
  std::string extra() {
    int drv = 0, rt = 0; cudaDriverGetVersion(&drv); cudaRuntimeGetVersion(&rt);
    return "drv" + std::to_string(drv) + "-rt" + std::to_string(rt);
  }
#else  // ---------------- CPU reference backend: same kernels, run one thread after another
  std::vector<fe> sx, sy; std::vector<HitRec> hits; u32 cnt = 0;
  bool init(int, int) { name = "CPU reference engine (no GPU)"; default_threads = 64; st_small = 40; st_big = 512; return true; }
  bool alloc(u32 n) { if (n > cap) { sx.assign(n, fe_zero()); sy.assign(n, fe_zero()); cap = n; } hits.assign(MAX_HITS, HitRec{0, 0, 0}); return true; }
  bool set_consts(const SearchConsts& c) { c_consts = c; return true; }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) { for (u32 t = 0; t < n; t++) init_thread(t, tid_base, base, sx.data(), sy.data()); return true; }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode = 0) {
    cnt = 0; double t0 = now_s();
    for (u32 t = 0; t < n; t++) {
      if (mode == 0)      search_thread<0>(t, tid_base, batch0, nb, sx.data(), sy.data(), hits.data(), &cnt);
      else if (mode == 1) search_thread<1>(t, tid_base, batch0, nb, sx.data(), sy.data(), hits.data(), &cnt);
      else if (mode == 2) search_thread<2>(t, tid_base, batch0, nb, sx.data(), sy.data(), hits.data(), &cnt);
      else                search_thread<3>(t, tid_base, batch0, nb, sx.data(), sy.data(), hits.data(), &cnt);
    }
    *ms = (float)((now_s() - t0) * 1000.0); return true;
  }
  bool read_hits(std::vector<HitRec>& out) { out.assign(hits.begin(), hits.begin() + std::min<u32>(cnt, MAX_HITS)); return true; }
  bool read_state(u32 tid, fe* x, fe* y) { *x = sx[tid]; *y = sy[tid]; return true; }
  std::string extra() { return "cpu"; }
#endif
};

// ------------------------------------------------------------------------------------ chunk logic
struct Engine {
  Backend be;
  u32 threads = 0;
  u32 chunk_batches = 4096;
  double target_ms = 80.0;
  u128 S = 0;                 // keys per thread span = BATCH_KEYS * chunk_batches
  SearchConsts consts{};
  u64 B[4] = {0, 0, 0, 0};    // 256-bit base added to every key position (zero for the puzzle search; random for vanity)
  bool consts_ready = false;
  std::string err;

  bool build_consts(u128 span) {
    S = span;
    aff a;
    for (int i = 0; i < BATCH_HALF; i++) {
      u64 k[4] = {(u64)(i + 1), 0, 0, 0};
      if (!scalar_mul_g(k, &a)) { err = "table build failed"; return false; }
      consts.kg_x[i] = a.x; consts.kg_y[i] = a.y;
    }
    { u64 k[4] = {(u64)BATCH_KEYS, 0, 0, 0}; if (!scalar_mul_g(k, &a)) { err = "table build failed"; return false; }
      consts.kg_x[BATCH_HALF] = a.x; consts.kg_y[BATCH_HALF] = a.y; }
    for (int b = 0; b < OFF_BITS; b++) {
      u64 k[4]; limbs128(span << b, k);
      if (!scalar_mul_g(k, &a)) { err = "offset table build failed"; return false; }
      consts.off_x[b] = a.x; consts.off_y[b] = a.y;
    }
    consts_ready = true; return true;
  }
  // scalar = B + v  (256-bit). B < 2^255 and v < 2^127 in vanity mode, so this never wraps.
  void scalar256(u128 v, u64 out[4]) const {
    u64 lo = (u64)v, hi = (u64)(v >> 64);
    unsigned __int128 t = (unsigned __int128)B[0] + lo; out[0] = (u64)t;
    t = (unsigned __int128)B[1] + hi + (u64)(t >> 64); out[1] = (u64)t;
    t = (unsigned __int128)B[2] + (u64)(t >> 64); out[2] = (u64)t;
    t = (unsigned __int128)B[3] + (u64)(t >> 64); out[3] = (u64)t;
  }
  bool upload_target(const u32 t[5]) { memcpy(consts.target, t, sizeof(consts.target)); return be.set_consts(consts); }

  // Init all thread start points for a chunk beginning at key `chunk_start`, then spot-check three
  // threads against the CPU so a silent init error can never turn into a silent miss.
  bool init_chunk(u128 chunk_start, u32 n, u32 tid_base = 0) {
    aff base; u64 k[4]; scalar256(chunk_start + BATCH_HALF, k);
    if (!scalar_mul_g(k, &base)) { err = "base point failed"; return false; }
    if (!be.init_chunk(base, n, tid_base)) { err = be.err; return false; }
    const u32 probe[3] = {0, n / 2, n - 1};
    for (u32 t : probe) {
      fe x, y; if (!be.read_state(t, &x, &y)) { err = be.err; return false; }
      aff want; u64 kk[4]; scalar256(chunk_start + BATCH_HALF + (u128)(t + tid_base) * S, kk);
      if (!scalar_mul_g(kk, &want) || !fe_eq(want.x, x) || !fe_eq(want.y, y)) {
        err = "thread init mismatch at tid " + std::to_string(t + tid_base) + " (engine disabled to avoid missing keys)"; return false;
      }
    }
    return true;
  }

  // key for a hit record
  u128 hit_key(u128 chunk_start, const HitRec& h) const { return chunk_start + (u128)h.tid * S + h.off; }

  static bool key_matches(u128 key, const u32 target[5]) {
    u64 k[4]; limbs128(key, k); aff a; if (!scalar_mul_g(k, &a)) return false;
    u32 h[5]; hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, h);
    for (int i = 0; i < 5; i++) if (h[i] != target[i]) return false;
    return true;
  }
};

struct Cmd {
  std::string kind; u128 rs = 0, re = 0; u32 pkh[5] = {0}; int duty = 100;
  // vanity
  int vmode = 0; u32 plo[MAX_WIN][5] = {{0}}, phi[MAX_WIN][5] = {{0}}; u32 nwin = 0, nres = 0; u64 suf_mod = 0, suf_res[MAX_RES] = {0}; int want = 1;
  int atype = 0;                                     // 0: P2PKH "1...", 1: P2WPKH "bc1q..."
  u32 nlin = 0; u64 lwant = 0; u32 lrow[MAX_LIN][5] = {{0}};
};
static bool upload_vanity(Engine& en, const Cmd& cmd) {
  memcpy(en.consts.plo, cmd.plo, sizeof(cmd.plo)); memcpy(en.consts.phi, cmd.phi, sizeof(cmd.phi));
  en.consts.nwin = cmd.nwin; en.consts.nres = cmd.nres;
  en.consts.has_suffix = cmd.suf_mod ? 1 : 0; en.consts.suf_mod = cmd.suf_mod ? cmd.suf_mod : 1;
  memcpy(en.consts.suf_res, cmd.suf_res, sizeof(cmd.suf_res));
  en.consts.nlin = cmd.nlin; en.consts.lwant = cmd.lwant; memcpy(en.consts.lrow, cmd.lrow, sizeof(cmd.lrow));
  if (cmd.nlin) en.consts.has_suffix = 1;
  return en.be.set_consts(en.consts);
}

static std::string p2wpkh_address(const u32 h[5]);
// ------------------------------------------------------------------------------------ self-test
// Plants externally-generated keys (kat.h, from the independent Python reference) at chosen (thread, offset)
// positions of a search window and requires the engine to report exactly that key and nothing else. Runs on
// every start of the worker; the engine refuses to start if anything is off.
static bool selftest(Engine& en, std::string* detail) {
  const int H = BATCH_HALF, B = BATCH_KEYS;
  const u32 nb = 2;
  if (!en.build_consts((u128)B * nb)) { *detail = en.err; return false; }
  const u128 S = en.S;
  const u32 small = en.be.st_small, big = en.be.st_big;
  if (!en.be.alloc(std::max(small, big))) { *detail = en.be.err; return false; }

  // `tid` is the LOGICAL thread id (array index + tid_base); the big cases use tid_base to reach the highest
  // ids (all 22 offset-table bits) while launching only a few thousand threads.
  struct Case { u32 n, tid_base, tid; u64 off; const char* what; };
  const u32 top = (1u << OFF_BITS) - big;                 // window ending at the highest possible thread id
  const u32 alt = 0x155555u;                              // alternating bits 0,2,4,...,20
  std::vector<Case> cases = {
    {small, 0, 0, 0, "first key of first thread"},
    {small, 0, 0, (u64)H, "first centre"},
    {small, 0, small - 1, (u64)(S - 1), "last key of last thread"},
    {small, 0, small / 2 + 1, (u64)(B + H + 1 + std::min(36, H - 1)), "second batch, plus side"},   // centre c = B+H; c+1+i
    {small, 0, 17, (u64)(B + H - 1 - std::min(54, H - 1)), "second batch, minus side"},            // c-1-i
    {small, 0, 5, (u64)(B - 1), "last key of first batch"},
    {small, 0, 6, (u64)B, "first key of second batch"},
    {big, top, (1u << OFF_BITS) - 1, (u64)(S / 3), "highest thread id (all offset bits set)"},
    {big, alt - big / 2, alt, (u64)(S - 7), "alternating offset bits"},
    {big, (1u << 21) - big / 2, (1u << 21), (u64)H + 5, "thread id 2^21 (bit 21 only)"},
    {big, top, top + 100, (u64)H, "centre key with a large thread id"},
    {big, top, top + 7, (u64)(B + H), "second-batch centre with a large thread id"},
  };
  std::vector<HitRec> hits;
  int idx = 0;
  for (const Case& c : cases) {
    const KatKey& kat = KAT_KEYS[idx++ % KAT_COUNT];
    u128 key = parse_hex128(kat.key_hex);
    u128 chunk_start = key - ((u128)c.tid * S + c.off);
    u32 tgt[5]; pkh_words(kat.pkh_hex, tgt);
    if (!en.upload_target(tgt)) { *detail = en.be.err; return false; }
    if (!en.init_chunk(chunk_start, c.n, c.tid_base)) { *detail = std::string(c.what) + ": " + en.err; return false; }
    std::vector<HitRec> all;
    for (u32 b = 0; b < nb; b++) {          // one batch per launch: also tests state carry-over between launches
      float ms; if (!en.be.launch(b, 1, c.n, c.tid_base, &ms) || !en.be.read_hits(hits)) { *detail = std::string(c.what) + ": " + en.be.err; return false; }
      all.insert(all.end(), hits.begin(), hits.end());
    }
    bool ok = all.size() == 1 && all[0].tid == c.tid && all[0].off == c.off && en.hit_key(chunk_start, all[0]) == key;
    if (!ok) {
      *detail = std::string("known-answer test FAILED (") + c.what + "): expected 1 hit at tid=" + std::to_string(c.tid) +
                " off=" + std::to_string(c.off) + ", got " + std::to_string(all.size()) + " hit(s)";
      return false;
    }
  }
  // Negative control: the target of a key that is NOT in the searched window must produce no hit.
  {
    const KatKey& kat = KAT_KEYS[0]; u32 tgt[5]; pkh_words(kat.pkh_hex, tgt);
    u128 chunk_start = parse_hex128(kat.key_hex) + (u128)small * S + 1000;   // window lies entirely above the key
    en.upload_target(tgt);
    if (!en.init_chunk(chunk_start, small)) { *detail = "negative control: " + en.err; return false; }
    size_t n = 0;
    for (u32 b = 0; b < nb; b++) { float ms; if (!en.be.launch(b, 1, small, 0, &ms) || !en.be.read_hits(hits)) { *detail = en.be.err; return false; } n += hits.size(); }
    if (n != 0) { *detail = "negative control produced a false hit"; return false; }
  }
  // Low keys, just above the 2^16 floor: centres this small are the closest the batch table's multiples ever come.
  {
    en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0;
    const u32 place[3][2] = {{0, (u32)H}, {2, 7}, {3, (u32)(B + H + 1)}};      // {thread, offset in its span}
    for (int i = 0; i < KAT_LOW_COUNT; i++) {
      const KatKey& kat = KAT_LOW[i]; const u32 tid = place[i % 3][0]; const u64 off = place[i % 3][1];
      u128 key = parse_hex128(kat.key_hex), chunk_start = key - ((u128)tid * S + off);
      u32 tgt[5]; pkh_words(kat.pkh_hex, tgt);
      if (!en.upload_target(tgt) || !en.init_chunk(chunk_start, small)) { *detail = "low-key case: " + (en.err.empty() ? en.be.err : en.err); return false; }
      std::vector<HitRec> all;
      for (u32 b = 0; b < nb; b++) { float ms; if (!en.be.launch(b, 1, small, 0, &ms) || !en.be.read_hits(hits)) { *detail = "low-key case: " + en.be.err; return false; } all.insert(all.end(), hits.begin(), hits.end()); }
      if (all.size() != 1 || en.hit_key(chunk_start, all[0]) != key) { *detail = std::string("known-answer test FAILED (low key 0x") + kat.key_hex + ")"; return false; }
    }
  }
  // Vanity kernels: prefix window, prefix window + suffix, suffix only. Answers come from the independent Python
  // reference (vkat.h). Extra random hits are legitimate for short patterns, so the planted key must be among the hits
  // and EVERY hit must satisfy the same predicate on the CPU; the negative control must not find the other key.
  {
    en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0;
    auto be5 = [](const char* h40, u32 out[5]) { for (int i = 0; i < 5; i++) out[i] = (u32)strtoul(std::string(h40 + 8 * i, 8).c_str(), nullptr, 16); };
    auto runcmd = [&](const char* planted_hex, const Cmd& c, bool* found, std::string* why) -> bool {
      const int mode = c.vmode;
      if (!upload_vanity(en, c)) { *why = en.be.err; return false; }
      const u32 tid = small / 3, n = small; const u64 off = (u64)BATCH_KEYS + H + 3;
      u128 key = parse_hex128(planted_hex), chunk_start = key - ((u128)tid * S + off);
      if (!en.init_chunk(chunk_start, n)) { *why = en.err; return false; }
      *found = false;
      for (u32 b = 0; b < nb; b++) {
        float ms; if (!en.be.launch(b, 1, n, 0, &ms, mode) || !en.be.read_hits(hits)) { *why = en.be.err; return false; }
        for (const HitRec& h : hits) {
          u128 k = en.hit_key(chunk_start, h); u64 kk[4]; limbs128(k, kk); aff a; u32 hh[5];
          if (!scalar_mul_g(kk, &a)) { *why = "vanity hit key is invalid"; return false; }
          hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, hh);
          if (!vanity_match(en.consts, mode, hh)) { *why = "GPU vanity hit fails the CPU predicate"; return false; }
          if (k == key) *found = true;
        }
      }
      return true;
    };
    auto run = [&](const VKat& planted, const VKat& pat, int mode, bool use_suffix, u64 mod, u64 res, bool* found, std::string* why) -> bool {
      Cmd c; c.vmode = mode; be5(pat.lo40, c.plo[0]); be5(pat.hi40, c.phi[0]); c.nwin = mode == 1 ? 1 : 0; c.suf_mod = use_suffix ? mod : 0; c.nres = use_suffix ? 1 : 0; c.suf_res[0] = res;
      return runcmd(planted.key_hex, c, found, why);
    };
    // Case-insensitive sets (several windows / remainders), from the Python reference: asked with the opposite case of every letter.
    auto runci = [&](const VKat& planted, const VKat& pat, int mode, bool with_suffix, bool* found, std::string* why) -> bool {
      Cmd c; c.vmode = mode; c.nwin = mode == 1 ? (u32)pat.nciwin : 0; c.suf_mod = with_suffix ? pat.cimod : 0; c.nres = with_suffix ? (u32)pat.ncires : 0;
      for (u32 w = 0; w < c.nwin; w++) { be5(pat.ciwin + 80 * w, c.plo[w]); be5(pat.ciwin + 80 * w + 40, c.phi[w]); }
      for (u32 r = 0; r < c.nres; r++) c.suf_res[r] = pat.cires[r];
      return runcmd(planted.key_hex, c, found, why);
    };
    int ncase = 0;
    for (int i = 0; i < VKAT_COUNT; i++) {
      const VKat& v = VKATS[i]; const VKat& other = VKATS[(i + 1) % VKAT_COUNT]; bool f; std::string why;
      if (!run(v, v, 1, false, 0, 0, &f, &why) || !f) { *detail = "vanity known-answer failed (prefix window) #" + std::to_string(i) + " " + why; return false; }
      if (!run(v, v, 1, true, v.mod3, v.res3, &f, &why) || !f) { *detail = "vanity known-answer failed (prefix + suffix) #" + std::to_string(i) + " " + why; return false; }
      if (!run(v, v, 2, true, v.mod4, v.res4, &f, &why) || !f) { *detail = "vanity known-answer failed (suffix only) #" + std::to_string(i) + " " + why; return false; }
      if (!run(v, other, 1, false, 0, 0, &f, &why) || f) { *detail = "vanity negative control (prefix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (!run(v, other, 2, true, other.mod4, other.res4, &f, &why) || f) { *detail = "vanity negative control (suffix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (!run(v, v, 1, true, v.mod3, (v.res3 + 1) % v.mod3, &f, &why) || f) { *detail = "vanity negative control (wrong suffix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      ncase += 6;
      if (!runci(v, v, 1, false, &f, &why) || !f) { *detail = "vanity known-answer failed (case-insensitive prefix) #" + std::to_string(i) + " " + why; return false; }
      if (!runci(v, v, 1, true, &f, &why) || !f) { *detail = "vanity known-answer failed (case-insensitive prefix + suffix) #" + std::to_string(i) + " " + why; return false; }
      if (!runci(v, v, 2, true, &f, &why) || !f) { *detail = "vanity known-answer failed (case-insensitive suffix) #" + std::to_string(i) + " " + why; return false; }
      if (!runci(v, other, 1, false, &f, &why) || f) { *detail = "vanity negative control (case-insensitive prefix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (!runci(v, other, 2, true, &f, &why) || f) { *detail = "vanity negative control (case-insensitive suffix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (v.swapwin[0]) {   // the exact-case window of the swapped prefix is a different set of addresses: it must NOT contain this key
        VKat sw = v; sw.lo40 = v.swapwin; sw.hi40 = v.swapwin + 40;
        if (!run(v, sw, 1, false, 0, 0, &f, &why) || f) { *detail = "vanity negative control (wrong-case prefix) found a key it must not " + std::to_string(i) + " " + why; return false; }
        ncase += 1;
      }
      ncase += 5;
    }
    // bech32 (bc1q): prefix window, prefix + parity-row suffix, suffix only (inside the checksum and reaching into the data).
    auto runb = [&](const BKat& planted, const BKat& pat, int mode, const char* rows, const char* bits, int flip, bool* found, std::string* why) -> bool {
      Cmd c; c.vmode = mode; c.atype = 1;
      if (mode == 1) { be5(pat.lo40, c.plo[0]); be5(pat.hi40, c.phi[0]); c.nwin = 1; }
      if (rows) { c.nlin = (u32)strlen(bits); for (u32 r = 0; r < c.nlin; r++) { be5(rows + 40 * r, c.lrow[r]); if ((bits[r] == '1') != (flip == (int)r)) c.lwant |= 1ULL << r; } }
      return runcmd(planted.key_hex, c, found, why);
    };
    int nb32 = 0;
    for (int i = 0; i < BKAT_COUNT; i++) {
      const BKat& v = BKATS[i]; const BKat& other = BKATS[(i + 1) % BKAT_COUNT]; bool f; std::string why;
      { u64 kk[4]; limbs128(parse_hex128(v.key_hex), kk); aff a; u32 hh[5];
        if (!scalar_mul_g(kk, &a)) { *detail = "bech32 known-answer key invalid"; return false; }
        hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, hh);
        if (p2wpkh_address(hh) != v.addr) { *detail = std::string("bech32 address encoding wrong for #") + std::to_string(i) + " (" + p2wpkh_address(hh) + ")"; return false; } }
      if (!runb(v, v, 1, nullptr, nullptr, -1, &f, &why) || !f) { *detail = "bech32 known-answer failed (prefix window) #" + std::to_string(i) + " " + why; return false; }
      if (!runb(v, v, 1, v.rows3, v.bits3, -1, &f, &why) || !f) { *detail = "bech32 known-answer failed (prefix + suffix) #" + std::to_string(i) + " " + why; return false; }
      if (!runb(v, v, 3, v.rows4, v.bits4, -1, &f, &why) || !f) { *detail = "bech32 known-answer failed (suffix only) #" + std::to_string(i) + " " + why; return false; }
      if (!runb(v, v, 3, v.rows8, v.bits8, -1, &f, &why) || !f) { *detail = "bech32 known-answer failed (8-char suffix) #" + std::to_string(i) + " " + why; return false; }
      if (!runb(v, other, 1, nullptr, nullptr, -1, &f, &why) || f) { *detail = "bech32 negative control (prefix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (!runb(v, other, 3, other.rows8, other.bits8, -1, &f, &why) || f) { *detail = "bech32 negative control (suffix) found a key it must not " + std::to_string(i) + " " + why; return false; }
      if (!runb(v, v, 3, v.rows8, v.bits8, i * 7 % 40, &f, &why) || f) { *detail = "bech32 negative control (one row flipped) found a key it must not " + std::to_string(i) + " " + why; return false; }
      nb32 += 7;
    }
    *detail = std::to_string(cases.size()) + " known-answer cases + negative control + " + std::to_string(KAT_LOW_COUNT) + " low keys + " + std::to_string(ncase) + " vanity cases + " + std::to_string(nb32) + " bech32 cases";
    return true;
  }
}

// ------------------------------------------------------------------------------------ control plane
static std::mutex g_mu; static std::condition_variable g_cv;
static std::deque<Cmd> g_cmds; static std::atomic<bool> g_stop{false}, g_quit{false}; static std::atomic<int> g_duty{100};
// g_superseded: the running session is being replaced by a newer start/vanity. g_stop_acked: the last session already
// reported its end because of a `stop` command, so the queued `stop` must not produce a second `stopped` event.
static std::atomic<bool> g_superseded{false}, g_stop_acked{false};
static const char* end_reason() { if (g_superseded) return "superseded"; g_stop_acked = true; return "stop"; }
static const u128 MIN_KEY = (u128)1 << 16;   // every centre key then sits far above the batch table's multiples (<= BATCH_KEYS)

static void reader_thread() {
  std::string line;
  while (std::getline(std::cin, line)) {
    Cmd c; char kind[16] = {0}, a[64] = {0}, b[64] = {0}, h[64] = {0}; int duty = 100;
    int n = sscanf(line.c_str(), "%15s %63s %63s %63s %d", kind, a, b, h, &duty);
    if (n < 1) continue;
    c.kind = kind;
    if (c.kind == "vanityset") {
      // vanityset <mode 1|2> <want> <duty> <sufMod> <nwin> <nres> then nwin x (<lo40> <hi40>) then nres x <residue>
      std::istringstream is(line); std::string k; int vm = 0, want = 1, vd = 100; unsigned long long sm = 0; unsigned nw = 0, nr = 0;
      bool ok = (bool)(is >> k >> vm >> want >> vd >> sm >> nw >> nr);
      ok = ok && (vm == 1 || vm == 2) && want >= 1 && want <= 1000 && vd >= 1 && vd <= 100 && sm < (1ULL << 46) && nw <= (unsigned)MAX_WIN && nr <= (unsigned)MAX_RES;
      ok = ok && (vm == 1 ? nw >= 1 : nw == 0) && (nr == 0 ? sm == 0 && vm == 1 : sm >= 2);
      for (unsigned w = 0; ok && w < nw; w++) {
        std::string lo, hi; ok = (bool)(is >> lo >> hi) && lo.size() == 40 && hi.size() == 40 && is_hex(lo) && is_hex(hi);
        if (!ok) break;
        for (int i = 0; i < 5; i++) { c.plo[w][i] = (u32)strtoul(lo.substr(8 * i, 8).c_str(), nullptr, 16); c.phi[w][i] = (u32)strtoul(hi.substr(8 * i, 8).c_str(), nullptr, 16); }
        for (int i = 0; i < 5; i++) { if (c.plo[w][i] < c.phi[w][i]) break; if (c.plo[w][i] > c.phi[w][i]) { ok = false; break; } }
      }
      for (unsigned i = 0; ok && i < nr; i++) { unsigned long long r = 0; ok = (bool)(is >> r) && r < sm; c.suf_res[i] = r; }
      std::string extra; if (ok && (is >> extra)) ok = false;
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\"}"); continue; }
      c.kind = "vanity"; c.vmode = vm; c.want = want; c.duty = vd; c.suf_mod = sm; c.nwin = nw; c.nres = nr;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "vanitybech") {
      // vanitybech <mode 1|3> <want> <duty> <nwin> <nlin> then nwin x (<lo40> <hi40>) then nlin x (<row40> <bit 0|1>)
      std::istringstream is(line); std::string k; int vm = 0, want = 1, vd = 100; unsigned nw = 0, nl = 0;
      bool ok = (bool)(is >> k >> vm >> want >> vd >> nw >> nl);
      ok = ok && (vm == 1 || vm == 3) && want >= 1 && want <= 1000 && vd >= 1 && vd <= 100 && nw <= (unsigned)MAX_WIN && nl <= (unsigned)MAX_LIN;
      ok = ok && (vm == 1 ? nw >= 1 : nw == 0 && nl >= 1);
      for (unsigned w = 0; ok && w < nw; w++) {
        std::string lo, hi; ok = (bool)(is >> lo >> hi) && lo.size() == 40 && hi.size() == 40 && is_hex(lo) && is_hex(hi);
        if (!ok) break;
        for (int i = 0; i < 5; i++) { c.plo[w][i] = (u32)strtoul(lo.substr(8 * i, 8).c_str(), nullptr, 16); c.phi[w][i] = (u32)strtoul(hi.substr(8 * i, 8).c_str(), nullptr, 16); }
        for (int i = 0; i < 5; i++) { if (c.plo[w][i] < c.phi[w][i]) break; if (c.plo[w][i] > c.phi[w][i]) { ok = false; break; } }
      }
      for (unsigned r = 0; ok && r < nl; r++) {
        std::string row; int bit = -1; ok = (bool)(is >> row >> bit) && row.size() == 40 && is_hex(row) && (bit == 0 || bit == 1);
        if (!ok) break;
        for (int i = 0; i < 5; i++) c.lrow[r][i] = (u32)strtoul(row.substr(8 * i, 8).c_str(), nullptr, 16);
        ok = (c.lrow[r][0] | c.lrow[r][1] | c.lrow[r][2] | c.lrow[r][3] | c.lrow[r][4]) != 0;   // an empty row tests nothing
        if (bit) c.lwant |= 1ULL << r;
      }
      std::string extra; if (ok && (is >> extra)) ok = false;
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\"}"); continue; }
      c.kind = "vanity"; c.vmode = vm; c.want = want; c.duty = vd; c.nwin = nw; c.nlin = nl; c.atype = 1; c.suf_mod = 0; c.nres = 0;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "vanity") {
      // vanity <mode 1|2> <plo40|-> <phi40|-> <sufMod> <sufRes> <want> <duty>
      int vm = 0, want = 1, vd = 100; char lo[64] = {0}, hi[64] = {0}; unsigned long long sm = 0, sr = 0;
      int vn = sscanf(line.c_str(), "%*s %d %63s %63s %llu %llu %d %d", &vm, lo, hi, &sm, &sr, &want, &vd);
      bool ok = vn == 7 && (vm == 1 || vm == 2) && want >= 1 && want <= 1000 && vd >= 1 && vd <= 100 && sm < (1ULL << 46) && (sm == 0 || sr < sm);
      if (ok && vm == 1) {
        ok = strlen(lo) == 40 && strlen(hi) == 40 && is_hex(lo) && is_hex(hi);
        if (ok) { for (int i = 0; i < 5; i++) { c.plo[0][i] = (u32)strtoul(std::string(lo + 8 * i, 8).c_str(), nullptr, 16); c.phi[0][i] = (u32)strtoul(std::string(hi + 8 * i, 8).c_str(), nullptr, 16); }
          c.nwin = 1;
          for (int i = 0; i < 5; i++) { if (c.plo[0][i] < c.phi[0][i]) break; if (c.plo[0][i] > c.phi[0][i]) { ok = false; break; } } }
      }
      if (ok && vm == 2) ok = sm >= 2;   // suffix-only needs a real suffix
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\"}"); continue; }
      c.vmode = vm; c.suf_mod = sm; c.nres = sm ? 1 : 0; c.suf_res[0] = sr; c.want = want; c.duty = vd;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "start") {
      if (n < 4 || !is_hex(a) || !is_hex(b) || strlen(h) != 40 || !is_hex(h) || strlen(a) > 30 || strlen(b) > 30) { emit("{\"ev\":\"error\",\"msg\":\"bad start command\"}"); continue; }
      c.rs = parse_hex128(a); c.re = parse_hex128(b); pkh_words(h, c.pkh); c.duty = (n >= 5 && duty >= 1 && duty <= 100) ? duty : 100;
      g_superseded = true; g_stop = true;   // a new start ends any running session; main() clears the flags when it begins the new one
    } else if (c.kind == "stop") { g_stop = true; }
    else if (c.kind == "throttle") { int d = atoi(a); if (d >= 1 && d <= 100) g_duty = d; continue; }
    else if (c.kind == "quit") { g_quit = true; g_stop = true; }
    else continue;
    { std::lock_guard<std::mutex> lk(g_mu); g_cmds.push_back(c); }
    g_cv.notify_all();
  }
  g_quit = true; g_stop = true;        // parent closed stdin: never keep the GPU busy as an orphan
  g_cv.notify_all();
}

// Returns false on fatal engine error.
static bool run_session(Engine& en, const Cmd& cmd) {
  const u128 range = cmd.re - cmd.rs + 1;
  const u128 chunk_keys = (u128)en.threads * en.S;
  if (cmd.rs < MIN_KEY) { emit("{\"ev\":\"error\",\"msg\":\"range start must be >= 2^16 for the native engine\"}"); return true; }
  if (cmd.re < cmd.rs || range < chunk_keys) { emit("{\"ev\":\"error\",\"msg\":\"range smaller than one chunk (%s keys)\"}", dec128(chunk_keys).c_str()); return true; }
  if (!en.upload_target(cmd.pkh)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
  g_duty = cmd.duty;

  u128 total = 0; u32 iters = 1;
  std::deque<std::pair<double, u128>> win; double last_prog = 0; const double t_begin = now_s();
  while (!g_stop) {
    const u128 chunk_start = cmd.rs + random128() % (range - chunk_keys + 1);
    if (!en.init_chunk(chunk_start, en.threads)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err).c_str()); return false; }
    u64 done = 0;
    while (!g_stop && done < en.chunk_batches) {
      const u32 nb = (u32)std::min<u64>(iters, en.chunk_batches - done);
      float ms = 0;
      if (!en.be.launch(done, nb, en.threads, 0, &ms)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      std::vector<HitRec> hits;
      if (!en.be.read_hits(hits)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      done += nb; total += (u128)en.threads * nb * BATCH_KEYS;
      for (const HitRec& h : hits) {
        u128 key = en.hit_key(chunk_start, h);
        if (key >= cmd.rs && key <= cmd.re && Engine::key_matches(key, cmd.pkh)) {
          emit("{\"ev\":\"hit\",\"priv\":\"%s\"}", hex128(key).c_str());
          g_stop = true; emit("{\"ev\":\"stopped\",\"reason\":\"hit\"}"); return true;
        }
        emit("{\"ev\":\"reject\",\"msg\":\"GPU reported a key that failed CPU verification\",\"priv\":\"%s\"}", hex128(key).c_str());
      }
      // keep each launch near target_ms (responsive stop, no display watchdog), grow/shrink smoothly
      double want = ms > 0.01f ? (double)iters * en.target_ms / ms : (double)iters * 2;
      want = std::max(0.5 * iters, std::min(2.0 * iters, want));
      iters = (u32)std::max(1.0, std::min(want, 65536.0));
      int duty = g_duty;
      if (duty < 100 && ms > 0) std::this_thread::sleep_for(std::chrono::microseconds((long)(ms * 1000.0 * (100 - duty) / duty)));

      double t = now_s(); win.emplace_back(t, total); while (win.size() > 2 && t - win.front().first > 15.0) win.pop_front();
      if (t - last_prog >= 1.0) {
        last_prog = t; double rate = 0;
        if (win.size() >= 2 && win.back().first - win.front().first >= 1.0)
          rate = (double)(win.back().second - win.front().second) / (win.back().first - win.front().first);
        emit("{\"ev\":\"progress\",\"total\":\"%s\",\"rate\":%.0f,\"chunk\":\"%s\",\"span\":\"%s\",\"launch\":%llu}",
             dec128(total).c_str(), rate, hex128(chunk_start).c_str(), dec128(chunk_keys).c_str(),
             (unsigned long long)((u128)en.threads * iters * BATCH_KEYS));
      }
    }
  }
  emit("{\"ev\":\"stopped\",\"reason\":\"%s\",\"total\":\"%s\",\"seconds\":%.1f}", end_reason(), dec128(total).c_str(), now_s() - t_begin);
  return true;
}

// ------------------------------------------------------------------------------------ vanity session
static std::string base58_encode(const unsigned char* in, int n) {
  static const char* A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  std::vector<unsigned char> d(in, in + n); std::string out;
  int start = 0; while (start < n && d[start] == 0) start++;
  int zeros = start;
  while (start < n) {                                   // repeated division by 58
    int rem = 0;
    for (int i = start; i < n; i++) { int cur = rem * 256 + d[i]; d[i] = (unsigned char)(cur / 58); rem = cur % 58; }
    out += A[rem];
    while (start < n && d[start] == 0) start++;
  }
  out.append((size_t)zeros, '1');
  std::reverse(out.begin(), out.end());
  return out;
}
static std::string p2pkh_address(const u32 h[5]) {
  unsigned char p[25]; p[0] = 0;
  for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) p[1 + 4 * i + j] = (unsigned char)(h[i] >> (8 * j));
  u32 ck = payload_checksum(h);
  for (int j = 0; j < 4; j++) p[21 + j] = (unsigned char)(ck >> (24 - 8 * j));
  return base58_encode(p, 25);
}
// BIP173 bech32 for witness v0 with a 20-byte program (hash160 words are little-endian, as hash160_pub writes them).
static std::string p2wpkh_address(const u32 h[5]) {
  static const char* CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  static const u32 GEN[5] = {0x3b6a57b2u, 0x26508e6du, 0x1ea119fau, 0x3d4233ddu, 0x2a1462b3u};
  unsigned char p[20]; for (int i = 0; i < 5; i++) for (int j = 0; j < 4; j++) p[4 * i + j] = (unsigned char)(h[i] >> (8 * j));
  std::vector<int> d; d.push_back(0);
  u32 acc = 0; int bits = 0;
  for (int i = 0; i < 20; i++) { acc = (acc << 8) | p[i]; bits += 8; while (bits >= 5) { bits -= 5; d.push_back((acc >> bits) & 31); } }
  std::vector<int> v = {3, 3, 0, 2, 3};                 // hrp_expand("bc")
  v.insert(v.end(), d.begin(), d.end()); for (int i = 0; i < 6; i++) v.push_back(0);
  u32 chk = 1;
  for (int x : v) { u32 b = chk >> 25; chk = ((chk & 0x1ffffffu) << 5) ^ (u32)x; for (int i = 0; i < 5; i++) if ((b >> i) & 1u) chk ^= GEN[i]; }
  chk ^= 1u;
  std::string out = "bc1";
  for (int x : d) out += CS[x];
  for (int i = 0; i < 6; i++) out += CS[(chk >> (5 * (5 - i))) & 31];
  return out;
}
static std::string key256_hex(const u64 k[4]) {
  char b[80]; snprintf(b, sizeof b, "%016llx%016llx%016llx%016llx", (unsigned long long)k[3], (unsigned long long)k[2], (unsigned long long)k[1], (unsigned long long)k[0]);
  return b;
}
static void random256(u64 out[4]) {
  static std::random_device rd;
  for (int i = 0; i < 4; i++) out[i] = ((u64)rd() << 32) | (u64)rd();
  out[3] &= 0x7FFFFFFFFFFFFFFFULL;                      // < 2^255: base + window can never wrap past the curve order
  if ((out[0] | out[1] | out[2] | out[3]) == 0) out[0] = 1;
}
// Searches full 256-bit private keys: key = B + w, where B is a fresh random 255-bit base for every chunk and w is
// a random window position. Every GPU hit is recomputed and re-checked on the CPU before it is reported.
static bool run_vanity(Engine& en, const Cmd& cmd) {
  if (!upload_vanity(en, cmd)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
  g_duty = cmd.duty;
  const int mode = cmd.vmode;
  u128 total = 0; u32 iters = 1; int found = 0;
  std::deque<std::pair<double, u128>> win; double last_prog = 0; const double t_begin = now_s();
  while (!g_stop) {
    random256(en.B);
    const u128 chunk_start = random128() >> 28;          // < 2^100
    if (!en.init_chunk(chunk_start, en.threads)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err).c_str()); return false; }
    u64 done = 0;
    while (!g_stop && done < en.chunk_batches) {
      const u32 nb = (u32)std::min<u64>(iters, en.chunk_batches - done);
      float ms = 0;
      if (!en.be.launch(done, nb, en.threads, 0, &ms, mode)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      std::vector<HitRec> hits;
      if (!en.be.read_hits(hits)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      done += nb; total += (u128)en.threads * nb * BATCH_KEYS;
      for (const HitRec& h : hits) {
        if (found >= cmd.want) break;
        u64 k[4]; en.scalar256(en.hit_key(chunk_start, h), k);
        aff a; u32 hh[5] = {0, 0, 0, 0, 0}; bool pt = scalar_mul_g(k, &a);
        if (pt) hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, hh);
        if (pt && vanity_match(en.consts, mode, hh)) {
          found++;
          emit("{\"ev\":\"vhit\",\"priv\":\"%s\",\"addr\":\"%s\",\"n\":%d}", key256_hex(k).c_str(), (cmd.atype == 1 ? p2wpkh_address(hh) : p2pkh_address(hh)).c_str(), found);
        } else {
          emit("{\"ev\":\"reject\",\"msg\":\"GPU reported a vanity candidate that failed CPU verification\"}");
        }
      }
      if (found >= cmd.want) { g_stop = true; emit("{\"ev\":\"stopped\",\"kind\":\"vanity\",\"reason\":\"done\",\"found\":%d,\"total\":\"%s\",\"seconds\":%.1f}", found, dec128(total).c_str(), now_s() - t_begin); en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0; return true; }
      double want = ms > 0.01f ? (double)iters * en.target_ms / ms : (double)iters * 2;
      want = std::max(0.5 * iters, std::min(2.0 * iters, want));
      iters = (u32)std::max(1.0, std::min(want, 65536.0));
      int duty = g_duty;
      if (duty < 100 && ms > 0) std::this_thread::sleep_for(std::chrono::microseconds((long)(ms * 1000.0 * (100 - duty) / duty)));
      double t = now_s(); win.emplace_back(t, total); while (win.size() > 2 && t - win.front().first > 15.0) win.pop_front();
      if (t - last_prog >= 1.0) {
        last_prog = t; double rate = 0;
        if (win.size() >= 2 && win.back().first - win.front().first >= 1.0)
          rate = (double)(win.back().second - win.front().second) / (win.back().first - win.front().first);
        emit("{\"ev\":\"progress\",\"kind\":\"vanity\",\"total\":\"%s\",\"rate\":%.0f,\"found\":%d}", dec128(total).c_str(), rate, found);
      }
    }
  }
  en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0;
  emit("{\"ev\":\"stopped\",\"kind\":\"vanity\",\"reason\":\"%s\",\"found\":%d,\"total\":\"%s\",\"seconds\":%.1f}", end_reason(), found, dec128(total).c_str(), now_s() - t_begin);
  return true;
}

// --list-devices: one JSON line describing every device this build can use, then exit. No self-test, no allocation.
static int list_devices() {
#ifdef KRACKPOT_CPU
  emit("{\"ev\":\"devices\",\"devices\":[{\"index\":0,\"name\":\"CPU reference\",\"memMB\":0,\"sm\":0,\"pci\":\"\"}]}");
#else
  int n = 0; cudaError_t e = cudaGetDeviceCount(&n);
  if (e != cudaSuccess) { emit("{\"ev\":\"devices\",\"devices\":[],\"error\":\"%s\"}", jesc(cudaGetErrorString(e)).c_str()); return 0; }
  std::string out = "{\"ev\":\"devices\",\"devices\":[";
  for (int i = 0; i < n; i++) {
    cudaDeviceProp p; if (cudaGetDeviceProperties(&p, i) != cudaSuccess) continue;
    char pci[32]; snprintf(pci, sizeof pci, "%08x:%02x:%02x.0", p.pciDomainID, p.pciBusID, p.pciDeviceID);
    char item[512]; snprintf(item, sizeof item, "%s{\"index\":%d,\"name\":\"%s\",\"memMB\":%llu,\"sm\":%d,\"pci\":\"%s\"}",
                             out.back() == '[' ? "" : ",", i, jesc(p.name).c_str(), (unsigned long long)(p.totalGlobalMem >> 20), p.multiProcessorCount, pci);
    out += item;
  }
  out += "]}";
  emit("%s", out.c_str());
#endif
  return 0;
}

int main(int argc, char** argv) {
  int device = 0, bps = 0; long threads_override = 0; bool selftest_only = false; int bench_s = 0;
  Engine en;
  for (int i = 1; i < argc; i++) {
    std::string a = argv[i]; auto nx = [&]() { return i + 1 < argc ? std::string(argv[++i]) : std::string("0"); };
    if (a == "--device") device = atoi(nx().c_str());
    else if (a == "--blocks-per-sm") bps = atoi(nx().c_str());
    else if (a == "--threads") threads_override = atol(nx().c_str());
    else if (a == "--chunk-batches") en.chunk_batches = (u32)atol(nx().c_str());
    else if (a == "--target-ms") en.target_ms = atof(nx().c_str());
    else if (a == "--selftest-cache") (void)nx();   // accepted for compatibility; the self-test is now fast enough to always run in full
    else if (a == "--selftest-only") selftest_only = true;
    else if (a == "--bench") bench_s = atoi(nx().c_str());
    else if (a == "--list-devices") return list_devices();
    else if (a == "--help") { puts("krackpot-cuda [--list-devices] [--device N] [--blocks-per-sm N] [--threads N] [--chunk-batches N] [--target-ms N] [--selftest-only] [--bench SECONDS]"); return 0; }
  }
  if (!en.be.init(device, bps)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("GPU init failed: " + en.be.err).c_str()); return 3; }
  en.threads = threads_override > 0 ? (u32)std::min<long>(threads_override, 1L << OFF_BITS) : std::min<u32>(en.be.default_threads, 1u << OFF_BITS);
  std::string detail;
  if (!selftest(en, &detail)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("self-test failed: " + detail).c_str()); return 3; }
  // Real chunk geometry (the self-test used a small span).
  if (!en.be.alloc(en.threads)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return 3; }
  if (!en.build_consts((u128)BATCH_KEYS * en.chunk_batches)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err).c_str()); return 3; }
  emit("{\"ev\":\"ready\",\"gpu\":\"%s\",\"selftest\":\"%s\",\"threads\":%u,\"batchKeys\":%d,\"chunkKeys\":\"%s\",\"engine\":\"%s\"}",
       jesc(en.be.name).c_str(), jesc(detail).c_str(), en.threads, BATCH_KEYS, dec128((u128)en.threads * en.S).c_str(),
#ifdef KRACKPOT_CPU
       "cpu"
#else
       "cuda"
#endif
  );
  if (selftest_only) return 0;

  if (bench_s > 0) {   // keys/s on this machine, no protocol: for tuning (BATCH_HALF, --blocks-per-sm, ...)
    Cmd c; c.rs = (u128)1 << 70; c.re = ((u128)1 << 71) - 1; for (int i = 0; i < 5; i++) c.pkh[i] = 0xdeadbeefu + i; c.duty = 100;
    std::thread([bench_s]() { std::this_thread::sleep_for(std::chrono::seconds(bench_s)); g_stop = true; }).detach();
    run_session(en, c); return 0;
  }

  std::thread(reader_thread).detach();
  while (!g_quit) {
    Cmd c; bool superseded = false;
    { std::unique_lock<std::mutex> lk(g_mu); g_cv.wait(lk, [] { return !g_cmds.empty() || g_quit; });
      if (g_quit) break; c = g_cmds.front(); g_cmds.pop_front();
      superseded = !g_cmds.empty(); }       // any later queued start/stop/quit overrides this start
    if ((c.kind == "start" || c.kind == "vanity") && superseded) continue;
    if (c.kind == "start") { g_stop = false; g_superseded = false; g_stop_acked = false; if (!run_session(en, c)) return 4; }
    else if (c.kind == "vanity") { g_stop = false; g_superseded = false; g_stop_acked = false; if (!run_vanity(en, c)) return 4; }
    else if (c.kind == "stop") { if (g_stop_acked) g_stop_acked = false; else emit("{\"ev\":\"stopped\",\"reason\":\"idle\"}"); }
  }
  return 0;
}
