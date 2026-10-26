// krackpot-cuda: the search worker. Speaks a line protocol on stdin/stdout so the Electron tray app can
// drive it and keep all claiming logic where it already lives (the page).
//
//   stdin  (one command per line):  start <rangeStartHex> <rangeEndHex> <hash160Hex> <dutyPercent>
//                                   stop | throttle <percent> | quit
//   stdout (one JSON object per line): ready | progress | hit | stopped | error | fatal | reject | log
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
#include <string>
#include <thread>
#include <vector>

#include "kernels.h"
#include "kat.h"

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
    e = cudaOccupancyMaxActiveBlocksPerMultiprocessor(&bps, k_search, KP_BLOCK, 0);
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
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms) {
    cudaError_t e = cudaMemset(dcnt, 0, sizeof(u32)); if (e != cudaSuccess) return fail("memset", e);
    cudaEventRecord(e0);
    k_search<<<(n + KP_BLOCK - 1) / KP_BLOCK, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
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
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms) {
    cnt = 0; double t0 = now_s();
    for (u32 t = 0; t < n; t++) search_thread(t, tid_base, batch0, nb, sx.data(), sy.data(), hits.data(), &cnt);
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
  bool upload_target(const u32 t[5]) { memcpy(consts.target, t, sizeof(consts.target)); return be.set_consts(consts); }

  // Init all thread start points for a chunk beginning at key `chunk_start`, then spot-check three
  // threads against the CPU so a silent init error can never turn into a silent miss.
  bool init_chunk(u128 chunk_start, u32 n, u32 tid_base = 0) {
    aff base; u64 k[4]; limbs128(chunk_start + BATCH_HALF, k);
    if (!scalar_mul_g(k, &base)) { err = "base point failed"; return false; }
    if (!be.init_chunk(base, n, tid_base)) { err = be.err; return false; }
    const u32 probe[3] = {0, n / 2, n - 1};
    for (u32 t : probe) {
      fe x, y; if (!be.read_state(t, &x, &y)) { err = be.err; return false; }
      aff want; u64 kk[4]; limbs128(chunk_start + BATCH_HALF + (u128)(t + tid_base) * S, kk);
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
  *detail = std::to_string(cases.size()) + " known-answer cases + negative control";
  return true;
}

// ------------------------------------------------------------------------------------ control plane
struct Cmd { std::string kind; u128 rs = 0, re = 0; u32 pkh[5] = {0}; int duty = 100; };
static std::mutex g_mu; static std::condition_variable g_cv;
static std::deque<Cmd> g_cmds; static std::atomic<bool> g_stop{false}, g_quit{false}; static std::atomic<int> g_duty{100};

static void reader_thread() {
  std::string line;
  while (std::getline(std::cin, line)) {
    Cmd c; char kind[16] = {0}, a[64] = {0}, b[64] = {0}, h[64] = {0}; int duty = 100;
    int n = sscanf(line.c_str(), "%15s %63s %63s %63s %d", kind, a, b, h, &duty);
    if (n < 1) continue;
    c.kind = kind;
    if (c.kind == "start") {
      if (n < 4 || !is_hex(a) || !is_hex(b) || strlen(h) != 40 || !is_hex(h) || strlen(a) > 30 || strlen(b) > 30) { emit("{\"ev\":\"error\",\"msg\":\"bad start command\"}"); continue; }
      c.rs = parse_hex128(a); c.re = parse_hex128(b); pkh_words(h, c.pkh); c.duty = (n >= 5 && duty >= 1 && duty <= 100) ? duty : 100;
      g_stop = true;   // a new start ends any running session; main() clears the flag when it begins the new one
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
  if (cmd.rs < ((u128)1 << 50)) { emit("{\"ev\":\"error\",\"msg\":\"range start must be >= 2^50 for the native engine\"}"); return true; }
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
  emit("{\"ev\":\"stopped\",\"reason\":\"stop\",\"total\":\"%s\",\"seconds\":%.1f}", dec128(total).c_str(), now_s() - t_begin);
  return true;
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
    else if (a == "--help") { puts("krackpot-cuda [--device N] [--blocks-per-sm N] [--threads N] [--chunk-batches N] [--target-ms N] [--selftest-only] [--bench SECONDS]"); return 0; }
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
    if (c.kind == "start" && superseded) continue;
    if (c.kind == "start") { g_stop = false; if (!run_session(en, c)) return 4; }
    else if (c.kind == "stop") { emit("{\"ev\":\"stopped\",\"reason\":\"idle\"}"); }
  }
  return 0;
}
