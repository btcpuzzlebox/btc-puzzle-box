// puzzlebox-cuda: the search worker. Speaks a line protocol on stdin/stdout so the Electron tray app can
// drive it and keep all claiming logic where it already lives (the page).
//
//   stdin  (one command per line):  start <rangeStartHex> <rangeEndHex> <hash160Hex> <dutyPercent>
//                                   vanity <mode> <plo40|-> <phi40|-> <sufMod> <sufRes> <want> <dutyPercent>      one window, one remainder
//                                   vanityset <mode> <want> <duty> <sufMod> <nwin> <nres> [<lo40> <hi40>]... [<res>]...   several (case-insensitive)
//                                   vanitybech <mode 1|3> <want> <duty> <nwin> <nlin> [<lo40> <hi40>]... [<row40> <bit>]...   bc1q (P2WPKH)
//                                   vanitydfa <atype 0|1> <want> <duty> <cut> <rep 0|1> <nstate> <nsym> <start> <accept> <cls|-> <next>   a pattern machine (src/dfa.h)
//                                   kangaroo <qx64> <qy64> <startHex> <widthHex> <dpBits> <duty> <jump0Hex> ... <jump31Hex>
//                                   kreseed <index>...  (kangaroos that merged with one of their own kind)
//                                   stop | throttle <percent> | pause | resume | quit
//                                   (pause: a kangaroo herd stops walking but stays in GPU memory; resume carries on)
//   stdout (one JSON object per line): ready | progress | hit | cc | vhit | kready | dp | kprogress | stopped | error | fatal | reject | log
//     ready carries "patterns": whether this build runs vanitydfa (the Vulkan engine does not). The app and its workers are
//     built apart, so a command line with an unknown first word is answered with an error rather than ignored, and every
//     command error names its command in "cmd": the app can then end the search it belongs to.
//
// Built three ways from this single file:  nvcc -> GPU engine (CUDA);  g++ -DPUZZLEBOX_CPU -> CPU reference engine
// (used by the tests; identical kernels, run sequentially);  g++ -DPUZZLEBOX_VULKAN -> Vulkan engine for AMD and Intel
// GPUs (src/vk_backend.h; the kernels are the GLSL port in native/vulkan/: the puzzle scan and kangaroo, not vanity yet).
#include <algorithm>
#include <functional>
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
#include <memory>
#include <vector>

#include "kernels.h"
#include "kangaroo.h"
#include "kat.h"
#include "vkat.h"
#include "lowkat.h"
#include "bkat.h"
#include "dkat.h"

#if !defined(PUZZLEBOX_CPU) && !defined(PUZZLEBOX_VULKAN)
#include <cuda_runtime.h>
#endif
#if defined(PUZZLEBOX_CPU) && defined(_WIN32)
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>   // the processor's name comes from the registry
#pragma comment(lib, "advapi32.lib")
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
// up to 64 hex digits -> 256-bit little-endian limbs
static void hex256(const std::string& s, u64 out[4]) {
  out[0] = out[1] = out[2] = out[3] = 0;
  for (char ch : s) {
    const u64 d = (u64)hexv(ch);
    out[3] = (out[3] << 4) | (out[2] >> 60); out[2] = (out[2] << 4) | (out[1] >> 60); out[1] = (out[1] << 4) | (out[0] >> 60); out[0] = (out[0] << 4) | d;
  }
}
static std::string hex256s(const u64 v[4]) {
  char b[80]; snprintf(b, sizeof b, "%016llx%016llx%016llx%016llx", (unsigned long long)v[3], (unsigned long long)v[2], (unsigned long long)v[1], (unsigned long long)v[0]);
  std::string o = b; size_t i = o.find_first_not_of('0'); return i == std::string::npos ? "0" : o.substr(i);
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

#ifdef PUZZLEBOX_VULKAN
#include "vk_backend.h"
#endif

// ------------------------------------------------------------------------------------ backend
struct Backend {
  std::string name, err;
  u32 default_threads = 0, st_small = 0, st_big = 0;
  u32 cap = 0;
#if defined(PUZZLEBOX_VULKAN)  // ---------------- Vulkan back end (src/vk_backend.h): the puzzle scan and kangaroo; vanity needs CUDA
  VkEngine vk;
  bool vkok(bool ok) { if (!ok) err = vk.err; return ok; }
  bool init(int device, int) {
    if (!vkok(vk.init(device))) return false;
    name = vk.name;
    default_threads = vk.integrated ? 16384 : 65536;   // tuned by --bench; one dispatch stays far below the driver's time limit
    st_small = 3000; st_big = 4096;
    return true;
  }
  bool alloc(u32 n) { if (!vkok(vk.alloc(n))) return false; cap = vk.cap; return true; }
  bool set_consts(const SearchConsts& c) { return vkok(vk.set_consts(c)); }
  bool set_dfa(const DfaConsts&, const unsigned char*) { err = "the vanity address search needs the CUDA engine"; return false; }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) { return vkok(vk.init_chunk(base, n, tid_base)); }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode = 0) { return vkok(vk.launch(batch0, nb, n, tid_base, ms, mode)); }
  bool read_hits(std::vector<HitRec>& out, CcRec* cc = nullptr) { return vkok(vk.read_hits(out, cc)); }
  bool read_state(u32 tid, fe* x, fe* y) { return vkok(vk.read_state(tid, x, y)); }
  bool kalloc(u32 n) { return vkok(vk.kalloc(n)); }
  bool kset_tab(const KangTab& c) { return vkok(vk.kset_tab(c)); }
  bool kupload_d(const std::vector<u64>& d) { return vkok(vk.kupload_d(d)); }
  bool kinit(u32 n) { return vkok(vk.kinit(n)); }
  bool kstep(u32 nthreads, u32 steps, float* ms) { return vkok(vk.kstep(nthreads, steps, ms)); }
  bool kread_dps(std::vector<DpRec>& out, u32* total) { return vkok(vk.kread_dps(out, total)); }
  bool kread(u32 g, fe* x, fe* y, u64 d[4], u32* st = nullptr, u64* slot = nullptr) { return vkok(vk.kread(g, x, y, d, st, slot)); }
  bool kwrite(u32 g, const fe& x, const fe& y, const u64 d[4]) { return vkok(vk.kwrite(g, x, y, d)); }
  std::string extra() { return vk.extra(); }
#elif !defined(PUZZLEBOX_CPU)
  int dev = 0, sm = 0;
  fe *dx = nullptr, *dy = nullptr;
  HitRec* dhits = nullptr; u32* dcnt = nullptr;
  cudaEvent_t e0{}, e1{};
  // Engine lives in main(), so this runs before the CUDA runtime shuts down: every buffer is freed and
  // compute-sanitizer --leak-check full stays at zero (make sanitize relies on that). Not copyable: one owner per buffer.
  Backend() = default;
  Backend(const Backend&) = delete; Backend& operator=(const Backend&) = delete;
  ~Backend() {
    free_search(); free_kang(); cudaFree(ktab); ktab = nullptr;
    if (e0) cudaEventDestroy(e0);
    if (e1) cudaEventDestroy(e1);
  }
  // Release a buffer set and forget it (null pointers, zero capacity), so a later grow that fails partway leaves
  // nothing dangling: the next alloc() starts from scratch instead of reusing or double-freeing freed memory.
  void free_search() { cudaFree(dx); cudaFree(dy); cudaFree(dhits); cudaFree(dcnt); dx = dy = nullptr; dhits = nullptr; dcnt = nullptr; cap = 0; }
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
    free_search();
    cudaError_t e;
    if ((e = cudaMalloc(&dx, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc state", e);
    if ((e = cudaMalloc(&dy, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc state", e);
    if ((e = cudaMalloc(&dhits, (MAX_HITS + 1) * sizeof(HitRec))) != cudaSuccess) return fail("cudaMalloc hits", e);   // + the CcRec
    if ((e = cudaMalloc(&dcnt, sizeof(u32))) != cudaSuccess) return fail("cudaMalloc cnt", e);
    cap = n; return true;
  }
  bool set_consts(const SearchConsts& c) {
    cudaError_t e = cudaMemcpyToSymbol(c_consts, &c, sizeof(c)); return e == cudaSuccess ? true : fail("set consts", e);
  }
  bool set_dfa(const DfaConsts& c, const unsigned char* tab) {
    cudaError_t e = cudaMemcpyToSymbol(c_dfa, &c, sizeof(c)); if (e != cudaSuccess) return fail("set pattern", e);
    e = cudaMemcpyToSymbol(g_dfa_tab, tab, DFA_TAB); return e == cudaSuccess ? true : fail("set pattern", e);
  }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) {
    k_init<<<(n + KP_BLOCK - 1) / KP_BLOCK, KP_BLOCK>>>(n, tid_base, base, dx, dy);
    cudaError_t e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_init launch", e);
    e = cudaDeviceSynchronize(); return e == cudaSuccess ? true : fail("k_init", e);
  }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode = 0) {
    cudaError_t e = cudaMemset(dcnt, 0, sizeof(u32)); if (e != cudaSuccess) return fail("memset", e);
    e = cudaMemset(dhits + MAX_HITS, 0, sizeof(CcRec)); if (e != cudaSuccess) return fail("memset", e);   // the closest call restarts every launch
    cudaEventRecord(e0);
    const unsigned grid = (n + KP_BLOCK - 1) / KP_BLOCK;
    if (mode == 0)      k_search<0><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 1) k_search<1><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 2) k_search<2><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 3) k_search<3><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else if (mode == 4) k_search<4><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    else                k_search<5><<<grid, KP_BLOCK>>>(n, tid_base, batch0, nb, dx, dy, dhits, dcnt);
    cudaEventRecord(e1);
    e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_search launch", e);
    e = cudaEventSynchronize(e1); if (e != cudaSuccess) return fail("k_search", e);
    cudaEventElapsedTime(ms, e0, e1); return true;
  }
  bool read_hits(std::vector<HitRec>& out, CcRec* cc = nullptr) {
    out.clear(); u32 c = 0;
    if (cc) {
      cudaError_t e = cudaMemcpy(cc, dhits + MAX_HITS, sizeof(CcRec), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read closest call", e);
    }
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
  // ---- kangaroo
  fe *kx = nullptr, *ky = nullptr; u64* kd = nullptr; u32* kst = nullptr; u64* kslot = nullptr; DpRec* kdps = nullptr; u32* kcnt = nullptr;
  KangTab* ktab = nullptr; u32 kcap = 0;
  void free_kang() {   // the per-kangaroo buffers (the jump table ktab is allocated once and kept)
    cudaFree(kx); cudaFree(ky); cudaFree(kd); cudaFree(kst); cudaFree(kslot); cudaFree(kdps); cudaFree(kcnt);
    kx = ky = nullptr; kd = nullptr; kst = nullptr; kslot = nullptr; kdps = nullptr; kcnt = nullptr; kcap = 0;
  }
  bool kalloc(u32 n) {
    if (n <= kcap) return true;
    free_kang();
    cudaError_t e;
    if (!ktab && (e = cudaMalloc(&ktab, sizeof(KangTab))) != cudaSuccess) return fail("cudaMalloc jump tables", e);
    if ((e = cudaMalloc(&kst, (size_t)n * sizeof(u32))) != cudaSuccess) return fail("cudaMalloc kangaroo state", e);
    if ((e = cudaMalloc(&kslot, (size_t)n * sizeof(u64))) != cudaSuccess) return fail("cudaMalloc kangaroo state", e);
    if ((e = cudaMalloc(&kx, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc kangaroo x", e);
    if ((e = cudaMalloc(&ky, (size_t)n * sizeof(fe))) != cudaSuccess) return fail("cudaMalloc kangaroo y", e);
    if ((e = cudaMalloc(&kd, (size_t)n * 4 * sizeof(u64))) != cudaSuccess) return fail("cudaMalloc kangaroo d", e);
    if ((e = cudaMalloc(&kdps, KANG_MAX_DP * sizeof(DpRec))) != cudaSuccess) return fail("cudaMalloc dps", e);
    if ((e = cudaMalloc(&kcnt, sizeof(u32))) != cudaSuccess) return fail("cudaMalloc dp count", e);
    kcap = n; return true;
  }
  bool kset_tab(const KangTab& c) { cudaError_t e = cudaMemcpy(ktab, &c, sizeof(c), cudaMemcpyHostToDevice); return e == cudaSuccess ? true : fail("jump tables", e); }
  // distances for every kangaroo, and a fresh walk state
  bool kupload_d(const std::vector<u64>& d) {
    const size_t n = d.size() / 4;
    cudaError_t e = cudaMemcpy(kd, d.data(), d.size() * sizeof(u64), cudaMemcpyHostToDevice); if (e != cudaSuccess) return fail("upload distances", e);
    std::vector<u32> st(n, KS_INIT); std::vector<u64> sl(n, KSLOT_INIT);
    e = cudaMemcpy(kst, st.data(), n * sizeof(u32), cudaMemcpyHostToDevice); if (e != cudaSuccess) return fail("upload state", e);
    e = cudaMemcpy(kslot, sl.data(), n * sizeof(u64), cudaMemcpyHostToDevice); return e == cudaSuccess ? true : fail("upload state", e);
  }
  bool kinit(u32 n) {
    k_kinit<<<(n + KP_BLOCK - 1) / KP_BLOCK, KP_BLOCK>>>(n, kx, ky, kd, ktab);
    cudaError_t e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_kinit launch", e);
    e = cudaDeviceSynchronize(); return e == cudaSuccess ? true : fail("k_kinit", e);
  }
  bool kstep(u32 nthreads, u32 steps, float* ms) {
    cudaError_t e = cudaMemset(kcnt, 0, sizeof(u32)); if (e != cudaSuccess) return fail("memset", e);
    cudaEventRecord(e0);
    k_kstep<<<(nthreads + KSTEP_BLOCK - 1) / KSTEP_BLOCK, KSTEP_BLOCK>>>(nthreads, steps, kx, ky, kd, kst, kslot, kdps, kcnt, ktab);
    cudaEventRecord(e1);
    e = cudaGetLastError(); if (e != cudaSuccess) return fail("k_kstep launch", e);
    e = cudaEventSynchronize(e1); if (e != cudaSuccess) return fail("k_kstep", e);
    cudaEventElapsedTime(ms, e0, e1); return true;
  }
  bool kread_dps(std::vector<DpRec>& out, u32* total) {
    out.clear(); u32 c = 0;
    cudaError_t e = cudaMemcpy(&c, kcnt, sizeof(c), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read dp count", e);
    *total = c; if (c > KANG_MAX_DP) c = KANG_MAX_DP; if (!c) return true;
    out.resize(c); e = cudaMemcpy(out.data(), kdps, c * sizeof(DpRec), cudaMemcpyDeviceToHost); return e == cudaSuccess ? true : fail("read dps", e);
  }
  bool kread(u32 g, fe* x, fe* y, u64 d[4], u32* st = nullptr, u64* slot = nullptr) {
    cudaError_t e = cudaMemcpy(x, kx + g, sizeof(fe), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read kangaroo", e);
    e = cudaMemcpy(y, ky + g, sizeof(fe), cudaMemcpyDeviceToHost); if (e != cudaSuccess) return fail("read kangaroo", e);
    if (st && (e = cudaMemcpy(st, kst + g, sizeof(u32), cudaMemcpyDeviceToHost)) != cudaSuccess) return fail("read kangaroo", e);
    if (slot && (e = cudaMemcpy(slot, kslot + g, sizeof(u64), cudaMemcpyDeviceToHost)) != cudaSuccess) return fail("read kangaroo", e);
    e = cudaMemcpy(d, kd + 4 * (size_t)g, 4 * sizeof(u64), cudaMemcpyDeviceToHost); return e == cudaSuccess ? true : fail("read kangaroo", e);
  }
  // a (re)seeded kangaroo: its point, distance and a fresh walk state
  bool kwrite(u32 g, const fe& x, const fe& y, const u64 d[4]) {
    const u32 st = KS_INIT; const u64 sl = KSLOT_INIT;
    cudaError_t e = cudaMemcpy(kx + g, &x, sizeof(fe), cudaMemcpyHostToDevice); if (e != cudaSuccess) return fail("write kangaroo", e);
    e = cudaMemcpy(ky + g, &y, sizeof(fe), cudaMemcpyHostToDevice); if (e != cudaSuccess) return fail("write kangaroo", e);
    if ((e = cudaMemcpy(kst + g, &st, sizeof(u32), cudaMemcpyHostToDevice)) != cudaSuccess) return fail("write kangaroo", e);
    if ((e = cudaMemcpy(kslot + g, &sl, sizeof(u64), cudaMemcpyHostToDevice)) != cudaSuccess) return fail("write kangaroo", e);
    e = cudaMemcpy(kd + 4 * (size_t)g, d, 4 * sizeof(u64), cudaMemcpyHostToDevice); return e == cudaSuccess ? true : fail("write kangaroo", e);
  }
  std::string extra() {
    int drv = 0, rt = 0; cudaDriverGetVersion(&drv); cudaRuntimeGetVersion(&rt);
    return "drv" + std::to_string(drv) + "-rt" + std::to_string(rt);
  }
#else  // ---------------- CPU backend: same kernels, spread over cpu_threads OS threads (--cpu-threads)
  // The loops over "GPU threads" are cut into contiguous slices, one per OS thread. Each slice keeps its own hits, closest call
  // and distinguished points, merged in slice order afterwards: exactly what the one-after-another run would have produced,
  // whatever the thread count. default_threads stays the work-split size (the logical threads), not the OS thread count.
  // It is raised to a multiple of cpu_threads, so the slices are equal.
  u32 cpu_threads = 1;
  std::vector<fe> sx, sy; std::vector<HitRec> hits; u32 cnt = 0;
  std::vector<std::vector<HitRec>> slice_hits; std::vector<u32> slice_cnt;
  std::vector<std::vector<DpRec>> slice_dps; std::vector<u32> slice_dpcnt;
  // The OS threads are made once and reused by every launch (a launch is a few milliseconds: creating and joining
  // threads each time cost more than it should). Slice 0 runs on the calling thread, slice i on pool thread i; a launch
  // wakes the threads it needs, the others stay asleep. The destructor stops and joins them all.
  struct Pool {
    std::mutex mu; std::condition_variable wake, done;
    std::vector<std::thread> th;           // th[i - 1] runs slice i
    void (*call)(void*, u32) = nullptr; void* ctx = nullptr;
    u32 gen = 0, slices = 0, pending = 0; bool quit = false;
    void loop(u32 i) {
      u32 seen = 0;
      for (;;) {
        void (*c)(void*, u32); void* x;
        { std::unique_lock<std::mutex> lk(mu); wake.wait(lk, [&] { return quit || gen != seen; });
          if (quit) return;
          seen = gen; if (i >= slices) continue;
          c = call; x = ctx; }
        c(x, i);
        { std::lock_guard<std::mutex> lk(mu); if (--pending == 0) done.notify_one(); }
      }
    }
    void run(u32 S, void (*c)(void*, u32), void* x) {
      { std::lock_guard<std::mutex> lk(mu);
        while (th.size() + 1 < S) { const u32 i = (u32)th.size() + 1; th.emplace_back([this, i] { loop(i); }); }
        call = c; ctx = x; slices = S; pending = S - 1; gen++; }
      wake.notify_all();
      c(x, 0);
      std::unique_lock<std::mutex> lk(mu); done.wait(lk, [&] { return pending == 0; });
    }
    ~Pool() {
      { std::lock_guard<std::mutex> lk(mu); quit = true; }
      wake.notify_all();
      for (auto& t : th) t.join();
    }
  } pool;
  // The hot loops over a slice, in two builds of the same source: portable, and BMI2 (the compiler's MULX: a per-function
  // target attribute with flatten, so every function the loop calls is built for it too). kp_use_mulx picks one per slice.
#define KP_RANGES(SFX, ATTR) \
  template <int MODE> ATTR static void range_search##SFX(u32 lo, u32 hi, u32 tid_base, u64 batch0, u32 nb, fe* sx, fe* sy, HitRec* h, u32* c) { \
    for (u32 t = lo; t < hi; t++) search_thread<MODE>(t, tid_base, batch0, nb, sx, sy, h, c); } \
  ATTR static void range_init##SFX(u32 lo, u32 hi, u32 tid_base, const aff& base, fe* sx, fe* sy) { for (u32 t = lo; t < hi; t++) init_thread(t, tid_base, base, sx, sy); } \
  ATTR static void range_kinit##SFX(u32 lo, u32 hi, fe* kx, fe* ky, const u64* kd, const KangTab* T) { for (u32 g = lo; g < hi; g++) kang_init_one(g, kx, ky, kd, T); } \
  ATTR static void range_kstep##SFX(u32 lo, u32 hi, u32 nthreads, u32 steps, fe* kx, fe* ky, u64* kd, u32* kst, u64* kslot, DpRec* dps, u32* dpcnt, const KangTab* T) { \
    for (u32 t = lo; t < hi; t++) kang_thread(t, nthreads, steps, kx, ky, kd, kst, kslot, dps, dpcnt, T, T->jx[0], T->jy[0], T->jd[0]); }
  KP_RANGES(_portable, )
#ifdef KP_BMI2_BUILD
  KP_RANGES(_bmi2, KP_TARGET("bmi2") KP_FLATTEN)
#define KP_USE_BMI2 kp_use_mulx
#else
#define KP_USE_BMI2 false
#define range_search_bmi2 range_search_portable
#define range_init_bmi2 range_init_portable
#define range_kinit_bmi2 range_kinit_portable
#define range_kstep_bmi2 range_kstep_portable
#endif
#undef KP_RANGES
  template <int MODE> static void range_search(u32 lo, u32 hi, u32 tid_base, u64 batch0, u32 nb, fe* sx, fe* sy, HitRec* h, u32* c) {
    if (KP_USE_BMI2) range_search_bmi2<MODE>(lo, hi, tid_base, batch0, nb, sx, sy, h, c); else range_search_portable<MODE>(lo, hi, tid_base, batch0, nb, sx, sy, h, c); }
  static void range_init(u32 lo, u32 hi, u32 tid_base, const aff& base, fe* sx, fe* sy) {
    if (KP_USE_BMI2) range_init_bmi2(lo, hi, tid_base, base, sx, sy); else range_init_portable(lo, hi, tid_base, base, sx, sy); }
  static void range_kinit(u32 lo, u32 hi, fe* kx, fe* ky, const u64* kd, const KangTab* T) {
    if (KP_USE_BMI2) range_kinit_bmi2(lo, hi, kx, ky, kd, T); else range_kinit_portable(lo, hi, kx, ky, kd, T); }
  static void range_kstep(u32 lo, u32 hi, u32 nthreads, u32 steps, fe* kx, fe* ky, u64* kd, u32* kst, u64* kslot, DpRec* dps, u32* dpcnt, const KangTab* T) {
    if (KP_USE_BMI2) range_kstep_bmi2(lo, hi, nthreads, steps, kx, ky, kd, kst, kslot, dps, dpcnt, T); else range_kstep_portable(lo, hi, nthreads, steps, kx, ky, kd, kst, kslot, dps, dpcnt, T); }
  // fn(slice, lo, hi) over n units cut into min(cpu_threads, n) contiguous slices that differ by at most one unit;
  // returns the number of slices
  template <class F> u32 slices_for(u32 n, F fn) {
    const u32 S = std::max<u32>(1, std::min(cpu_threads, n));
    struct Job { F* fn; u32 n, S; } job{&fn, n, S};
    pool.run(S, [](void* p, u32 i) { Job& j = *(Job*)p; (*j.fn)(i, (u32)((u64)j.n * i / j.S), (u32)((u64)j.n * (i + 1) / j.S)); }, &job);
    return S;
  }
  // the logical threads (the work-split size): 64, raised to a multiple of the OS threads so every slice gets the same count
  bool init(int, int) { name = "CPU"; default_threads = (64 + cpu_threads - 1) / cpu_threads * cpu_threads; st_small = 40; st_big = 512; return true; }
  bool alloc(u32 n) { if (n > cap) { sx.assign(n, fe_zero()); sy.assign(n, fe_zero()); cap = n; } hits.assign(MAX_HITS + 1, HitRec{0, 0, 0}); return true; }
  bool set_consts(const SearchConsts& c) { c_consts = c; return true; }
  bool set_dfa(const DfaConsts& c, const unsigned char* tab) { c_dfa = c; memcpy(g_dfa_tab, tab, DFA_TAB); return true; }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) {
    slices_for(n, [&](u32, u32 lo, u32 hi) { range_init(lo, hi, tid_base, base, sx.data(), sy.data()); });
    return true;
  }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode = 0) {
    cnt = 0; memset(hits.data() + MAX_HITS, 0, sizeof(CcRec)); double t0 = now_s();
    if (slice_hits.size() < cpu_threads) { slice_hits.resize(cpu_threads); slice_cnt.resize(cpu_threads); }
    const u32 S = slices_for(n, [&](u32 i, u32 lo, u32 hi) {
      std::vector<HitRec>& h = slice_hits[i]; h.assign(MAX_HITS + 1, HitRec{0, 0, 0}); u32 c = 0;
      switch (mode) {
        case 0: range_search<0>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c); break;
        case 1: range_search<1>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c); break;
        case 2: range_search<2>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c); break;
        case 3: range_search<3>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c); break;
        case 4: range_search<4>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c); break;
        default: range_search<5>(lo, hi, tid_base, batch0, nb, sx.data(), sy.data(), h.data(), &c);
      }
      slice_cnt[i] = c;
    });
    CcRec* cc = reinterpret_cast<CcRec*>(hits.data() + MAX_HITS);
    for (u32 i = 0; i < S; i++) {   // slice order = thread order: the first key to reach a record count keeps it
      for (u32 j = 0; j < std::min<u32>(slice_cnt[i], MAX_HITS) && cnt + j < MAX_HITS; j++) hits[cnt + j] = slice_hits[i][j];
      cnt += slice_cnt[i];
      const CcRec* sc = reinterpret_cast<const CcRec*>(slice_hits[i].data() + MAX_HITS);
      if (sc->bits > cc->bits) *cc = *sc;
    }
    *ms = (float)((now_s() - t0) * 1000.0); return true;
  }
  bool read_hits(std::vector<HitRec>& out, CcRec* cc = nullptr) {
    if (cc) memcpy(cc, hits.data() + MAX_HITS, sizeof(CcRec));
    out.assign(hits.begin(), hits.begin() + std::min<u32>(cnt, MAX_HITS)); return true;
  }
  bool read_state(u32 tid, fe* x, fe* y) { *x = sx[tid]; *y = sy[tid]; return true; }
  // ---- kangaroo
  std::vector<fe> kxv, kyv; std::vector<u64> kdv, kslotv; std::vector<u32> kstv; std::vector<DpRec> kdpv; u32 kcntv = 0;
  std::unique_ptr<KangTab> ktab{new KangTab()};
  bool kalloc(u32 n) {
    if (kxv.size() < n) { kxv.assign(n, fe_zero()); kyv.assign(n, fe_zero()); kdv.assign((size_t)n * 4, 0); kstv.assign(n, KS_INIT); kslotv.assign(n, KSLOT_INIT); }
    kdpv.assign(KANG_MAX_DP, DpRec{}); return true;
  }
  bool kset_tab(const KangTab& c) { *ktab = c; return true; }
  bool kupload_d(const std::vector<u64>& d) {
    std::copy(d.begin(), d.end(), kdv.begin());
    std::fill(kstv.begin(), kstv.end(), KS_INIT); std::fill(kslotv.begin(), kslotv.end(), KSLOT_INIT); return true;
  }
  bool kinit(u32 n) {
    slices_for(n, [&](u32, u32 lo, u32 hi) { range_kinit(lo, hi, kxv.data(), kyv.data(), kdv.data(), ktab.get()); });
    return true;
  }
  bool kstep(u32 nthreads, u32 steps, float* ms) {
    kcntv = 0; double t0 = now_s();
    const KangTab* T = ktab.get();
    if (slice_dps.size() < cpu_threads) { slice_dps.resize(cpu_threads); slice_dpcnt.resize(cpu_threads); }
    const u32 S = slices_for(nthreads, [&](u32 i, u32 lo, u32 hi) {
      std::vector<DpRec>& d = slice_dps[i]; if (d.size() < KANG_MAX_DP) d.resize(KANG_MAX_DP); u32 c = 0;
      range_kstep(lo, hi, nthreads, steps, kxv.data(), kyv.data(), kdv.data(), kstv.data(), kslotv.data(), d.data(), &c, T);
      slice_dpcnt[i] = c;
    });
    for (u32 i = 0; i < S; i++) {   // slice order = thread order, so the first KANG_MAX_DP are the same ones whatever the thread count
      for (u32 j = 0; j < std::min<u32>(slice_dpcnt[i], KANG_MAX_DP) && kcntv + j < KANG_MAX_DP; j++) kdpv[kcntv + j] = slice_dps[i][j];
      kcntv += slice_dpcnt[i];
    }
    *ms = (float)((now_s() - t0) * 1000.0); return true;
  }
  bool kread_dps(std::vector<DpRec>& out, u32* total) { *total = kcntv; out.assign(kdpv.begin(), kdpv.begin() + std::min<u32>(kcntv, KANG_MAX_DP)); return true; }
  bool kread(u32 g, fe* x, fe* y, u64 d[4], u32* st = nullptr, u64* slot = nullptr) {
    *x = kxv[g]; *y = kyv[g]; for (int l = 0; l < 4; l++) d[l] = kdv[4 * (size_t)g + l];
    if (st) *st = kstv[g]; if (slot) *slot = kslotv[g]; return true;
  }
  bool kwrite(u32 g, const fe& x, const fe& y, const u64 d[4]) {
    kxv[g] = x; kyv[g] = y; for (int l = 0; l < 4; l++) kdv[4 * (size_t)g + l] = d[l]; kstv[g] = KS_INIT; kslotv[g] = KSLOT_INIT; return true;
  }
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
  Engine() { consts.cc_min = CC_OFF; }   // the closest call is off until a puzzle session turns it on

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
    u128 t = (u128)B[0] + lo; out[0] = (u64)t;
    t = (u128)B[1] + hi + (u64)(t >> 64); out[1] = (u64)t;
    t = (u128)B[2] + (u64)(t >> 64); out[2] = (u64)t;
    t = (u128)B[3] + (u64)(t >> 64); out[3] = (u64)t;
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

  // The closest call the GPU reported for a launch, checked on the CPU: the key of its tid/off is rehashed and its matching
  // bits counted. True only for a record inside this chunk whose recomputed count is the one the GPU claimed, at least
  // `cc_min` and above the session's `best`; a torn tid/off (two threads that raced) fails here and is dropped.
  bool cc_verify(u128 chunk_start, const CcRec& r, u32 cc_min, u32 best, const u32 target[5], u128* key, u32* bits) const {
    if (r.bits < cc_min || r.bits <= best || r.bits > 160 || r.tid >= threads || r.off >= (u64)S) return false;
    const u128 k = chunk_start + (u128)r.tid * S + r.off;
    u64 kk[4]; limbs128(k, kk); aff a; if (!scalar_mul_g(kk, &a)) return false;
    u32 h[5]; hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, h);
    const u32 n = cc_bits(h, target);
    if (n != r.bits) return false;
    *key = k; *bits = n; return true;
  }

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
  // pattern machine (vanitydfa: vmode 4 for 1..., 5 for bc1q): from state q a character goes to dnext[q * dnsym + s], with
  // s = dcls[the character's alphabet index], or with drep 1 if it equals the character before it, else 0
  int dcut = 0, drep = 0; u32 dnstate = 0, dnsym = 0, dstart = 0; std::vector<unsigned char> dcls, dnext, daccept;
  // kangaroo
  fe kqx = {{0, 0, 0, 0}}, kqy = {{0, 0, 0, 0}}; u64 kstart[4] = {0, 0, 0, 0}, kwidth[4] = {0, 0, 0, 0}; int kdp = 0; std::vector<u64> kjump;   // 3 tables x KANG_K jumps x 2 limbs
  fe kcx = {{0, 0, 0, 0}}, kcy = {{0, 0, 0, 0}};   // Q' = Q - centre*G, centre = start + floor(width/2)
};
// Q' for a kangaroo command (app/src/kangaroo.js centredPoint). False when Q' is the point at infinity.
static bool kang_centred(Cmd& c) {
  u64 h[4] = {(c.kwidth[0] >> 1) | (c.kwidth[1] << 63), (c.kwidth[1] >> 1) | (c.kwidth[2] << 63), (c.kwidth[2] >> 1) | (c.kwidth[3] << 63), c.kwidth[3] >> 1};
  u128 t = 0; for (int i = 0; i < 4; i++) { t = (u128)c.kstart[i] + h[i] + (u64)(t >> 64); h[i] = (u64)t; }   // centre (below 2^255)
  aff C;
  if (!scalar_mul_g(h, &C)) { c.kcx = c.kqx; c.kcy = c.kqy; return true; }   // centre 0 (start 0, width 1): never, kept exact
  aff out;
  if (!jac_to_aff(jac_add_aff(jac_from_aff(c.kqx, c.kqy), C.x, fe_neg(C.y)), &out)) return false;
  c.kcx = out.x; c.kcy = out.y; return true;
}
static bool upload_vanity(Engine& en, const Cmd& cmd) {
  memcpy(en.consts.plo, cmd.plo, sizeof(cmd.plo)); memcpy(en.consts.phi, cmd.phi, sizeof(cmd.phi));
  en.consts.nwin = cmd.nwin; en.consts.nres = cmd.nres;
  en.consts.has_suffix = cmd.suf_mod ? 1 : 0; en.consts.suf_mod = cmd.suf_mod ? cmd.suf_mod : 1;
  memcpy(en.consts.suf_res, cmd.suf_res, sizeof(cmd.suf_res));
  en.consts.nlin = cmd.nlin; en.consts.lwant = cmd.lwant; memcpy(en.consts.lrow, cmd.lrow, sizeof(cmd.lrow));
  if (cmd.nlin) en.consts.has_suffix = 1;
  return en.be.set_consts(en.consts);
}

static const char* const B58_CS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
static const char* const BECH_CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
// A vanitydfa machine for the GPU (src/dfa.h): one next-state entry per character (per symbol with rep), and each state's
// flags, "live" and "sure" counted for `cut` more characters.
static bool upload_dfa(Engine& en, const Cmd& c) {
  DfaConsts dc{}; dc.cut = (u32)c.dcut; dc.rep = (u32)c.drep; dc.start = c.dstart; dc.nsym = c.drep ? 2u : (c.atype == 1 ? 32u : 58u);
  std::vector<unsigned char> tab(DFA_TAB, 0);
  for (u32 q = 0; q < c.dnstate; q++)
    for (u32 k = 0; k < dc.nsym; k++) tab[DFA_MAX_STATES + q * dc.nsym + k] = c.dnext[q * c.dnsym + (c.drep ? k : c.dcls[k])];
  std::vector<unsigned char> live(c.daccept), sure(c.daccept);
  for (int s = 0; s < c.dcut; s++) {
    std::vector<unsigned char> l(c.dnstate, 0), u(c.dnstate, 1);
    for (u32 q = 0; q < c.dnstate; q++)
      for (u32 k = 0; k < dc.nsym; k++) { const u32 t = tab[DFA_MAX_STATES + q * dc.nsym + k]; l[q] |= live[t]; u[q] &= sure[t]; }
    live.swap(l); sure.swap(u);
  }
  for (u32 q = 0; q < c.dnstate; q++) tab[q] = (unsigned char)((c.daccept[q] ? DFA_ACCEPT : 0) | (live[q] ? DFA_LIVE : 0) | (sure[q] ? DFA_SURE : 0));
  return en.be.set_dfa(dc, tab.data());
}
static bool upload_pattern(Engine& en, const Cmd& c) { return c.vmode >= 4 ? upload_dfa(en, c) : upload_vanity(en, c); }
// The host's own check of a pattern machine's key: the machine walked over the address string, not over the digits the
// GPU computes.
static bool dfa_match_address(const Cmd& c, const std::string& addr) {
  const char* A = c.atype == 1 ? BECH_CS : B58_CS; const std::string fixed = c.atype == 1 ? "bc1q" : "1";
  if (addr.compare(0, fixed.size(), fixed) != 0) return false;
  u32 q = c.dstart; int prev = -1;
  for (size_t i = fixed.size(); i < addr.size(); i++) {
    const char* p = addr[i] ? strchr(A, addr[i]) : nullptr;
    if (!p) return false;
    const int v = (int)(p - A);
    q = c.dnext[q * c.dnsym + (c.drep ? (v == prev ? 1u : 0u) : c.dcls[v])]; prev = v;
  }
  return c.daccept[q] != 0;
}
static std::string p2pkh_address(const u32 h[5]);
static std::string p2wpkh_address(const u32 h[5]);
static std::string address_of(int atype, const u32 h[5]) { return atype == 1 ? p2wpkh_address(h) : p2pkh_address(h); }
// The host's check of a GPU hit (h: hash160 of the recomputed key).
static bool pattern_match(const Engine& en, const Cmd& c, const u32 h[5]) {
  return c.vmode >= 4 ? dfa_match_address(c, address_of(c.atype, h)) : vanity_match(en.consts, c.vmode, h);
}
// Self-test machines, built from an address string. EXACT: only that address (flip >= 0: with the character at that
// index after the fixed start changed); PREFIX: its first k characters after the fixed start, then anything; SUFFIX: its
// last k; REPS (rep mode): its length, with repeated characters at the same places.
enum { DT_EXACT, DT_PREFIX, DT_SUFFIX, DT_REPS };
static Cmd dfa_test_machine(const std::string& addr, int atype, int kind, int k, int cut) {
  Cmd c; c.atype = atype; c.vmode = atype ? 5 : 4; c.dcut = cut; c.drep = kind == DT_REPS;
  const char* A = atype ? BECH_CS : B58_CS; const u32 na = atype ? 32 : 58;
  std::vector<u32> v;
  for (size_t i = atype ? 4 : 1; i < addr.size(); i++) v.push_back((u32)(strchr(A, addr[i]) - A));
  if (kind == DT_EXACT && k >= 0) v[k] = (v[k] + 1) % na;
  c.dnsym = c.drep ? 2 : na;
  if (!c.drep) for (u32 x = 0; x < na; x++) c.dcls.push_back((unsigned char)x);
  auto set = [&](u32 q, u32 s, u32 t) { c.dnext[q * c.dnsym + s] = (unsigned char)t; };
  if (kind == DT_SUFFIX) {   // state j: the input ends with the first j of the last k characters, j as large as possible
    const std::vector<u32> p(v.end() - k, v.end());
    c.dnstate = (u32)k + 1; c.dnext.assign(c.dnstate * c.dnsym, 0); c.daccept.assign(c.dnstate, 0); c.daccept[k] = 1;
    for (u32 j = 0; j <= (u32)k; j++)
      for (u32 s = 0; s < na; s++) {
        std::vector<u32> t(p.begin(), p.begin() + j); t.push_back(s);
        u32 m = std::min<u32>((u32)t.size(), (u32)k);
        while (m > 0 && !std::equal(p.begin(), p.begin() + m, t.end() - m)) m--;
        set(j, s, m);
      }
  } else {                   // a path: state i after i characters on it; then the dead state
    const u32 len = kind == DT_PREFIX ? (u32)k : (u32)v.size(), dead = len + 1;
    c.dnstate = len + 2; c.dnext.assign(c.dnstate * c.dnsym, (unsigned char)dead); c.daccept.assign(c.dnstate, 0); c.daccept[len] = 1;
    for (u32 i = 0; i < len; i++) set(i, c.drep ? (u32)(i > 0 && v[i] == v[i - 1]) : v[i], i + 1);
    if (kind == DT_PREFIX) for (u32 s = 0; s < c.dnsym; s++) set(len, s, len);
  }
  return c;
}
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
    {big, top, top + 50, (u64)H + 1, "next to the centre with a large thread id"},   // table entry 0: c+1, the walk's last step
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
  // Negative control with the key IN the window: its hash160 with one word other than word 2 flipped (word 2 alone
  // passes the scan's early reject, so the full 5-word compare must turn the key down). Each such word in turn, after
  // a first pass with the real hash160 (w = -1) that must find the key exactly there, so the flips never pass vacuously.
  {
    const KatKey& kat = KAT_KEYS[1 % KAT_COUNT]; const u32 tid = 3; const u64 off = (u64)(B + H + 2);
    u128 chunk_start = parse_hex128(kat.key_hex) - ((u128)tid * S + off);
    for (int w : {-1, 0, 1, 3, 4}) {
      u32 tgt[5]; pkh_words(kat.pkh_hex, tgt); if (w >= 0) tgt[w] ^= 0x00010000u;
      if (!en.upload_target(tgt) || !en.init_chunk(chunk_start, small)) { *detail = "negative control (one word flipped): " + (en.err.empty() ? en.be.err : en.err); return false; }
      std::vector<HitRec> all;
      for (u32 b = 0; b < nb; b++) { float ms; if (!en.be.launch(b, 1, small, 0, &ms) || !en.be.read_hits(hits)) { *detail = en.be.err; return false; } all.insert(all.end(), hits.begin(), hits.end()); }
      if (w < 0 && !(all.size() == 1 && all[0].tid == tid && all[0].off == off)) { *detail = "negative control (one word flipped): the unflipped key was not found where planted"; return false; }
      if (w >= 0 && !all.empty()) { *detail = "negative control (hash160 word " + std::to_string(w) + " flipped) produced a false hit"; return false; }
    }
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
#ifdef PUZZLEBOX_VULKAN
  // The Vulkan engine has no vanity search yet: its scan known answers above passed. Kangaroo is checked at the start
  // of every session and every minute (kang_check), and by --kangtest.
  *detail = std::to_string(cases.size()) + " known-answer cases + 5 negative controls + " + std::to_string(KAT_LOW_COUNT) + " low keys (Vulkan: scan and kangaroo)";
  return true;
#endif
  // Vanity kernels: prefix window, prefix window + suffix, suffix only. Answers come from the independent Python
  // reference (vkat.h). Extra random hits are legitimate for short patterns, so the planted key must be among the hits
  // and EVERY hit must satisfy the same predicate on the CPU; the negative control must not find the other key.
  {
    en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0;
    auto be5 = [](const char* h40, u32 out[5]) { for (int i = 0; i < 5; i++) out[i] = (u32)strtoul(std::string(h40 + 8 * i, 8).c_str(), nullptr, 16); };
    auto runcmd = [&](const char* planted_hex, const Cmd& c, bool* found, std::string* why) -> bool {
      const int mode = c.vmode;
      if (!upload_pattern(en, c)) { *why = en.be.err; return false; }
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
          if (!pattern_match(en, c, hh)) { *why = "GPU vanity hit fails the CPU predicate"; return false; }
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
    // Pattern machines (vanitydfa, src/dfa.h), built from the addresses of dkat.h: only that address, at every cut (where
    // the GPU stops reading before the checksum); its first 5 characters (reported before the checksum); its last 4
    // (every key takes the checksum); for the addresses with many repeats, repeats at the same places (rep mode).
    // Controls: the exact address with one character changed near the start (dropped before the checksum) and at the
    // end (dropped after it).
    int ndfa = 0;
    for (int i = 0; i < DKAT_COUNT; i++) {
      const DKat& d = DKATS[i]; bool f; std::string why; const std::string a = d.addr;
      { u64 kk[4]; limbs128(parse_hex128(d.key_hex), kk); aff pa; u32 hh[5];
        if (!scalar_mul_g(kk, &pa)) { *detail = "pattern known-answer key invalid"; return false; }
        hash160_pub(2u + (u32)(pa.y.v[0] & 1), pa.x, hh);
        const std::string mine = address_of(d.atype, hh);
        if (mine != a) { *detail = "address encoding wrong for pattern case #" + std::to_string(i) + " (" + mine + ")"; return false; } }
      const int cmax = d.atype ? 6 : 8, last = (int)a.size() - (d.atype ? 4 : 1) - 1;
      if (!dfa_match_address(dfa_test_machine(a, d.atype, DT_EXACT, -1, 0), a) || dfa_match_address(dfa_test_machine(a, d.atype, DT_EXACT, last, 0), a) ||
          dfa_match_address(dfa_test_machine(a, d.atype, DT_EXACT, 0, 0), a)) { *detail = std::string("the host's pattern check is wrong for ") + d.what; return false; }
      auto expect = [&](int kind, int k, int cut, bool want, const char* what) -> bool {
        if (runcmd(d.key_hex, dfa_test_machine(a, d.atype, kind, k, cut), &f, &why) && f == want) { ndfa++; return true; }
        *detail = std::string("pattern ") + (want ? "known-answer failed (" : "negative control found a key it must not (") + what + ", cut " +
                  std::to_string(cut) + ") for " + d.what + " " + why;
        return false;
      };
      for (int cut : d.atype ? std::vector<int>{0, 6} : std::vector<int>{0, 7, 8}) if (!expect(DT_EXACT, -1, cut, true, "the address")) return false;
      if (!expect(DT_EXACT, 1, cmax, false, "second character changed") || !expect(DT_EXACT, last, cmax, false, "last character changed") ||
          !expect(DT_PREFIX, 5, cmax, true, "first 5 characters") || !expect(DT_SUFFIX, 4, cmax, true, "last 4 characters")) return false;
      if (d.reps && (!expect(DT_REPS, -1, cmax, true, "repeats at the same places") || !expect(DT_REPS, -1, 0, true, "repeats at the same places"))) return false;
    }
    *detail = std::to_string(cases.size()) + " known-answer cases + 5 negative controls + " + std::to_string(KAT_LOW_COUNT) + " low keys + " + std::to_string(ncase) + " vanity cases + " + std::to_string(nb32) + " bech32 cases + " + std::to_string(ndfa) + " pattern cases";
    return true;
  }
}

// ------------------------------------------------------------------------------------ control plane
static std::mutex g_mu; static std::condition_variable g_cv;
static std::deque<Cmd> g_cmds; static std::atomic<bool> g_stop{false}, g_quit{false}; static std::atomic<int> g_duty{100};
// pause/resume: only the kangaroo walk honours it (its herd would be lost by a stop); set by the reader at once, kept
// across sessions, so a pause sent right after a start is never undone by the start (the app sends resume itself)
static std::atomic<bool> g_paused{false};
// g_superseded: the running session is being replaced by a newer start/vanity. g_stop_acked: the last session already
// reported its end because of a `stop` command, so the queued `stop` must not produce a second `stopped` event.
static std::atomic<bool> g_superseded{false}, g_stop_acked{false};
static std::vector<u32> g_reseed;   // kangaroo indices to start again (guarded by g_mu)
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
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\",\"cmd\":\"vanityset\"}"); continue; }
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
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\",\"cmd\":\"vanitybech\"}"); continue; }
      c.kind = "vanity"; c.vmode = vm; c.want = want; c.duty = vd; c.nwin = nw; c.nlin = nl; c.atype = 1; c.suf_mod = 0; c.nres = 0;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "vanitydfa") {
      // vanitydfa <atype 0|1> <want> <duty> <cut> <rep 0|1> <nstate> <nsym> <start> <accept: a 0 or 1 per state>
      //           <cls: 2 hex per character of the alphabet, or - with rep> <next: 2 hex per state and symbol>
      std::istringstream is(line); std::string k, acc, cls, nxt; int at = -1, want = 1, vd = 100, cut = -1, rep = -1; unsigned ns = 0, nsym = 0, st = 0;
      bool ok = (bool)(is >> k >> at >> want >> vd >> cut >> rep >> ns >> nsym >> st >> acc >> cls >> nxt);
      const unsigned na = at == 1 ? 32 : 58;
      ok = ok && (at == 0 || at == 1) && want >= 1 && want <= 1000 && vd >= 1 && vd <= 100 && (at == 0 ? cut == 0 || cut == 7 || cut == 8 : cut == 0 || cut == 6);
      ok = ok && (rep == 0 || rep == 1) && ns >= 1 && ns <= DFA_MAX_STATES && (rep ? nsym == 2 : nsym >= 1 && nsym <= na) && st < ns;
      ok = ok && acc.size() == ns && acc.find_first_not_of("01") == std::string::npos;
      ok = ok && (rep ? cls == "-" : cls.size() == 2 * na && is_hex(cls)) && nxt.size() == 2 * (size_t)ns * nsym && is_hex(nxt);
      std::string extra; if (ok && (is >> extra)) ok = false;
      if (ok) {
        auto byte = [](const std::string& s, size_t i) { return (unsigned char)strtoul(s.substr(2 * i, 2).c_str(), nullptr, 16); };
        for (unsigned i = 0; i < ns; i++) c.daccept.push_back(acc[i] == '1' ? 1 : 0);
        for (unsigned i = 0; ok && !rep && i < na; i++) { c.dcls.push_back(byte(cls, i)); ok = c.dcls.back() < nsym; }
        for (size_t i = 0; ok && i < (size_t)ns * nsym; i++) { c.dnext.push_back(byte(nxt, i)); ok = c.dnext.back() < ns; }
      }
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\",\"cmd\":\"vanitydfa\"}"); continue; }
      c.kind = "vanity"; c.vmode = at ? 5 : 4; c.atype = at; c.want = want; c.duty = vd;
      c.dcut = cut; c.drep = rep; c.dnstate = ns; c.dnsym = nsym; c.dstart = st;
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
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad vanity command\",\"cmd\":\"vanity\"}"); continue; }
      c.vmode = vm; c.suf_mod = sm; c.nres = sm ? 1 : 0; c.suf_res[0] = sr; c.want = want; c.duty = vd;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "start") {
      if (n < 4 || !is_hex(a) || !is_hex(b) || strlen(h) != 40 || !is_hex(h) || strlen(a) > 30 || strlen(b) > 30) { emit("{\"ev\":\"error\",\"msg\":\"bad start command\",\"cmd\":\"start\"}"); continue; }
      c.rs = parse_hex128(a); c.re = parse_hex128(b); pkh_words(h, c.pkh); c.duty = (n >= 5 && duty >= 1 && duty <= 100) ? duty : 100;
      g_superseded = true; g_stop = true;   // a new start ends any running session; main() clears the flags when it begins the new one
    } else if (c.kind == "kangaroo") {
      // kangaroo <qx 64 hex> <qy 64 hex> <start hex> <width hex> <dpBits> <duty> <3 x 512 jumps hex: tables 1, 2, 3>
      std::istringstream is(line); std::string k, qx, qy, st, wd; int dp = -1, kdut = 100;
      bool ok = (bool)(is >> k >> qx >> qy >> st >> wd >> dp >> kdut) && qx.size() == 64 && qy.size() == 64 && is_hex(qx) && is_hex(qy) &&
                is_hex(st) && is_hex(wd) && st.size() <= 64 && wd.size() <= 64 && dp >= 0 && dp <= 40 && kdut >= 1 && kdut <= 100;
      if (ok) { hex256(qx, c.kqx.v); hex256(qy, c.kqy.v); hex256(st, c.kstart); hex256(wd, c.kwidth); }
      c.kjump.assign(3 * KANG_K * 2, 0);
      for (int j = 0; ok && j < 3 * KANG_K; j++) {
        std::string jh; ok = (bool)(is >> jh) && is_hex(jh) && jh.size() <= 32;
        if (ok) { u64 t[4]; hex256(jh, t); c.kjump[2 * j] = t[0]; c.kjump[2 * j + 1] = t[1]; ok = (t[0] | t[1]) != 0; }
      }
      std::string extra; if (ok && (is >> extra)) ok = false;
      // Q must be on the curve: y^2 == x^3 + 7, both below p
      if (ok) { fe y2 = fe_sqr(c.kqy), x3 = fe_add(fe_mul(fe_sqr(c.kqx), c.kqx), fe{{7, 0, 0, 0}}); ok = !fe_ge_p(c.kqx) && !fe_ge_p(c.kqy) && fe_eq(y2, x3); }
      if (ok) ok = (c.kwidth[0] | c.kwidth[1] | c.kwidth[2] | c.kwidth[3]) != 0 && c.kwidth[3] < (1ULL << 62) && c.kstart[3] < (1ULL << 62);
      if (ok) ok = kang_centred(c);   // false when Q is the centre itself (the main process checks that case first)
      if (!ok) { emit("{\"ev\":\"error\",\"msg\":\"bad kangaroo command\",\"cmd\":\"kangaroo\"}"); continue; }
      c.kdp = dp; c.duty = kdut;
      g_superseded = true; g_stop = true;
    } else if (c.kind == "kreseed") {
      // kreseed <index>...: two kangaroos of the same kind met; start these again (handled between launches)
      std::istringstream is(line); std::string k; unsigned long idx; is >> k;
      { std::lock_guard<std::mutex> lk(g_mu); while (is >> idx) if (g_reseed.size() < 100000) g_reseed.push_back((u32)idx); }
      continue;
    } else if (c.kind == "stop") { g_stop = true; }
    else if (c.kind == "throttle") { int d = atoi(a); if (d >= 1 && d <= 100) g_duty = d; continue; }
    else if (c.kind == "pause") { g_paused = true; continue; }
    else if (c.kind == "resume") { g_paused = false; continue; }
    else if (c.kind == "quit") { g_quit = true; g_stop = true; }
    else {
      emit("{\"ev\":\"error\",\"msg\":\"unknown command: %s\",\"cmd\":\"%s\"}", jesc(kind).c_str(), jesc(kind).c_str());
      continue;
    }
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
  // the session's closest calls so far, best first, at most CC_KEEP: once there are that many, a key is reported only when it
  // beats the fifth (and reaches CC_FLOOR), so the page can keep a true top five rather than only each new best
  std::vector<u32> cc_top;
  en.consts.cc_min = KP_CLOSEST ? CC_FLOOR : CC_OFF;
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
      std::vector<HitRec> hits; CcRec cc{0, 0, 0};
      if (!en.be.read_hits(hits, &cc)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      done += nb; total += (u128)en.threads * nb * BATCH_KEYS;
      for (const HitRec& h : hits) {
        u128 key = en.hit_key(chunk_start, h);
        if (key >= cmd.rs && key <= cmd.re && Engine::key_matches(key, cmd.pkh)) {
          emit("{\"ev\":\"hit\",\"priv\":\"%s\"}", hex128(key).c_str());
          g_stop = true; emit("{\"ev\":\"stopped\",\"reason\":\"hit\"}"); return true;
        }
        emit("{\"ev\":\"reject\",\"msg\":\"GPU reported a key that failed CPU verification\",\"priv\":\"%s\"}", hex128(key).c_str());
      }
      // the closest call: at most one key per launch (its best), checked here before the page ever sees it. A record that fails the
      // check (a torn tid/off, a key outside the range) is dropped without a word: it is not a rejected hit.
      if (KP_CLOSEST && cc.bits >= en.consts.cc_min) {
        u128 key = 0; u32 n = 0;
        if (en.cc_verify(chunk_start, cc, en.consts.cc_min, en.consts.cc_min - 1, cmd.pkh, &key, &n) && key >= cmd.rs && key <= cmd.re) {
          emit("{\"ev\":\"cc\",\"priv\":\"%s\",\"bits\":%u}", hex128(key).c_str(), n);
          cc_top.insert(std::upper_bound(cc_top.begin(), cc_top.end(), n, std::greater<u32>()), n);
          if (cc_top.size() > CC_KEEP) cc_top.pop_back();
          en.consts.cc_min = cc_top.size() < CC_KEEP ? CC_FLOOR : std::max<u32>(CC_FLOOR, cc_top.back() + 1);
          if (!en.be.set_consts(en.consts)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
        }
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
        emit("{\"ev\":\"progress\",\"total\":\"%s\",\"rate\":%.0f,\"chunk\":\"%s\",\"span\":\"%s\",\"launch\":%llu,\"threads\":%u,\"cdone\":\"%s\"}",
             dec128(total).c_str(), rate, hex128(chunk_start).c_str(), dec128(chunk_keys).c_str(),
             (unsigned long long)((u128)en.threads * iters * BATCH_KEYS), en.threads, dec128((u128)done * BATCH_KEYS).c_str());
      }
    }
  }
  emit("{\"ev\":\"stopped\",\"reason\":\"%s\",\"total\":\"%s\",\"seconds\":%.1f}", end_reason(), dec128(total).c_str(), now_s() - t_begin);
  return true;
}

// ------------------------------------------------------------------------------------ vanity session
static std::string base58_encode(const unsigned char* in, int n) {
  std::vector<unsigned char> d(in, in + n); std::string out;
  int start = 0; while (start < n && d[start] == 0) start++;
  int zeros = start;
  while (start < n) {                                   // repeated division by 58
    int rem = 0;
    for (int i = start; i < n; i++) { int cur = rem * 256 + d[i]; d[i] = (unsigned char)(cur / 58); rem = cur % 58; }
    out += B58_CS[rem];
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
  for (int x : d) out += BECH_CS[x];
  for (int i = 0; i < 6; i++) out += BECH_CS[(chk >> (5 * (5 - i))) & 31];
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
// Searches full 256-bit private keys: key = B + w, where B is a fresh random 255-bit base and w is a random window
// position. Every GPU hit is recomputed and re-checked on the CPU before it is reported.
// A base gives at most one address: the keys of one chunk lie within the chunk's size of each other (about 2^34 on a
// laptop GPU), so whoever held one of two such keys could work out the other in seconds. After a key found, the rest of
// the chunk is dropped and a new base drawn.
static bool run_vanity(Engine& en, const Cmd& cmd) {
  if (!upload_pattern(en, cmd)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
  g_duty = cmd.duty;
  const int mode = cmd.vmode;
  u128 total = 0; u32 iters = 1; int found = 0;
  std::deque<std::pair<double, u128>> win; double last_prog = 0; const double t_begin = now_s();
  while (!g_stop) {
    random256(en.B);
    const u128 chunk_start = random128() >> 28;          // < 2^100
    if (!en.init_chunk(chunk_start, en.threads)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err).c_str()); return false; }
    u64 done = 0; bool spent = false;                     // spent: this base has given its one address
    while (!g_stop && !spent && done < en.chunk_batches) {
      const u32 nb = (u32)std::min<u64>(iters, en.chunk_batches - done);
      float ms = 0;
      if (!en.be.launch(done, nb, en.threads, 0, &ms, mode)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      std::vector<HitRec> hits;
      if (!en.be.read_hits(hits)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
      done += nb; total += (u128)en.threads * nb * BATCH_KEYS;
      for (const HitRec& h : hits) {
        if (found >= cmd.want || spent) break;            // the launch's other hits share this base: dropped
        u64 k[4]; en.scalar256(en.hit_key(chunk_start, h), k);
        aff a; u32 hh[5] = {0, 0, 0, 0, 0}; bool pt = scalar_mul_g(k, &a);
        if (pt) hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, hh);
        if (pt && pattern_match(en, cmd, hh)) {
          found++; spent = true;
          emit("{\"ev\":\"vhit\",\"priv\":\"%s\",\"addr\":\"%s\",\"n\":%d}", key256_hex(k).c_str(), address_of(cmd.atype, hh).c_str(), found);
        } else {
          emit("{\"ev\":\"reject\",\"msg\":\"GPU reported a vanity candidate that failed CPU verification\"}");
        }
      }
      if (found >= cmd.want) { g_stop = true; emit("{\"ev\":\"stopped\",\"kind\":\"vanity\",\"reason\":\"done\",\"found\":%d,\"total\":\"%s\",\"seconds\":%.1f}", found, dec128(total).c_str(), now_s() - t_begin); en.B[0] = en.B[1] = en.B[2] = en.B[3] = 0; return true; }
      double want = ms > 0.01f ? (double)iters * en.target_ms / ms : (double)iters * 2;
      want = std::max(0.5 * iters, std::min(2.0 * iters, want));
      iters = (u32)std::max(1.0, std::min(want, 65536.0));
      if (spent) iters = 1;   // the next base starts with one batch: an easy pattern then costs a short launch per address, not a full one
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

// ------------------------------------------------------------------------------------ kangaroo session
// Walks threads * KANG_KPT kangaroos and reports every distinguished point; the main process stores them, finds the
// tame/wild collision and checks the key (app/src/kangaroo.js). Kangaroos are re-checked against the CPU at the start
// and every minute (point == distance*G, or Q + distance*G); a mismatch stops the engine (a kernel error would
// otherwise waste the whole search).
static bool lt256(const u64 a[4], const u64 b[4]) { for (int i = 3; i >= 0; i--) { if (a[i] != b[i]) return a[i] < b[i]; } return false; }
// Kangaroo start distances only need to be spread uniformly, not secret: a generator seeded once with 256 bits from
// random_device. Calling random_device for every word cost ~60 us a call on a Ryzen 9 7940HS (libstdc++ reads the
// hardware entropy source each time), which held a #140 herd (524,288 kangaroos) about 5 minutes before kready.
static void rand_below(const u64 bound[4], u64 out[4]) {   // uniform in [0, bound), bound > 0
  static std::mt19937_64 rd = [] { std::random_device dev; std::seed_seq s{dev(), dev(), dev(), dev(), dev(), dev(), dev(), dev()}; return std::mt19937_64(s); }();
  int top = 3; while (top > 0 && bound[top] == 0) top--;
  const int bits = 64 - kp_clz64(bound[top]);
  const u64 mask = bits == 64 ? ~0ULL : ((1ULL << bits) - 1);
  for (;;) {
    for (int i = 0; i < 4; i++) out[i] = i <= top ? rd() : 0;
    out[top] &= mask;
    if (lt256(out, bound)) return;
  }
}
// Start distances (app/src/kangaroo.js startDistance): tame [0, ceil(w/8)), wild [-floor(w/2), w - floor(w/2)), signed.
static void kang_seed(const Cmd& cmd, u32 g, u64 d[4]) {
  const u64* w = cmd.kwidth;
  if ((g & 1u) == 0) {
    u64 b[4];   // ceil(w/8) = (w + 7) >> 3
    u128 t = (u128)w[0] + 7; b[0] = (u64)t; u64 c = (u64)(t >> 64);
    for (int i = 1; i < 4; i++) { t = (u128)w[i] + c; b[i] = (u64)t; c = (u64)(t >> 64); }
    u64 e[4] = {(b[0] >> 3) | (b[1] << 61), (b[1] >> 3) | (b[2] << 61), (b[2] >> 3) | (b[3] << 61), b[3] >> 3};
    rand_below(e, d);
  } else {
    u64 r[4]; rand_below(w, r);
    const u64 h[4] = {(w[0] >> 1) | (w[1] << 63), (w[1] >> 1) | (w[2] << 63), (w[2] >> 1) | (w[3] << 63), w[3] >> 1};
    u64 br = 0; for (int i = 0; i < 4; i++) { const u64 x = r[i] - h[i], b1 = r[i] < h[i] ? 1 : 0, x2 = x - br, b2 = x < br ? 1 : 0; d[i] = x2; br = b1 | b2; }
  }
}
static bool kang_check(Engine& en, const Cmd& cmd, u32 g, std::string* why) {
  fe x, y; u64 d[4];
  if (!en.be.kread(g, &x, &y, d)) { *why = en.be.err; return false; }
  aff want; if (!kang_point(g, d, cmd.kcx, cmd.kcy, &want)) { *why = "kangaroo " + std::to_string(g) + " at infinity"; return false; }
  if (!fe_eq(want.x, x) || !fe_eq(want.y, y)) { *why = "kangaroo " + std::to_string(g) + " is not where its distance says (kernel error)"; return false; }
  return true;
}
static bool kang_reseed(Engine& en, const Cmd& cmd, u32 g) {
  u64 d[4]; aff a;
  for (int tries = 0; tries < 8; tries++) { kang_seed(cmd, g, d); if (kang_point(g, d, cmd.kcx, cmd.kcy, &a)) return en.be.kwrite(g, a.x, a.y, d); }
  return false;
}
// The jump points of the three tables (1,536 scalar multiplications on the CPU, a fraction of a second), Q' and the DP mask.
static bool kang_tables(const Cmd& cmd, KangTab& T) {
  for (int t = 0; t < 3; t++) for (int i = 0; i < KANG_K; i++) {
    const u64* j = &cmd.kjump[2 * ((size_t)t * KANG_K + i)];
    u64 k[4] = {j[0], j[1], 0, 0}; aff a;
    if (!scalar_mul_g(k, &a)) return false;
    T.jx[t][i] = a.x; T.jy[t][i] = a.y; T.jd[t][i][0] = j[0]; T.jd[t][i][1] = j[1];
  }
  T.qx = cmd.kcx; T.qy = cmd.kcy; T.dp_mask = cmd.kdp ? ((1ULL << cmd.kdp) - 1) : 0;
  return true;
}
static bool run_kangaroo(Engine& en, const Cmd& cmd) {
  const u32 nthreads = en.threads, n = nthreads * KANG_KPT;
  std::unique_ptr<KangTab> tab(new KangTab());
  if (!kang_tables(cmd, *tab)) { emit("{\"ev\":\"error\",\"msg\":\"bad jump table\"}"); return true; }
  if (!en.be.kalloc(n) || !en.be.kset_tab(*tab)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
  { std::lock_guard<std::mutex> lk(g_mu); g_reseed.clear(); }
  std::vector<u64> dist((size_t)n * 4);
  for (u32 g = 0; g < n; g++) kang_seed(cmd, g, &dist[4 * (size_t)g]);
  if (!en.be.kupload_d(dist) || !en.be.kinit(n)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
  for (u32 g = 0; g < n; g++) {   // a start point at infinity (x stored as 0): seed it again
    fe x, y; u64 d[4]; if (!en.be.kread(g, &x, &y, d)) break;
    if (fe_is_zero(x) && !kang_reseed(en, cmd, g)) { emit("{\"ev\":\"fatal\",\"msg\":\"kangaroo seeding failed\"}"); return false; }
    if (g >= 64 && g + 64 < n) g = n - 65;   // only the first and last few need this check on a GPU-sized herd
  }
  const u32 probe[4] = {0, 1, n / 2 + 1, n - 1};
  for (u32 g : probe) { std::string why; if (!kang_check(en, cmd, g, &why)) { emit("{\"ev\":\"fatal\",\"msg\":\"kangaroo start check failed: %s\"}", jesc(why).c_str()); return false; } }
  emit("{\"ev\":\"kready\",\"kangaroos\":%u,\"threads\":%u}", n, nthreads);
  g_duty = cmd.duty;

  u128 jumps = 0, dps = 0; u32 steps = 4, lost = 0, stuck = 0;
  std::deque<std::pair<double, u128>> win; double last_prog = 0, last_check = now_s(); const double t_begin = now_s();
  std::vector<DpRec> out; u32 check_g = 3;
  bool was_paused = false;
  while (!g_stop) {
    if (g_paused) {   // held (heat, battery): no launches, the herd waits in GPU memory; a stop or quit still ends it
      if (!was_paused) { was_paused = true; emit("{\"ev\":\"kpaused\"}"); }
      // the speed stays the average over the last 15 s, pauses included: what the GPU really gets done (a hot GPU
      // paused every few seconds walks at about half speed, not at none)
      const double t = now_s();
      win.emplace_back(t, jumps); while (win.size() > 2 && t - win.front().first > 15.0) win.pop_front();
      if (t - last_prog >= 1.0) {
        last_prog = t; double rate = 0;
        if (win.size() >= 2 && win.back().first - win.front().first >= 1.0) rate = (double)(win.back().second - win.front().second) / (win.back().first - win.front().first);
        emit("{\"ev\":\"kprogress\",\"kind\":\"kangaroo\",\"jumps\":\"%s\",\"rate\":%.0f,\"dps\":\"%s\",\"lost\":%u,\"stuck\":%u,\"kangaroos\":%u,\"paused\":true}", dec128(jumps).c_str(), rate, dec128(dps).c_str(), lost, stuck, n);
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      continue;
    }
    if (was_paused) {   // the minute between CPU spot checks counts walking time only
      was_paused = false; last_check = now_s(); emit("{\"ev\":\"kresumed\"}");
    }
    std::vector<u32> rs; { std::lock_guard<std::mutex> lk(g_mu); rs.swap(g_reseed); }
    for (u32 g : rs) if (g < n && !kang_reseed(en, cmd, g)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
    float ms = 0; u32 total = 0;
    if (!en.be.kstep(nthreads, steps, &ms) || !en.be.kread_dps(out, &total)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
    jumps += (u128)n * steps;
    if (total > out.size()) { lost += total - (u32)out.size(); steps = std::max<u32>(1, steps / 2); }
    for (const DpRec& r : out) {
      if (r.pad) {   // stuck in a loop it cannot leave: start it again elsewhere
        stuck++; if (r.idx < n && !kang_reseed(en, cmd, r.idx)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return false; }
        continue;
      }
      dps += 1;   // u128 is a struct on MSVC: += only
      emit("{\"ev\":\"dp\",\"x\":\"%s\",\"d\":\"%s\",\"t\":%d,\"i\":%u}", hex256s(r.x.v).c_str(), hex256s(r.d).c_str(), (int)(r.idx & 1u), r.idx);
    }
    const double t = now_s();
    if (t - last_check >= 60.0) {   // periodic spot check of two kangaroos against the CPU
      last_check = t;
      for (int k = 0; k < 2; k++) { std::string why; check_g = (check_g * 2654435761u + 12345u) % n;
        if (!kang_check(en, cmd, check_g, &why)) { emit("{\"ev\":\"fatal\",\"msg\":\"kangaroo check failed: %s\"}", jesc(why).c_str()); return false; } }
    }
    // keep each launch near target_ms; never so long that more DPs arrive than one launch can report
    double want = ms > 0.01f ? (double)steps * en.target_ms / ms : (double)steps * 2;
    want = std::max(0.5 * steps, std::min(2.0 * steps, want));
    if (out.size() > KANG_MAX_DP / 4) want = std::min(want, (double)steps * 0.5);
    steps = (u32)std::max(1.0, std::min(want, 1048576.0));
    int duty = g_duty;
    if (duty < 100 && ms > 0) std::this_thread::sleep_for(std::chrono::microseconds((long)(ms * 1000.0 * (100 - duty) / duty)));
    win.emplace_back(t, jumps); while (win.size() > 2 && t - win.front().first > 15.0) win.pop_front();
    if (t - last_prog >= 1.0) {
      last_prog = t; double rate = 0;
      if (win.size() >= 2 && win.back().first - win.front().first >= 1.0) rate = (double)(win.back().second - win.front().second) / (win.back().first - win.front().first);
      emit("{\"ev\":\"kprogress\",\"kind\":\"kangaroo\",\"jumps\":\"%s\",\"rate\":%.0f,\"dps\":\"%s\",\"lost\":%u,\"stuck\":%u,\"kangaroos\":%u}", dec128(jumps).c_str(), rate, dec128(dps).c_str(), lost, stuck, n);
    }
  }
  emit("{\"ev\":\"stopped\",\"kind\":\"kangaroo\",\"reason\":\"%s\",\"jumps\":\"%s\",\"seconds\":%.1f}", end_reason(), dec128(jumps).c_str(), now_s() - t_begin);
  return true;
}

// --kangtest LAUNCHES: a kangaroo herd on the GPU around a random public key, seeded as a session seeds it, then
// LAUNCHES launches of the walk, twice: with real-sized jump tables, and with tiny jumps (1..4) that make the walk loop
// all the time, so the 2-cycle, loop and stuck rules run thousands of times. Every distinguished point reported is checked
// against the CPU (its x is the point of its kangaroo at that distance, and is distinguished); then four threads'
// kangaroos are walked again on the CPU (kangaroo.h, the same steps from the same start) and must end in exactly the same
// point, distance and walk state. Exit 0 only if all agree.
static int run_kangtest(Engine& en, int launches, u64 seed) {
  std::mt19937_64 rng(seed);
  auto die = [&](const std::string& m) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("kangtest: " + m).c_str()); return 3; };
  const u32 nthreads = en.threads, n = nthreads * KANG_KPT, steps = 8;
  size_t bad = 0, dps = 0, stuck = 0, compared = 0; std::string first; double ms_all = 0; u64 jumps = 0;
  for (int phase = 0; phase < 2; phase++) {
    Cmd cmd;
    u64 q[4] = {(rng() & ((1ULL << 39) - 1)) | (1ULL << 39), 0, 0, 0}; aff Q;
    if (!scalar_mul_g(q, &Q)) return 3;
    cmd.kqx = Q.x; cmd.kqy = Q.y; cmd.kstart[0] = 1ULL << 39; cmd.kwidth[0] = 1ULL << 39; cmd.kdp = phase ? 2 : 6;
    cmd.kjump.assign(3 * KANG_K * 2, 0);
    for (int j = 0; j < 3 * KANG_K; j++) cmd.kjump[2 * j] = phase ? 1 + rng() % 4 : 1 + rng() % (1ULL << (22 + j / KANG_K));
    if (!kang_centred(cmd)) return die("centre");
    std::unique_ptr<KangTab> tab(new KangTab());
    if (!kang_tables(cmd, *tab) || !en.be.kalloc(n) || !en.be.kset_tab(*tab)) return die(en.be.err);
    std::vector<u64> dist((size_t)n * 4);
    for (u32 g = 0; g < n; g++) kang_seed(cmd, g, &dist[4 * (size_t)g]);
    if (!en.be.kupload_d(dist) || !en.be.kinit(n)) return die(en.be.err);
    // the CPU copy of four threads' kangaroos, taken before the walk
    const u32 probe[4] = {0, 1, nthreads / 2, nthreads - 1};
    std::vector<fe> cx(n), cy(n); std::vector<u64> cd((size_t)n * 4), cslot(n); std::vector<u32> cst(n);
    for (u32 t : probe) for (int j = 0; j < KANG_KPT; j++) {
      const u32 g = t + (u32)j * nthreads;
      if (!en.be.kread(g, &cx[g], &cy[g], &cd[4 * (size_t)g], &cst[g], &cslot[g])) return die(en.be.err);
      if (fe_is_zero(cx[g])) return die("a start point at infinity");
    }
    std::vector<DpRec> out;
    for (int L = 0; L < launches; L++) {
      float ms = 0; u32 total = 0;
      if (!en.be.kstep(nthreads, steps, &ms) || !en.be.kread_dps(out, &total)) return die(en.be.err);
      if (!phase) { ms_all += ms; jumps += (u64)n * steps; }
      for (const DpRec& r : out) {   // the reported point must be where its distance says, and distinguished
        if (r.pad) { stuck++; continue; }
        aff want; dps++;
        const bool ok = kang_point(r.idx, r.d, cmd.kcx, cmd.kcy, &want) && fe_eq(want.x, r.x) && kang_is_dp(r.x, tab->dp_mask);
        if (!ok) { if (!bad) first = "dp of kangaroo " + std::to_string(r.idx); bad++; }
      }
    }
    // the same walk on the CPU must end exactly where the GPU's did
    std::vector<DpRec> cdps(KANG_MAX_DP); u32 ccnt = 0;
    for (u32 t : probe) {
      kang_thread(t, nthreads, steps * (u32)launches, cx.data(), cy.data(), cd.data(), cst.data(), cslot.data(), cdps.data(), &ccnt,
                  tab.get(), tab->jx[0], tab->jy[0], tab->jd[0]);
      for (int j = 0; j < KANG_KPT; j++) {
        const u32 g = t + (u32)j * nthreads; fe x, y; u64 d[4], slot; u32 st; compared++;
        if (!en.be.kread(g, &x, &y, d, &st, &slot)) return die(en.be.err);
        const bool same = fe_eq(x, cx[g]) && fe_eq(y, cy[g]) && st == cst[g] && slot == cslot[g] && memcmp(d, &cd[4 * (size_t)g], sizeof(d)) == 0;
        if (!same) { if (!bad) first = std::string(phase ? "looping walk" : "walk") + ": kangaroo " + std::to_string(g) + " differs from the CPU"; bad++; }
      }
    }
  }
  const double jps = ms_all > 0 ? (double)jumps / (ms_all / 1000.0) : 0;
  emit("{\"ev\":\"kangtest\",\"gpu\":\"%s\",\"kangaroos\":%u,\"jumps\":%llu,\"dps\":%zu,\"stuck\":%zu,\"compared\":%zu,\"mismatches\":%zu,\"jumpsPerSec\":%.0f%s%s%s}",
       jesc(en.be.name).c_str(), n, (unsigned long long)jumps, dps, stuck, compared, bad, jps,
       bad ? ",\"first\":\"" : "", bad ? jesc(first).c_str() : "", bad ? "\"" : "");
  return bad ? 5 : 0;
}

// --ktrace (CPU build): one kangaroo's walk, step by step, for tests/kangaroo-worker.test.mjs to replay with the
// reference (app/src/kangaroo.js walkStep). stdin, one line: <x> <y> <d (64 hex, two's complement)> <state> <slot> <steps>
// <3 x 512 jumps>. stdout: one line per step "<lo64(x)> <state> <slot>" (hex, decimal, hex), then "<x> <y> <d>".
static int run_ktrace() {
  std::string line; if (!std::getline(std::cin, line)) return 2;
  std::istringstream is(line); std::string xs, ys, ds, ss; unsigned long st0 = 0; unsigned long steps = 0;
  if (!(is >> xs >> ys >> ds >> st0 >> ss >> steps)) return 2;
  Cmd cmd; cmd.kjump.assign(3 * KANG_K * 2, 0);
  for (int j = 0; j < 3 * KANG_K; j++) { std::string h; if (!(is >> h)) return 2; u64 t[4]; hex256(h, t); cmd.kjump[2 * j] = t[0]; cmd.kjump[2 * j + 1] = t[1]; }
  std::unique_ptr<KangTab> tab(new KangTab());
  if (!kang_tables(cmd, *tab)) return 2;
  tab->dp_mask = ~0ULL;   // no distinguished points
  const u32 n = KANG_KPT;
  std::vector<fe> kx(n), ky(n); std::vector<u64> kd((size_t)n * 4, 0), kslot(n, KSLOT_INIT); std::vector<u32> kst(n, KS_INIT);
  hex256(xs, kx[0].v); hex256(ys, ky[0].v); hex256(ds, &kd[0]); kst[0] = (u32)st0; { u64 t[4]; hex256(ss, t); kslot[0] = t[0]; }
  for (u32 j = 1; j < n; j++) { u64 k[4] = {1000003ULL * j + 7, 0, 0, 0}; aff a; scalar_mul_g(k, &a); kx[j] = a.x; ky[j] = a.y; }   // company for the batch
  std::vector<DpRec> dps(KANG_MAX_DP); u32 cnt = 0;
  for (unsigned long s = 0; s < steps; s++) {
    cnt = 0;
    kang_thread(0, 1, 1, kx.data(), ky.data(), kd.data(), kst.data(), kslot.data(), dps.data(), &cnt, tab.get(), tab->jx[0], tab->jy[0], tab->jd[0]);
    printf("%llx %u %llx\n", (unsigned long long)kx[0].v[0], kst[0], (unsigned long long)kslot[0]);
  }
  printf("%s %s %s\n", hex256s(kx[0].v).c_str(), hex256s(ky[0].v).c_str(), hex256s(&kd[0]).c_str());
  return 0;
}

#ifdef PUZZLEBOX_VULKAN
// --difftest N: k*G and hash160 for N scalars on the GPU, each compared with the CPU reference (fe.h). Edge cases first
// (0, 1, 2, small keys, n-1, n-2, bit patterns that stress carries), then random scalars. Exit 0 only if all agree.
static int run_difftest(Engine& en, int n, u64 seed) {
  const u64 N[4] = {0xBFD25E8CD0364141ULL, 0xBAAEDCE6AF48A03BULL, 0xFFFFFFFFFFFFFFFEULL, 0xFFFFFFFFFFFFFFFFULL};   // the group order
  std::vector<fe> k;
  auto add = [&](u64 a, u64 b, u64 c, u64 d) { fe f; f.v[0] = a; f.v[1] = b; f.v[2] = c; f.v[3] = d; k.push_back(f); };
  add(0, 0, 0, 0); add(1, 0, 0, 0); add(2, 0, 0, 0); add(3, 0, 0, 0); add(65537, 0, 0, 0); add(0, 1ULL << 6, 0, 0);
  add(N[0] - 1, N[1], N[2], N[3]); add(N[0] - 2, N[1], N[2], N[3]);
  add(~0ULL, ~0ULL, 0, 0); add(~0ULL, ~0ULL, ~0ULL, 0x7FFFFFFFFFFFFFFFULL); add(0x00000000FFFFFFFFULL, 0xFFFFFFFF00000000ULL, 0x00000000FFFFFFFFULL, 0xFFFFFFFF00000000ULL);
  std::mt19937_64 rng(seed);
  while ((int)k.size() < n) add(rng(), rng(), rng(), rng() & 0x7FFFFFFFFFFFFFFFULL);
  std::vector<fe> ox, oy, oh;
  double t0 = now_s();
  if (!en.be.vk.difftest(k, ox, oy, oh)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("difftest: " + en.be.vk.err).c_str()); return 3; }
  double ms = (now_s() - t0) * 1000.0;
  size_t bad = 0; std::string first;
  for (size_t i = 0; i < k.size(); i++) {
    aff a; const bool ok = scalar_mul_g(k[i].v, &a);
    const bool gok = (oh[i].v[3] >> 32) == 1;
    u32 h[5] = {0, 0, 0, 0, 0}; if (ok) hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, h);
    const u32 gh[5] = {(u32)oh[i].v[0], (u32)(oh[i].v[0] >> 32), (u32)oh[i].v[1], (u32)(oh[i].v[1] >> 32), (u32)oh[i].v[2]};
    bool same = ok == gok;
    if (same && ok) { same = fe_eq(a.x, ox[i]) && fe_eq(a.y, oy[i]); for (int w = 0; w < 5; w++) same = same && h[w] == gh[w]; }
    if (!same) { if (!bad) first = "k=" + hex256s(k[i].v); bad++; }
  }
  emit("{\"ev\":\"difftest\",\"gpu\":\"%s\",\"n\":%zu,\"seed\":%llu,\"mismatches\":%zu,\"ms\":%.0f%s%s%s}", jesc(en.be.name).c_str(), k.size(),
       (unsigned long long)seed, bad, ms, bad ? ",\"first\":\"" : "", bad ? jesc(first).c_str() : "", bad ? "\"" : "");
  return bad ? 5 : 0;
}
#endif

// --cctest: the closest call, GPU against CPU. A key inside a small window gives the target (its last hash160 word
// flipped, so nothing matches exactly): the best count anywhere in the window is that key's, and the GPU's atomicMax
// must land on exactly the CPU's maximum, with cc_min low enough that thousands of keys race for the record. The record's
// tid/off may be torn by that race; the CPU check then drops it, and one trial in a few must come through whole. A cc_min
// above the maximum reports nothing, and a build without KP_CLOSEST never reports anything. The torn-record dropping is also
// simulated on the host (a shifted off, a tid out of range, an inflated count).
static int run_cctest(Engine& en) {
  const u32 n = 16; const u128 span = (u128)BATCH_KEYS;
  en.threads = n;
  if (!en.build_consts(span) || !en.be.alloc(n)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err + en.be.err).c_str()); return 3; }
  const u128 chunk_start = ((u128)1 << 60) + 12345;
  const u128 plant = chunk_start + (u128)11 * span + 200;          // somewhere in thread 11
  u32 target[5];
  { u64 k[4]; limbs128(plant, k); aff a; scalar_mul_g(k, &a); hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, target); }
  target[4] ^= 0x00010000u;                                          // byte 18 of the hash: 144 + 7 = 151 matching bits at most
  // CPU: the count of every key in the window
  u32 cpu_max = 0, plant_bits = 0;
  for (u128 key = chunk_start; key < chunk_start + (u128)n * span; key += 1) {
    u64 k[4]; limbs128(key, k); aff a; if (!scalar_mul_g(k, &a)) continue;
    u32 h[5]; hash160_pub(2u + (u32)(a.y.v[0] & 1), a.x, h);
    const u32 b = cc_bits(h, target); cpu_max = std::max(cpu_max, b); if (key == plant) plant_bits = b;
  }
  bool ok = cpu_max == plant_bits && plant_bits >= 140;
  std::string why = ok ? "" : "CPU reference: the planted key is not the closest in its window; ";
  int whole = 0; const int trials = 6;
  for (int t = 0; ok && t < trials; t++) {
    en.consts.cc_min = 1;                                            // far below anything: thousands of keys race
    if (!en.upload_target(target) || !en.init_chunk(chunk_start, n)) { ok = false; why += en.err + en.be.err; break; }
    float ms; std::vector<HitRec> hits; CcRec cc{0, 0, 0};
    if (!en.be.launch(0, 1, n, 0, &ms) || !en.be.read_hits(hits, &cc)) { ok = false; why += en.be.err; break; }
    if (!hits.empty()) { ok = false; why += "a hit on a target no key matches; "; break; }
    if (!KP_CLOSEST) { if (cc.bits) { ok = false; why += "a build without KP_CLOSEST reported a closest call; "; } continue; }
    if (cc.bits != cpu_max) { ok = false; why += "GPU count " + std::to_string(cc.bits) + " != CPU maximum " + std::to_string(cpu_max) + "; "; break; }
    u128 key = 0; u32 bits = 0;
    if (en.cc_verify(chunk_start, cc, 1, 0, target, &key, &bits)) { if (key == plant && bits == cpu_max) whole++; else { ok = false; why += "verified a record for the wrong key; "; } }
    // a cc_min above the maximum: nothing is reported
    en.consts.cc_min = cpu_max + 1;
    if (!en.upload_target(target) || !en.init_chunk(chunk_start, n) || !en.be.launch(0, 1, n, 0, &ms) || !en.be.read_hits(hits, &cc)) { ok = false; why += en.be.err; break; }
    if (cc.bits != 0) { ok = false; why += "reported below cc_min; "; }
  }
  if (ok && KP_CLOSEST && whole == 0) { ok = false; why += "no trial gave a whole record; "; }
  if (ok && KP_CLOSEST) {   // torn records, simulated
    CcRec good{cpu_max, 11, (u64)(plant - chunk_start - (u128)11 * span)};
    u128 key = 0; u32 bits = 0;
    CcRec torn_off = good; torn_off.off += 1; CcRec torn_tid = good; torn_tid.tid = 3;
    CcRec lie = good; lie.bits = cpu_max + 1; CcRec beyond = good; beyond.tid = n; CcRec low = good;
    if (!en.cc_verify(chunk_start, good, 24, 0, target, &key, &bits) || key != plant || bits != cpu_max) { ok = false; why += "simulation: a whole record was refused; "; }
    if (en.cc_verify(chunk_start, torn_off, 24, 0, target, &key, &bits) || en.cc_verify(chunk_start, torn_tid, 24, 0, target, &key, &bits) ||
        en.cc_verify(chunk_start, lie, 24, 0, target, &key, &bits) || en.cc_verify(chunk_start, beyond, 24, 0, target, &key, &bits) ||
        en.cc_verify(chunk_start, low, 24, cpu_max, target, &key, &bits)) { ok = false; why += "simulation: a torn, inflated or non-improving record was believed; "; }
  }
  emit("{\"ev\":\"cctest\",\"gpu\":\"%s\",\"closest\":%s,\"cpuMax\":%u,\"wholeRecords\":%d,\"trials\":%d,\"ok\":%s,\"why\":\"%s\"}",
       jesc(en.be.name).c_str(), KP_CLOSEST ? "true" : "false", cpu_max, whole, trials, ok ? "true" : "false", jesc(why).c_str());
  return ok ? 0 : 5;
}

#if defined(PUZZLEBOX_CPU)
// The processor's model name (/proc/cpuinfo on Linux, the registry on Windows; "CPU" when neither says).
static std::string cpu_model() {
  std::string m;
#if defined(_WIN32)
  char b[256]; DWORD n = sizeof b;
  if (RegGetValueA(HKEY_LOCAL_MACHINE, "HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0", "ProcessorNameString", RRF_RT_REG_SZ, nullptr, b, &n) == ERROR_SUCCESS) m = b;
#else
  FILE* f = fopen("/proc/cpuinfo", "r");
  if (f) {
    char line[512];
    while (m.empty() && fgets(line, sizeof line, f)) {
      if (strncmp(line, "model name", 10) != 0) continue;
      const char* c = strchr(line, ':'); if (c) m = c + 1;
    }
    fclose(f);
  }
#endif
  std::string o; for (char c : m) if (c != '\n' && c != '\r' && c != '\t') o += c;   // one trimmed line, spaces squeezed
  std::string t; for (char c : o) if (!(c == ' ' && (t.empty() || t.back() == ' '))) t += c;
  while (!t.empty() && t.back() == ' ') t.pop_back();
  return t.empty() ? "CPU" : t;
}
static const char* cpu_paths = "portable";   // which accelerated paths kp_accel_init chose (fe.h)
static u32 cpu_cores() { return std::max(1u, std::thread::hardware_concurrency()); }
// The OS threads the search uses unless --cpu-threads says otherwise: the logical cores less one, so the computer stays
// usable. Measured on a Ryzen 9 7940HS (8 cores, 16 threads, docs/NATIVE.md): one thread per physical core is about 19%
// slower than every SMT thread but one, a whole core's worth free (14) is within noise of 15, and all 16 are no better than
// 15. So the SMT siblings are used and the physical-core count would not change the answer: no rule built on it won.
static u32 cpu_threads_rule(u32 logical) { return std::max(1u, logical - 1); }
static u32 cpu_default_threads() { return cpu_threads_rule(cpu_cores()); }
#endif

// --list-devices: one JSON line describing every device this build can use, then exit. No self-test, no allocation.
static int list_devices() {
#if defined(PUZZLEBOX_VULKAN)
  emit("%s", VkEngine::list_json().c_str());
#elif defined(PUZZLEBOX_CPU)
  emit("{\"ev\":\"devices\",\"devices\":[{\"index\":0,\"name\":\"%s\",\"memMB\":0,\"sm\":0,\"pci\":\"\",\"cores\":%u,\"vendor\":\"cpu\",\"cpu\":true,\"threads\":%u}]}",
       jesc(cpu_model()).c_str(), cpu_cores(), cpu_default_threads());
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
  int difftest_n = 0, kangtest_n = 0; bool cctest = false; u64 difftest_seed = (u64)std::random_device{}();
  Engine en;
#if defined(PUZZLEBOX_CPU)
  en.be.cpu_threads = cpu_default_threads();
#ifdef KP_CPU_ACCEL
  {   // the fast paths, decided before any other flag runs a hash (--ktrace and --kangtest return from inside the loop)
    bool portable = getenv("PUZZLEBOX_CPU_PORTABLE") && strcmp(getenv("PUZZLEBOX_CPU_PORTABLE"), "1") == 0;
    for (int i = 1; i < argc; i++) if (strcmp(argv[i], "--no-accel") == 0) portable = true;
    cpu_paths = kp_accel_init(portable);
  }
#endif
#endif
  for (int i = 1; i < argc; i++) {
    std::string a = argv[i]; auto nx = [&]() { return i + 1 < argc ? std::string(argv[++i]) : std::string("0"); };
    if (a == "--device") device = atoi(nx().c_str());
#if defined(PUZZLEBOX_CPU)
    else if (a == "--cpu-threads") en.be.cpu_threads = (u32)std::max<long>(1, std::min<long>(atol(nx().c_str()), 256));
    else if (a == "--no-accel") {}   // read above, before the loop
    else if (a == "--cpu-rule") {    // --cpu-rule LOGICAL: the default thread count for a processor with that many logical cores (tests)
      const u32 l = (u32)std::max<long>(1, std::min<long>(atol(nx().c_str()), 4096));
      emit("{\"ev\":\"cpurule\",\"logical\":%u,\"threads\":%u}", l, cpu_threads_rule(l)); return 0;
    }
#endif
    else if (a == "--blocks-per-sm") bps = atoi(nx().c_str());
    else if (a == "--threads") threads_override = atol(nx().c_str());
    else if (a == "--chunk-batches") en.chunk_batches = (u32)atol(nx().c_str());
    else if (a == "--target-ms") en.target_ms = atof(nx().c_str());
    else if (a == "--selftest-cache") (void)nx();   // accepted for compatibility; the self-test is now fast enough to always run in full
    else if (a == "--selftest-only") selftest_only = true;
    else if (a == "--bench") bench_s = atoi(nx().c_str());
    else if (a == "--list-devices") return list_devices();
    else if (a == "--difftest") difftest_n = atoi(nx().c_str());
    else if (a == "--cctest") cctest = true;
    else if (a == "--kangtest") kangtest_n = atoi(nx().c_str());
    else if (a == "--ktrace") return run_ktrace();
    else if (a == "--seed") difftest_seed = strtoull(nx().c_str(), nullptr, 10);
    else if (a == "--help") { puts("puzzlebox-cuda [--list-devices] [--device N] [--blocks-per-sm N] [--threads N] [--chunk-batches N] [--target-ms N] [--cpu-threads N (CPU build)] [--no-accel (CPU build)] [--selftest-only] [--bench SECONDS]"); return 0; }
  }
#if defined(PUZZLEBOX_CPU)
  const bool cpu_ok = en.be.init(device, bps); en.be.name = cpu_model();
#else
  const bool cpu_ok = en.be.init(device, bps);
#endif
  if (!cpu_ok) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("GPU init failed: " + en.be.err).c_str()); return 3; }
#ifdef PUZZLEBOX_VULKAN
  if (difftest_n > 0) return run_difftest(en, difftest_n, difftest_seed);
#endif
  en.threads = threads_override > 0 ? (u32)std::min<long>(threads_override, 1L << OFF_BITS) : std::min<u32>(en.be.default_threads, 1u << OFF_BITS);
  if (kangtest_n > 0) return run_kangtest(en, kangtest_n, difftest_seed);
  std::string detail;
  if (!selftest(en, &detail)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc("self-test failed: " + detail).c_str()); return 3; }
  if (cctest) return run_cctest(en);
  // Real chunk geometry (the self-test used a small span).
  if (!en.be.alloc(en.threads)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.be.err).c_str()); return 3; }
  if (!en.build_consts((u128)BATCH_KEYS * en.chunk_batches)) { emit("{\"ev\":\"fatal\",\"msg\":\"%s\"}", jesc(en.err).c_str()); return 3; }
#ifdef PUZZLEBOX_VULKAN
  const bool patterns = false;   // no vanity search in the Vulkan engine
#else
  const bool patterns = true;
#endif
  emit("{\"ev\":\"ready\",\"gpu\":\"%s\",\"selftest\":\"%s\",\"threads\":%u,\"batchKeys\":%d,\"chunkKeys\":\"%s\",\"closest\":%s,\"patterns\":%s,\"engine\":\"%s\"%s}",
       jesc(en.be.name).c_str(), jesc(detail).c_str(), en.threads, BATCH_KEYS, dec128((u128)en.threads * en.S).c_str(), KP_CLOSEST ? "true" : "false", patterns ? "true" : "false",
#if defined(PUZZLEBOX_CPU)
       "cpu", (std::string(",\"cpuPaths\":\"") + cpu_paths + "\"").c_str()
#elif defined(PUZZLEBOX_VULKAN)
       "vulkan", ""
#else
       "cuda", ""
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
      superseded = !g_cmds.empty();         // any later queued start/stop/quit overrides this start
      // a start about to run clears the flags here, under the lock: a stop queued just after it cannot be wiped out
      if ((c.kind == "start" || c.kind == "vanity" || c.kind == "kangaroo") && !superseded) { g_stop = false; g_superseded = false; g_stop_acked = false; } }
    if ((c.kind == "start" || c.kind == "vanity" || c.kind == "kangaroo") && superseded) continue;
    if (c.kind == "start") { if (!run_session(en, c)) return 4; }
#ifdef PUZZLEBOX_VULKAN
    // no vanity kernels here (the app never sends one to this worker): refuse it and stay up; a fatal would only make
    // the supervisor restart the worker and send the same command again
    else if (c.kind == "vanity") {
      emit("{\"ev\":\"error\",\"msg\":\"the vanity address search needs the CUDA engine (an NVIDIA GPU)\"}");
      emit("{\"ev\":\"stopped\",\"kind\":\"vanity\",\"reason\":\"stop\",\"found\":0}");
    }
#endif
    else if (c.kind == "vanity") { if (!run_vanity(en, c)) return 4; }
    else if (c.kind == "kangaroo") { if (!run_kangaroo(en, c)) return 4; }
    else if (c.kind == "stop") { if (g_stop_acked) g_stop_acked = false; else emit("{\"ev\":\"stopped\",\"reason\":\"idle\"}"); }
  }
  return 0;
}
