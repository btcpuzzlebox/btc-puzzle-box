// Buffers and push constants shared by the Vulkan engine's shaders. The layouts match the C++ structs in
// native/src/kernels.h (SearchConsts, HitRec) and native/src/vk_backend.h (VkPush) byte for byte (std430).
#extension GL_EXT_shader_explicit_arithmetic_types_int64 : require
#include "fe.glsl"

#ifndef BATCH_HALF
#define BATCH_HALF 128
#endif
#define BATCH_KEYS (2 * BATCH_HALF + 1)
#define KG_ENTRIES (BATCH_HALF + 1)
#define MAX_HITS 16
#define OFF_BITS 22

layout(local_size_x_id = 0) in;   // the host picks the workgroup size (the GPU's subgroup width, or a multiple)

// SearchConsts: only the puzzle-search part is read here (stage 1); vanity fields follow in the C++ struct.
layout(std430, set = 0, binding = 0) readonly buffer Consts {
  FE kg_x[KG_ENTRIES]; FE kg_y[KG_ENTRIES];
  FE off_x[OFF_BITS]; FE off_y[OFF_BITS];
  uint target[5]; uint cc_min;
} C;
layout(std430, set = 0, binding = 1) buffer StateX { FE sx[]; };
layout(std430, set = 0, binding = 2) buffer StateY { FE sy[]; };
struct HitRec { uint tid; uint pad; uint64_t off; };
// the closest call (CcRec in kernels.h) follows the hits
layout(std430, set = 0, binding = 3) buffer Hits { uint hit_count; uint pad_; HitRec hits[MAX_HITS]; uint cc_bits; uint cc_tid; uint64_t cc_off; };

layout(push_constant) uniform Push {
  uint n; uint tid_base; uint64_t batch0;
  uint nb; uint mode; uint pad0; uint pad1;
  FE bx; FE by;                     // k_init: the chunk's base point
} pc;
