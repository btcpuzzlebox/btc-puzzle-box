// Vulkan compute back end of the worker (build: make vulkan -> build/puzzlebox-vulkan). Runs the GLSL port of the
// search (native/vulkan/*.comp, compiled to SPIR-V and embedded by the Makefile as build/vk_spv.h) on any GPU with a
// Vulkan driver: AMD and Intel, and NVIDIA too (used for testing against the CUDA engine on the same card).
// The puzzle scan and Pollard's kangaroo (public-key puzzles). Vanity searches report that they need the CUDA engine.
//
// Memory: the thread state (sx, sy) lives in device memory; the constants and the hit list in host-visible memory
// (device-local and host-visible when the GPU offers it, as integrated GPUs and resizable-BAR cards do). Every dispatch
// is one submission with a fence, so the host never reads a buffer the GPU is still writing.
#pragma once
// The Vulkan library is loaded when the worker starts (vulkan-1.dll on Windows, libvulkan.so.1 on Linux), not linked:
// the build needs only the Khronos headers (no Vulkan SDK, no import library), and a computer without a Vulkan driver
// gets "no Vulkan driver" in the device list instead of a worker that cannot start.
#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>
#include <cstring>
#include <string>
#include <vector>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include "vk_spv.h"

// Every Vulkan function the engine calls. The global ones come from vkGetInstanceProcAddr(NULL), the rest from it with
// the instance; the loader's trampolines dispatch device functions, so one table serves every instance and device.
#define VK_GLOBAL_FNS(X) X(vkCreateInstance)
#define VK_INSTANCE_FNS(X) \
  X(vkDestroyInstance) X(vkEnumeratePhysicalDevices) X(vkGetPhysicalDeviceProperties) X(vkGetPhysicalDeviceProperties2) \
  X(vkGetPhysicalDeviceFeatures) X(vkGetPhysicalDeviceMemoryProperties) X(vkGetPhysicalDeviceQueueFamilyProperties) \
  X(vkEnumerateDeviceExtensionProperties) X(vkCreateDevice) X(vkGetDeviceQueue) X(vkDeviceWaitIdle) \
  X(vkCreateCommandPool) X(vkAllocateCommandBuffers) X(vkBeginCommandBuffer) X(vkEndCommandBuffer) X(vkResetCommandBuffer) \
  X(vkCreateFence) X(vkResetFences) X(vkWaitForFences) X(vkQueueSubmit) \
  X(vkCreateDescriptorSetLayout) X(vkCreatePipelineLayout) X(vkCreateDescriptorPool) X(vkAllocateDescriptorSets) \
  X(vkUpdateDescriptorSets) X(vkCreateShaderModule) X(vkDestroyShaderModule) X(vkCreateComputePipelines) \
  X(vkCreateBuffer) X(vkDestroyBuffer) X(vkGetBufferMemoryRequirements) X(vkAllocateMemory) X(vkFreeMemory) \
  X(vkBindBufferMemory) X(vkMapMemory) X(vkUnmapMemory) \
  X(vkCmdBindPipeline) X(vkCmdBindDescriptorSets) X(vkCmdPushConstants) X(vkCmdDispatch) X(vkCmdCopyBuffer) X(vkCmdPipelineBarrier)
#define VK_DECLARE_FN(f) static PFN_##f f = nullptr;
VK_GLOBAL_FNS(VK_DECLARE_FN)
VK_INSTANCE_FNS(VK_DECLARE_FN)
static PFN_vkGetInstanceProcAddr vk_gipa = nullptr;

// Opens the Vulkan loader once; false when the computer has none.
static bool vk_load_library() {
  static bool tried = false;
  if (tried) return vk_gipa != nullptr;
  tried = true;
#ifdef _WIN32
  HMODULE lib = LoadLibraryA("vulkan-1.dll");
  if (lib) vk_gipa = (PFN_vkGetInstanceProcAddr)(void*)GetProcAddress(lib, "vkGetInstanceProcAddr");
#else
  void* lib = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!lib) lib = dlopen("libvulkan.so", RTLD_NOW | RTLD_LOCAL);
  if (lib) vk_gipa = (PFN_vkGetInstanceProcAddr)dlsym(lib, "vkGetInstanceProcAddr");
#endif
  if (!vk_gipa) return false;
#define VK_LOAD_GLOBAL(f) f = (PFN_##f)vk_gipa(VK_NULL_HANDLE, #f);
  VK_GLOBAL_FNS(VK_LOAD_GLOBAL)
  return vkCreateInstance != nullptr;
}
// The instance functions, from the first instance; false if the driver lacks one (a Vulkan 1.0 loader has no
// vkGetPhysicalDeviceProperties2, for one).
static bool vk_load_instance(VkInstance i) {
  bool ok = true;
#define VK_LOAD_INSTANCE(f) if (!f) f = (PFN_##f)vk_gipa(i, #f); if (!f) ok = false;
  VK_INSTANCE_FNS(VK_LOAD_INSTANCE)
  return ok;
}

// Push constants: the layout of `pc` in native/vulkan/common.glsl (std430).
struct VkPush { u32 n, tid_base; u64 batch0; u32 nb, mode, pad0, pad1; fe bx, by; };
static_assert(sizeof(VkPush) == 96, "push constant layout must match common.glsl");
struct VkHits { u32 count, pad; HitRec rec[MAX_HITS]; CcRec cc; };   // binding 3 in common.glsl
struct VkDps { u32 count, pad; DpRec rec[KANG_MAX_DP]; };  // binding 8 in kangaroo.glsl
// Descriptor bindings: 0 SearchConsts, 1 sx, 2 sy, 3 hits (scan, difftest); 4 KangTab, 5 kx, 6 ky, 7 kd, 8 dps, 9 walk state,
// 10 loop slot (kangaroo).
static const uint32_t VK_BINDINGS = 11;

struct VkEngine {
  std::string err, name;
  bool integrated = false;
  u32 wg = 64;
  VkInstance inst = VK_NULL_HANDLE; VkPhysicalDevice pd = VK_NULL_HANDLE; VkDevice dev = VK_NULL_HANDLE;
  VkQueue q = VK_NULL_HANDLE; uint32_t qfam = 0;
  VkCommandPool pool = VK_NULL_HANDLE; VkCommandBuffer cb = VK_NULL_HANDLE; VkFence fence = VK_NULL_HANDLE;
  VkPhysicalDeviceProperties props{}; VkPhysicalDeviceMemoryProperties memp{};
  VkDescriptorSetLayout dsl = VK_NULL_HANDLE; VkPipelineLayout pl = VK_NULL_HANDLE;
  VkDescriptorPool dpool = VK_NULL_HANDLE; VkDescriptorSet ds = VK_NULL_HANDLE;
  VkPipeline p_init = VK_NULL_HANDLE, p_search = VK_NULL_HANDLE, p_diff = VK_NULL_HANDLE, p_kinit = VK_NULL_HANDLE, p_kstep = VK_NULL_HANDLE;
  struct Buf { VkBuffer b = VK_NULL_HANDLE; VkDeviceMemory m = VK_NULL_HANDLE; VkDeviceSize size = 0; void* map = nullptr; };
  Buf consts, sx, sy, hits;                 // scan
  Buf ktab, kx, ky, kd, kdps, kst, kslot;   // kangaroo
  u32 cap = 0, kcap = 0;

  bool fail(const std::string& what, VkResult r) { err = what + " failed (VkResult " + std::to_string((int)r) + ")"; return false; }
  bool fail(const std::string& what) { err = what; return false; }

  // ---------------------------------------------------------------- devices
  static VkInstance make_instance() {
    VkApplicationInfo ai{VK_STRUCTURE_TYPE_APPLICATION_INFO};
    ai.pApplicationName = "puzzlebox-vulkan"; ai.apiVersion = VK_API_VERSION_1_1;
    VkInstanceCreateInfo ci{VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO}; ci.pApplicationInfo = &ai;
    VkInstance i = VK_NULL_HANDLE;
    if (!vk_load_library() || vkCreateInstance(&ci, nullptr, &i) != VK_SUCCESS) return VK_NULL_HANDLE;
    if (!vk_load_instance(i)) {
      auto destroy = (PFN_vkDestroyInstance)vk_gipa(i, "vkDestroyInstance");
      if (destroy) destroy(i, nullptr);
      return VK_NULL_HANDLE;
    }
    return i;
  }
  // The devices this engine offers, in the driver's order: GPUs with 64-bit shader integers and a compute queue.
  // CPU devices (llvmpipe) only with PUZZLEBOX_VK_ALLOW_CPU=1, so the tests can run on a machine without a GPU.
  static std::vector<VkPhysicalDevice> usable(VkInstance inst) {
    std::vector<VkPhysicalDevice> out;
    uint32_t n = 0; if (vkEnumeratePhysicalDevices(inst, &n, nullptr) != VK_SUCCESS || !n) return out;
    std::vector<VkPhysicalDevice> all(n); vkEnumeratePhysicalDevices(inst, &n, all.data());
    const char* cpu = getenv("PUZZLEBOX_VK_ALLOW_CPU"); const bool allow_cpu = cpu && *cpu == '1';
    for (VkPhysicalDevice d : all) {
      VkPhysicalDeviceProperties p; vkGetPhysicalDeviceProperties(d, &p);
      VkPhysicalDeviceFeatures f; vkGetPhysicalDeviceFeatures(d, &f);
      if (!f.shaderInt64) continue;
      if (p.deviceType == VK_PHYSICAL_DEVICE_TYPE_CPU && !allow_cpu) continue;
      uint32_t nq = 0; vkGetPhysicalDeviceQueueFamilyProperties(d, &nq, nullptr);
      std::vector<VkQueueFamilyProperties> qf(nq); vkGetPhysicalDeviceQueueFamilyProperties(d, &nq, qf.data());
      bool compute = false; for (auto& x : qf) if (x.queueFlags & VK_QUEUE_COMPUTE_BIT) compute = true;
      if (compute) out.push_back(d);
    }
    return out;
  }

  bool init(int index) {
    inst = make_instance(); if (!inst) return fail("no Vulkan driver (vkCreateInstance)");
    std::vector<VkPhysicalDevice> ds_ = usable(inst);
    if (index < 0 || index >= (int)ds_.size()) return fail("no Vulkan GPU " + std::to_string(index) + " with 64-bit shader integers");
    pd = ds_[index];
    vkGetPhysicalDeviceProperties(pd, &props); vkGetPhysicalDeviceMemoryProperties(pd, &memp);
    name = props.deviceName; integrated = props.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU;
    uint32_t nq = 0; vkGetPhysicalDeviceQueueFamilyProperties(pd, &nq, nullptr);
    std::vector<VkQueueFamilyProperties> qf(nq); vkGetPhysicalDeviceQueueFamilyProperties(pd, &nq, qf.data());
    qfam = UINT32_MAX;
    for (uint32_t i = 0; i < nq; i++) if ((qf[i].queueFlags & VK_QUEUE_COMPUTE_BIT) && !(qf[i].queueFlags & VK_QUEUE_GRAPHICS_BIT)) { qfam = i; break; }   // a compute-only queue first
    if (qfam == UINT32_MAX) for (uint32_t i = 0; i < nq; i++) if (qf[i].queueFlags & VK_QUEUE_COMPUTE_BIT) { qfam = i; break; }
    float prio = 1.0f;
    VkDeviceQueueCreateInfo qi{VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO}; qi.queueFamilyIndex = qfam; qi.queueCount = 1; qi.pQueuePriorities = &prio;
    VkPhysicalDeviceFeatures feat{}; feat.shaderInt64 = VK_TRUE;
    VkDeviceCreateInfo di{VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO}; di.queueCreateInfoCount = 1; di.pQueueCreateInfos = &qi; di.pEnabledFeatures = &feat;
    VkResult r = vkCreateDevice(pd, &di, nullptr, &dev); if (r != VK_SUCCESS) return fail("vkCreateDevice", r);
    vkGetDeviceQueue(dev, qfam, 0, &q);
    VkCommandPoolCreateInfo pci{VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO}; pci.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT; pci.queueFamilyIndex = qfam;
    if ((r = vkCreateCommandPool(dev, &pci, nullptr, &pool)) != VK_SUCCESS) return fail("vkCreateCommandPool", r);
    VkCommandBufferAllocateInfo cai{VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO}; cai.commandPool = pool; cai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY; cai.commandBufferCount = 1;
    if ((r = vkAllocateCommandBuffers(dev, &cai, &cb)) != VK_SUCCESS) return fail("vkAllocateCommandBuffers", r);
    VkFenceCreateInfo fi{VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
    if ((r = vkCreateFence(dev, &fi, nullptr, &fence)) != VK_SUCCESS) return fail("vkCreateFence", r);

    // the storage buffers (VK_BINDINGS) and the push constants, shared by every pipeline; each shader uses its own bindings
    VkDescriptorSetLayoutBinding b[VK_BINDINGS];
    for (uint32_t i = 0; i < VK_BINDINGS; i++) b[i] = {i, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, nullptr};
    VkDescriptorSetLayoutCreateInfo dli{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO}; dli.bindingCount = VK_BINDINGS; dli.pBindings = b;
    if ((r = vkCreateDescriptorSetLayout(dev, &dli, nullptr, &dsl)) != VK_SUCCESS) return fail("vkCreateDescriptorSetLayout", r);
    VkPushConstantRange pcr{VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(VkPush)};
    VkPipelineLayoutCreateInfo pli{VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO}; pli.setLayoutCount = 1; pli.pSetLayouts = &dsl; pli.pushConstantRangeCount = 1; pli.pPushConstantRanges = &pcr;
    if ((r = vkCreatePipelineLayout(dev, &pli, nullptr, &pl)) != VK_SUCCESS) return fail("vkCreatePipelineLayout", r);
    VkDescriptorPoolSize ps{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, VK_BINDINGS};
    VkDescriptorPoolCreateInfo dpi{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO}; dpi.maxSets = 1; dpi.poolSizeCount = 1; dpi.pPoolSizes = &ps;
    if ((r = vkCreateDescriptorPool(dev, &dpi, nullptr, &dpool)) != VK_SUCCESS) return fail("vkCreateDescriptorPool", r);
    VkDescriptorSetAllocateInfo dai{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO}; dai.descriptorPool = dpool; dai.descriptorSetCount = 1; dai.pSetLayouts = &dsl;
    if ((r = vkAllocateDescriptorSets(dev, &dai, &ds)) != VK_SUCCESS) return fail("vkAllocateDescriptorSets", r);

    wg = std::min<u32>(64, props.limits.maxComputeWorkGroupSize[0]);
    if (!pipeline(vk_init_spv, sizeof(vk_init_spv), &p_init) || !pipeline(vk_search_spv, sizeof(vk_search_spv), &p_search) ||
        !pipeline(vk_difftest_spv, sizeof(vk_difftest_spv), &p_diff) || !pipeline(vk_kinit_spv, sizeof(vk_kinit_spv), &p_kinit) ||
        !pipeline(vk_kstep_spv, sizeof(vk_kstep_spv), &p_kstep)) return false;
    if (!make_buf(consts, sizeof(SearchConsts), true) || !make_buf(hits, sizeof(VkHits), true) ||
        !make_buf(ktab, sizeof(KangTab), true) || !make_buf(kdps, sizeof(VkDps), true)) return false;
    return true;
  }

  bool pipeline(const unsigned char* spv, size_t len, VkPipeline* out) {
    std::vector<uint32_t> code((len + 3) / 4); memcpy(code.data(), spv, len);   // SPIR-V must be 4-byte aligned
    VkShaderModuleCreateInfo mi{VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO}; mi.codeSize = len; mi.pCode = code.data();
    VkShaderModule m; VkResult r = vkCreateShaderModule(dev, &mi, nullptr, &m); if (r != VK_SUCCESS) return fail("vkCreateShaderModule", r);
    VkSpecializationMapEntry me{0, 0, sizeof(u32)};
    VkSpecializationInfo si{1, &me, sizeof(u32), &wg};
    VkComputePipelineCreateInfo ci{VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO};
    ci.stage = {VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, nullptr, 0, VK_SHADER_STAGE_COMPUTE_BIT, m, "main", &si};
    ci.layout = pl;
    r = vkCreateComputePipelines(dev, VK_NULL_HANDLE, 1, &ci, nullptr, out);
    vkDestroyShaderModule(dev, m, nullptr);
    return r == VK_SUCCESS ? true : fail("vkCreateComputePipelines", r);
  }

  // ---------------------------------------------------------------- buffers
  int mem_type(uint32_t bits, VkMemoryPropertyFlags want) const {
    for (uint32_t i = 0; i < memp.memoryTypeCount; i++) if ((bits & (1u << i)) && (memp.memoryTypes[i].propertyFlags & want) == want) return (int)i;
    return -1;
  }
  void free_buf(Buf& b) {
    if (b.map) vkUnmapMemory(dev, b.m);
    if (b.b) vkDestroyBuffer(dev, b.b, nullptr);
    if (b.m) vkFreeMemory(dev, b.m, nullptr);
    b = Buf{};
  }
  bool make_buf(Buf& b, VkDeviceSize size, bool host) {
    free_buf(b);
    VkBufferCreateInfo bi{VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO}; bi.size = size;
    bi.usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT;
    VkResult r = vkCreateBuffer(dev, &bi, nullptr, &b.b); if (r != VK_SUCCESS) return fail("vkCreateBuffer", r);
    VkMemoryRequirements mr; vkGetBufferMemoryRequirements(dev, b.b, &mr);
    const VkMemoryPropertyFlags HV = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT, DL = VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT;
    int t = host ? mem_type(mr.memoryTypeBits, HV | DL) : mem_type(mr.memoryTypeBits, DL);
    if (t < 0) t = host ? mem_type(mr.memoryTypeBits, HV) : mem_type(mr.memoryTypeBits, 0);
    if (t < 0) return fail("no suitable GPU memory");
    VkMemoryAllocateInfo ai{VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO}; ai.allocationSize = mr.size; ai.memoryTypeIndex = (uint32_t)t;
    r = vkAllocateMemory(dev, &ai, nullptr, &b.m);
    if (r != VK_SUCCESS && host) {   // the device-local host-visible heap can be small: fall back to plain host memory
      t = mem_type(mr.memoryTypeBits, HV); ai.memoryTypeIndex = (uint32_t)t;
      r = t < 0 ? VK_ERROR_OUT_OF_DEVICE_MEMORY : vkAllocateMemory(dev, &ai, nullptr, &b.m);
    }
    if (r != VK_SUCCESS) return fail("vkAllocateMemory (" + std::to_string((unsigned long long)size) + " bytes)", r);
    if ((r = vkBindBufferMemory(dev, b.b, b.m, 0)) != VK_SUCCESS) return fail("vkBindBufferMemory", r);
    if (host && (r = vkMapMemory(dev, b.m, 0, VK_WHOLE_SIZE, 0, &b.map)) != VK_SUCCESS) return fail("vkMapMemory", r);
    b.size = size;
    return true;
  }
  // point every binding that has a buffer at it (a shader only uses its own bindings, so the others may stay empty)
  void bind() {
    const Buf* bufs[VK_BINDINGS] = {&consts, &sx, &sy, &hits, &ktab, &kx, &ky, &kd, &kdps, &kst, &kslot};
    VkDescriptorBufferInfo bi[VK_BINDINGS]; VkWriteDescriptorSet w[VK_BINDINGS]; uint32_t n = 0;
    for (uint32_t i = 0; i < VK_BINDINGS; i++) {
      if (!bufs[i]->b) continue;
      bi[n] = {bufs[i]->b, 0, VK_WHOLE_SIZE};
      w[n] = {VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET}; w[n].dstSet = ds; w[n].dstBinding = i; w[n].descriptorCount = 1;
      w[n].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER; w[n].pBufferInfo = &bi[n]; n++;
    }
    vkUpdateDescriptorSets(dev, n, w, 0, nullptr);
  }
  // state for n threads; sy holds 2n entries so the differential test can return hashes after the y coordinates
  bool alloc(u32 n) {
    if (n <= cap) return true;
    vkDeviceWaitIdle(dev);
    if (!make_buf(sx, (VkDeviceSize)n * sizeof(fe), false) || !make_buf(sy, (VkDeviceSize)n * 2 * sizeof(fe), false)) return false;
    bind(); cap = n; return true;
  }

  // ---------------------------------------------------------------- submissions
  // Record with `rec`, submit, wait. The barrier makes the GPU's writes visible to the host before the fence signals.
  template <class F> bool run(F rec, float* ms = nullptr) {
    VkResult r;
    if ((r = vkResetFences(dev, 1, &fence)) != VK_SUCCESS) return fail("vkResetFences", r);
    vkResetCommandBuffer(cb, 0);
    VkCommandBufferBeginInfo bi{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO}; bi.flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT;
    vkBeginCommandBuffer(cb, &bi);
    rec(cb);
    VkMemoryBarrier mb{VK_STRUCTURE_TYPE_MEMORY_BARRIER}; mb.srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT; mb.dstAccessMask = VK_ACCESS_HOST_READ_BIT;
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &mb, 0, nullptr, 0, nullptr);
    if ((r = vkEndCommandBuffer(cb)) != VK_SUCCESS) return fail("vkEndCommandBuffer", r);
    VkSubmitInfo si{VK_STRUCTURE_TYPE_SUBMIT_INFO}; si.commandBufferCount = 1; si.pCommandBuffers = &cb;
    double t0 = now_s();
    if ((r = vkQueueSubmit(q, 1, &si, fence)) != VK_SUCCESS) return fail("vkQueueSubmit", r);
    if ((r = vkWaitForFences(dev, 1, &fence, VK_TRUE, 120ull * 1000000000ull)) != VK_SUCCESS) return fail(r == VK_TIMEOUT ? "GPU did not finish in 120 s" : "vkWaitForFences", r);
    if (ms) *ms = (float)((now_s() - t0) * 1000.0);
    return true;
  }
  bool dispatch(VkPipeline p, const VkPush& pc, u32 n, float* ms = nullptr) {
    const u32 groups = (n + wg - 1) / wg;
    if (groups > props.limits.maxComputeWorkGroupCount[0]) return fail("too many threads for one dispatch");
    return run([&](VkCommandBuffer c) {
      vkCmdBindPipeline(c, VK_PIPELINE_BIND_POINT_COMPUTE, p);
      vkCmdBindDescriptorSets(c, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, nullptr);
      vkCmdPushConstants(c, pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(VkPush), &pc);
      vkCmdDispatch(c, groups, 1, 1);
    }, ms);
  }
  // copy between a device buffer and host memory, through a temporary host-visible buffer
  bool transfer(Buf& dbuf, VkDeviceSize off, void* host, VkDeviceSize len, bool up) {
    Buf tmp; if (!make_buf(tmp, len, true)) return false;
    if (up) memcpy(tmp.map, host, len);
    VkBufferCopy rg{up ? 0 : off, up ? off : 0, len};
    bool ok = run([&](VkCommandBuffer c) { if (up) vkCmdCopyBuffer(c, tmp.b, dbuf.b, 1, &rg); else vkCmdCopyBuffer(c, dbuf.b, tmp.b, 1, &rg); });
    if (ok && !up) memcpy(host, tmp.map, len);
    free_buf(tmp); return ok;
  }

  // ---------------------------------------------------------------- the Backend operations
  bool set_consts(const SearchConsts& c) { memcpy(consts.map, &c, sizeof(c)); return true; }
  bool init_chunk(const aff& base, u32 n, u32 tid_base) {
    VkPush pc{}; pc.n = n; pc.tid_base = tid_base; pc.bx = base.x; pc.by = base.y;
    return dispatch(p_init, pc, n);
  }
  bool launch(u64 batch0, u32 nb, u32 n, u32 tid_base, float* ms, int mode) {
    if (mode != 0) return fail("vanity address search needs the CUDA engine (not in the Vulkan engine yet)");
    static_cast<VkHits*>(hits.map)->count = 0;
    static_cast<VkHits*>(hits.map)->cc = CcRec{0, 0, 0};   // the closest call restarts every launch
    VkPush pc{}; pc.n = n; pc.tid_base = tid_base; pc.batch0 = batch0; pc.nb = nb;
    return dispatch(p_search, pc, n, ms);
  }
  bool read_hits(std::vector<HitRec>& out, CcRec* cc = nullptr) {
    const VkHits* h = static_cast<const VkHits*>(hits.map);
    if (cc) *cc = h->cc;
    out.assign(h->rec, h->rec + std::min<u32>(h->count, MAX_HITS)); return true;
  }
  bool read_state(u32 tid, fe* x, fe* y) {
    return transfer(sx, (VkDeviceSize)tid * sizeof(fe), x, sizeof(fe), false) && transfer(sy, (VkDeviceSize)tid * sizeof(fe), y, sizeof(fe), false);
  }
  // GPU-vs-CPU: k*G and hash160 for every scalar. out_xy: 2 fe per item; out_h: 5 words + "is a point" per item.
  bool difftest(const std::vector<fe>& k, std::vector<fe>& ox, std::vector<fe>& oy, std::vector<fe>& oh) {
    const u32 n = (u32)k.size();
    if (!alloc(n)) return false;
    if (!transfer(sx, 0, (void*)k.data(), (VkDeviceSize)n * sizeof(fe), true)) return false;
    VkPush pc{}; pc.n = n;
    if (!dispatch(p_diff, pc, n)) return false;
    ox.resize(n); oy.resize(n); oh.resize(n);
    return transfer(sx, 0, ox.data(), (VkDeviceSize)n * sizeof(fe), false) && transfer(sy, 0, oy.data(), (VkDeviceSize)n * sizeof(fe), false) &&
           transfer(sy, (VkDeviceSize)n * sizeof(fe), oh.data(), (VkDeviceSize)n * sizeof(fe), false);
  }
  // ---------------------------------------------------------------- kangaroo (the same operations as the CUDA back end)
  bool kalloc(u32 n) {
    if (n > kcap) {
      vkDeviceWaitIdle(dev);
      if (!make_buf(kx, (VkDeviceSize)n * sizeof(fe), false) || !make_buf(ky, (VkDeviceSize)n * sizeof(fe), false) ||
          !make_buf(kd, (VkDeviceSize)n * 4 * sizeof(u64), false) || !make_buf(kst, (VkDeviceSize)n * sizeof(u32), false) ||
          !make_buf(kslot, (VkDeviceSize)n * sizeof(u64), false)) return false;
      kcap = n; bind();
    }
    return true;
  }
  bool kset_tab(const KangTab& c) { memcpy(ktab.map, &c, sizeof(c)); return true; }
  // distances for every kangaroo, and a fresh walk state
  bool kupload_d(const std::vector<u64>& d) {
    const size_t n = d.size() / 4;
    std::vector<u32> st(n, KS_INIT); std::vector<u64> sl(n, KSLOT_INIT);
    return transfer(kd, 0, (void*)d.data(), (VkDeviceSize)d.size() * sizeof(u64), true) &&
           transfer(kst, 0, st.data(), (VkDeviceSize)n * sizeof(u32), true) && transfer(kslot, 0, sl.data(), (VkDeviceSize)n * sizeof(u64), true);
  }
  bool kinit(u32 n) { VkPush pc{}; pc.n = n; return dispatch(p_kinit, pc, n); }
  bool kstep(u32 nthreads, u32 steps, float* ms) {
    static_cast<VkDps*>(kdps.map)->count = 0;
    VkPush pc{}; pc.n = nthreads; pc.nb = steps;
    return dispatch(p_kstep, pc, nthreads, ms);
  }
  bool kread_dps(std::vector<DpRec>& out, u32* total) {
    const VkDps* p = static_cast<const VkDps*>(kdps.map);
    *total = p->count; out.assign(p->rec, p->rec + std::min<u32>(p->count, KANG_MAX_DP)); return true;
  }
  bool kread(u32 g, fe* x, fe* y, u64 d[4], u32* st = nullptr, u64* slot = nullptr) {
    return transfer(kx, (VkDeviceSize)g * sizeof(fe), x, sizeof(fe), false) && transfer(ky, (VkDeviceSize)g * sizeof(fe), y, sizeof(fe), false) &&
           transfer(kd, (VkDeviceSize)g * 4 * sizeof(u64), d, 4 * sizeof(u64), false) &&
           (!st || transfer(kst, (VkDeviceSize)g * sizeof(u32), st, sizeof(u32), false)) &&
           (!slot || transfer(kslot, (VkDeviceSize)g * sizeof(u64), slot, sizeof(u64), false));
  }
  // a (re)seeded kangaroo: its point, distance and a fresh walk state
  bool kwrite(u32 g, const fe& x, const fe& y, const u64 d[4]) {
    u32 st = KS_INIT; u64 sl = KSLOT_INIT;
    return transfer(kx, (VkDeviceSize)g * sizeof(fe), (void*)&x, sizeof(fe), true) && transfer(ky, (VkDeviceSize)g * sizeof(fe), (void*)&y, sizeof(fe), true) &&
           transfer(kd, (VkDeviceSize)g * 4 * sizeof(u64), (void*)d, 4 * sizeof(u64), true) &&
           transfer(kst, (VkDeviceSize)g * sizeof(u32), &st, sizeof(u32), true) && transfer(kslot, (VkDeviceSize)g * sizeof(u64), &sl, sizeof(u64), true);
  }

  std::string extra() const {
    return "vk" + std::to_string(VK_API_VERSION_MAJOR(props.apiVersion)) + "." + std::to_string(VK_API_VERSION_MINOR(props.apiVersion)) +
           "-drv" + std::to_string(props.driverVersion);
  }
  // one JSON line per usable device (for --list-devices)
  // The device's PCI address as Linux writes it ("0000:64:00.0", the name under /sys/bus/pci/devices), when the driver
  // offers VK_EXT_pci_bus_info; "" otherwise. The app reads the GPU's temperature, load and power there (amdgpu hwmon).
  static std::string pci_address(VkPhysicalDevice d) {
    uint32_t n = 0; vkEnumerateDeviceExtensionProperties(d, nullptr, &n, nullptr);
    std::vector<VkExtensionProperties> ext(n); vkEnumerateDeviceExtensionProperties(d, nullptr, &n, ext.data());
    bool has = false; for (auto& e : ext) if (!strcmp(e.extensionName, VK_EXT_PCI_BUS_INFO_EXTENSION_NAME)) has = true;
    if (!has) return "";
    VkPhysicalDevicePCIBusInfoPropertiesEXT bus{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PCI_BUS_INFO_PROPERTIES_EXT};
    VkPhysicalDeviceProperties2 p2{VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2}; p2.pNext = &bus;
    vkGetPhysicalDeviceProperties2(d, &p2);
    char s[32]; snprintf(s, sizeof s, "%04x:%02x:%02x.%x", bus.pciDomain, bus.pciBus, bus.pciDevice, bus.pciFunction);
    return s;
  }
  static std::string list_json() {
    VkInstance i = make_instance();
    if (!i) return "{\"ev\":\"devices\",\"devices\":[],\"error\":\"no Vulkan driver\"}";
    std::string out = "{\"ev\":\"devices\",\"devices\":[";
    std::vector<VkPhysicalDevice> d = usable(i);
    for (size_t k = 0; k < d.size(); k++) {
      VkPhysicalDeviceProperties p; vkGetPhysicalDeviceProperties(d[k], &p);
      VkPhysicalDeviceMemoryProperties m; vkGetPhysicalDeviceMemoryProperties(d[k], &m);
      unsigned long long mem = 0; for (uint32_t h = 0; h < m.memoryHeapCount; h++) if (m.memoryHeaps[h].flags & VK_MEMORY_HEAP_DEVICE_LOCAL_BIT) mem = std::max<unsigned long long>(mem, m.memoryHeaps[h].size >> 20);
      char item[512];
      const std::string pci = pci_address(d[k]);
      snprintf(item, sizeof item, "%s{\"index\":%zu,\"name\":\"%s\",\"memMB\":%llu,\"sm\":0,\"pci\":\"%s\",\"integrated\":%s,\"vendor\":\"%04x\"}",
               k ? "," : "", k, jesc(p.deviceName).c_str(), mem, pci.c_str(), p.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ? "true" : "false", p.vendorID);
      out += item;
    }
    vkDestroyInstance(i, nullptr);
    return out + "]}";
  }
};
