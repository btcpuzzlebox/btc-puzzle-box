// GPU field arithmetic against the CPU: fe_mul, fe_sqr (checked against fe_mul(a, a) on the CPU), fe_add, fe_sub, fe_neg,
// and both inverses (safegcd uses a signed 64-bit high multiply that exists only on the GPU), run on the GPU over edge
// values and random values. The same source compiles to different code on the two sides, so this is the check that
// nvcc's device code agrees with the CPU build the unit tests cover.
//   nvcc -O3 -std=c++17 -o gpu_fe_test gpu_fe_test.cu && ./gpu_fe_test [count]      (make gputest)
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <cuda_runtime.h>
#include "../src/fe.h"

__global__ void k_ops(u32 n, const fe* a, const fe* b, fe* out) {
  const u32 i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  out[6 * i + 0] = fe_mul(a[i], b[i]);
  out[6 * i + 1] = fe_sqr(a[i]);
  out[6 * i + 2] = fe_add(a[i], b[i]);
  out[6 * i + 3] = fe_sub(a[i], b[i]);
  out[6 * i + 4] = fe_neg(a[i]);
  out[6 * i + 5] = (i & 15) == 0 ? fe_inv_fermat(a[i]) : fe_inv(a[i]);
}
static u64 s_rng = 0x2545F4914F6CDD1DULL;
static u64 rnd() { s_rng ^= s_rng << 13; s_rng ^= s_rng >> 7; s_rng ^= s_rng << 17; return s_rng; }
static const u64 P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};

int main(int argc, char** argv) {
  const long count = argc > 1 ? atol(argv[1]) : 1 << 20;
  std::vector<fe> edge;
  for (u64 k = 0; k < 40; k++) { edge.push_back({{k, 0, 0, 0}}); edge.push_back({{P[0] - 1 - k, ~0ULL, ~0ULL, ~0ULL}}); }   // 0.., p-1..
  edge.push_back({{0, 0, 0, 1ULL << 63}}); edge.push_back({{~0ULL, ~0ULL, ~0ULL, 0x7FFFFFFFFFFFFFFFULL}});
  edge.push_back({{0xFFFFFFFFULL, 0, 0, 0}}); edge.push_back({{0x1000003D1ULL, 0, 0, 0}}); edge.push_back({{0, 1, 0, 0}});
  for (int i = 0; i < 256; i++) { fe a = fe_zero(); a.v[i >> 6] = 1ULL << (i & 63); if (!fe_ge_p(a)) edge.push_back(a); }
  for (int i = 0; i < 64; i++) { fe a = {{P[0] - 1, P[1], P[2], P[3]}}; a.v[i >> 4 & 3] &= ~(0xFULL << (4 * (i & 15))); if (!fe_ge_p(a)) edge.push_back(a); }
  std::vector<fe> A, B;
  for (const fe& x : edge) for (const fe& y : edge) { A.push_back(x); B.push_back(y); }   // every edge pair
  while ((long)A.size() < count) {
    fe x, y;
    for (int l = 0; l < 4; l++) { x.v[l] = rnd(); y.v[l] = rnd(); }
    const int shape = (int)(rnd() & 7);   // words of all ones or zeros, for long carry runs
    if (shape == 1) { x.v[1] = x.v[2] = ~0ULL; y.v[1] = ~0ULL; } else if (shape == 2) { x.v[0] = 0; y.v[3] = 0; }
    else if (shape == 3) { x.v[3] = ~0ULL; y.v[3] = ~0ULL; x.v[2] = ~0ULL; }
    if (fe_ge_p(x)) x.v[3] = 0x7FFFFFFFFFFFFFFFULL;
    if (fe_ge_p(y)) y.v[3] = 0x7FFFFFFFFFFFFFFFULL;
    A.push_back(x); B.push_back(y);
  }
  const u32 n = (u32)A.size();

  fe *da, *db, *dout;
  cudaMalloc(&da, n * sizeof(fe)); cudaMalloc(&db, n * sizeof(fe)); cudaMalloc(&dout, 6ull * n * sizeof(fe));
  cudaMemcpy(da, A.data(), n * sizeof(fe), cudaMemcpyHostToDevice);
  cudaMemcpy(db, B.data(), n * sizeof(fe), cudaMemcpyHostToDevice);
  k_ops<<<(n + 127) / 128, 128>>>(n, da, db, dout);
  std::vector<fe> out(6ull * n);
  const cudaError_t e = cudaMemcpy(out.data(), dout, 6ull * n * sizeof(fe), cudaMemcpyDeviceToHost);
  cudaFree(da); cudaFree(db); cudaFree(dout);   // freed before any exit: make sanitize runs this under --leak-check full
  if (e != cudaSuccess) { printf("CUDA error: %s\n", cudaGetErrorString(e)); return 2; }

  long bad = 0; const char* names[6] = {"mul", "sqr", "add", "sub", "neg", "inv"};
  for (u32 i = 0; i < n; i++) {
    const fe want[6] = {fe_mul(A[i], B[i]), fe_mul(A[i], A[i]), fe_add(A[i], B[i]), fe_sub(A[i], B[i]), fe_neg(A[i]), fe_inv_fermat(A[i])};
    for (int k = 0; k < 6; k++)
      if (!fe_eq(out[6ull * i + k], want[k])) {
        if (bad++ < 8) printf("FAIL %s a=%016llx.. b=%016llx..\n", names[k], (unsigned long long)A[i].v[3], (unsigned long long)B[i].v[3]);
      }
  }
  printf("GPU field arithmetic vs CPU: %u pairs (%zu edge values), 6 ops each: %ld failures\n", n, edge.size(), bad);
  return bad ? 1 : 0;
}
