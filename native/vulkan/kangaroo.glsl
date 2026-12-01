// Pollard's kangaroo for the Vulkan engine: the buffers and helpers of native/src/kangaroo.h, ported to GLSL. The rules
// are the same as kangaroo.h and app/src/kangaroo.js (walkStep, which states them in full): negation map, jump index
// x mod 512, jump negated when y is odd, tables 2 and 3 to leave 2-cycles and longer loops, distinguished when
// ((x >> 32) & (2^dp - 1)) == 0. Kangaroo g is wild when g is odd (point Q' + d*G), tame when even (point d*G); d is its
// signed distance (256-bit two's complement). --kangtest compares this walk with the CPU's, state for state.
// Layouts match KangTab and DpRec in kangaroo.h byte for byte (std430).
#extension GL_EXT_shader_explicit_arithmetic_types_int64 : require
#define FE_SAFEGCD   // fe.glsl: the safegcd inverse (the kangaroo walk inverts every step)
#include "fe.glsl"

#define KANG_K 512
#ifndef KANG_KPT
#define KANG_KPT 32
#endif
#define KANG_MAX_DP 8192
#define KANG_WINDOW 64u

layout(local_size_x_id = 0) in;

layout(std430, set = 0, binding = 4) readonly buffer KTab {
  FE jx[3 * KANG_K]; FE jy[3 * KANG_K];   // J[t][i] = jump[t][i] * G, at [t * 512 + i]
  uint64_t jd[3 * KANG_K * 2];            // jump sizes (128-bit), at [2 * (t * 512 + i)]
  FE qx; FE qy;                           // Q' = Q - centre*G
  uint64_t dp_mask;                       // (2^dp - 1), applied to x >> 32
} K;
layout(std430, set = 0, binding = 5) buffer KangX { FE kx[]; };
layout(std430, set = 0, binding = 6) buffer KangY { FE ky[]; };
layout(std430, set = 0, binding = 7) buffer KangD { uint64_t kd[]; };   // 4 limbs per kangaroo
struct DpRec { FE x; uint64_t d[4]; uint idx; uint pad; };             // pad 1: kangaroo idx is stuck
layout(std430, set = 0, binding = 8) buffer Dps { uint dp_count; uint dp_pad; DpRec dps[KANG_MAX_DP]; };
layout(std430, set = 0, binding = 9) buffer KangSt { uint kst[]; };          // walk state word (kangaroo.h)
layout(std430, set = 0, binding = 10) buffer KangSlot { uint64_t kslot[]; }; // loop detector slot

layout(push_constant) uniform Push {
  uint n; uint tid_base; uint64_t batch0;
  uint nb; uint mode; uint pad0; uint pad1;   // kstep: n = threads, nb = steps per launch
  FE bx; FE by;
} pc;

FE fe_from_d(uint64_t d0, uint64_t d1, uint64_t d2, uint64_t d3) {
  FE r;
  r.v[0] = uint(d0); r.v[1] = uint(d0 >> 32); r.v[2] = uint(d1); r.v[3] = uint(d1 >> 32);
  r.v[4] = uint(d2); r.v[5] = uint(d2 >> 32); r.v[6] = uint(d3); r.v[7] = uint(d3 >> 32);
  return r;
}
uint64_t lo64(FE x) { return uint64_t(x.v[0]) | (uint64_t(x.v[1]) << 32); }
