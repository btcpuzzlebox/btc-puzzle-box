# Native worker build.
#   make            GPU worker  -> build/puzzlebox-cuda   (needs the CUDA toolkit: nvcc)
#   make cpu        CPU worker -> build/puzzlebox-cpu (no GPU/CUDA needed; the tests' worker, and the release's: the processor as a search
#                   device, --cpu-threads N. Portable x86-64: -O2 and no -march, so it runs on any 64-bit PC;
#                   SHA-NI and MULX/ADX are picked from cpuid at start-up, --no-accel or PUZZLEBOX_CPU_PORTABLE=1 turns them off)
#   make vulkan     Vulkan worker for AMD and Intel GPUs -> build/puzzlebox-vulkan (needs glslang-tools, spirv-tools and
#                   libvulkan-dev; the shaders in vulkan/ are compiled to SPIR-V and embedded in the binary)
#   make vktest     on every Vulkan GPU: the GPU-vs-CPU differential test, then the self-test (VKALLOW_CPU=1 adds llvmpipe)
#   make test       unit tests (the vectors on the fast CPU paths, then on the portable ones, and the two against each other) +
#                   protocol tests against the CPU worker (no GPU needed)
#   make gputest    GPU field arithmetic (multiply, square, safegcd inverse, ...) against the CPU code, and the closest call
#                   (worker --cctest: GPU record against the CPU, with and without KP_CLOSEST) (needs nvcc and a GPU)
#   make info       compile the GPU worker with register/spill statistics
#   make sanitize   the CUDA kernels under NVIDIA Compute Sanitizer (memcheck, racecheck, synccheck, initcheck; tests/sanitize.sh):
#                   fails on any error or leak. Built with -lineinfo for this machine's GPU only (or ARCH=NN); SANBENCH=20 seconds
#                   of the #71 scan under memcheck (0 skips it); COMPUTE_SANITIZER=path picks another sanitizer version
# Variables:  HALF=256 (batch half-size: 256 measured ~3.5% faster than 128 on an RTX 4050, alternating runs; try 128 or 512)
#             ARCHS="75 86 89" (GPU generations built in: RTX 20, RTX 30, RTX 40; newer cards run the compute_75 PTX through
#             the driver's compiler, slower to start the first time)   ARCH=89 (one generation only: a faster local build)
#             CCBIN=g++-14 (host compiler, if nvcc rejects your default gcc as too new)   REGS=N (-maxrregcount)
#             EARLY_REJECT=0 FUSED_INV=0 (build the #71 scan without one of its speedups, for an A/B
#             --bench; each is on unless given as 0, see src/kernels.h)   CLOSEST=0 (CUDA/CPU: no closest call, the scan
#             hashes with the word-2 early stop again; the worker's ready message says "closest":false)
#             SHA_NI=0 MULX=0 (CPU build: leave out the SHA-NI or the MULX/ADX path, for an A/B --bench)
# A change of any of these rebuilds (build/flags.*), so a tuning run never compares a binary with itself.
NVCC  ?= nvcc
HALF  ?= 256
ARCHS ?= 75 86 89
PTX   ?= 75
ifneq ($(ARCH),)
GENCODE = -gencode arch=compute_$(ARCH),code=sm_$(ARCH) -gencode arch=compute_$(ARCH),code=compute_$(ARCH)
else
GENCODE = $(foreach a,$(ARCHS),-gencode arch=compute_$(a),code=sm_$(a)) -gencode arch=compute_$(PTX),code=compute_$(PTX)
endif
# the scan's A/B switches (and the closest-call switch), passed only when given (unset: the source's default, on); anything but 0 or 1 is an error,
# so a stray FUSED_INV=no in the environment cannot quietly build the slower scan
ABDEFS = $(foreach v,EARLY_REJECT FUSED_INV CLOSEST,$(if $($(v)),$(if $(filter 0 1,$($(v))),-DKP_$(v)=$($(v)),$(error $(v)=$($(v)): give 0 or 1))))
NVFLAGS = -O3 -std=c++17 -DBATCH_HALF=$(HALF) $(ABDEFS) $(GENCODE) \
          $(if $(CCBIN),-ccbin $(CCBIN)) $(if $(REGS),-maxrregcount=$(REGS)) -Xcompiler -pthread
# U128=struct: use the Windows 128-bit type (src/u128.h) in a Linux build, to test it with the whole suite
U128DEF = $(if $(filter struct,$(U128)),-DPUZZLEBOX_U128_STRUCT)
# CPU build only: SHA_NI=0 / MULX=0 leave out the SHA-NI or MULX/ADX path (build/puzzlebox-cpu then never picks it), for an A/B --bench
CPUDEFS = $(foreach v,SHA_NI MULX,$(if $($(v)),$(if $(filter 0 1,$($(v))),-DKP_$(v)=$($(v)),$(error $(v)=$($(v)): give 0 or 1))))
CPUFLAGS = -O2 -std=c++17 -DPUZZLEBOX_CPU -DBATCH_HALF=$(HALF) $(ABDEFS) $(CPUDEFS) -pthread -w -x c++ $(U128DEF)
SRC = src/worker.cu src/kernels.h src/kangaroo.h src/fe.h src/dfa.h src/kat.h src/vkat.h src/lowkat.h src/bkat.h src/dkat.h
# sanitize: this machine's GPU generation (nvidia-smi), unless ARCH is given; -lineinfo puts file:line in the reports
SANARCH = $(or $(ARCH),$(shell nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -1 | tr -d '. '))
SANFLAGS = -O3 -std=c++17 -lineinfo -DBATCH_HALF=$(HALF) $(ABDEFS) -gencode arch=compute_$(SANARCH),code=sm_$(SANARCH) \
           $(if $(CCBIN),-ccbin $(CCBIN)) $(if $(REGS),-maxrregcount=$(REGS)) -Xcompiler -pthread
# Vulkan: its own batch half-size (128 measured fastest on a Radeon 780M and an RTX 4050 through Vulkan, against 64 and 256)
VKHALF ?= 128
VKFLAGS = -O2 -std=c++17 -DPUZZLEBOX_VULKAN -DBATCH_HALF=$(VKHALF) -pthread -w -x c++ -Ibuild $(U128DEF)
GLSLFLAGS = -V --target-env vulkan1.1 -DBATCH_HALF=$(VKHALF) -Ivulkan
VKSHADERS = build/vk_init.spv build/vk_search.spv build/vk_difftest.spv build/vk_kinit.spv build/vk_kstep.spv

all: build/puzzlebox-cuda
# the exact compiler command, rewritten only when it changes: the binaries depend on it
build/flags.cuda: FORCE
	@mkdir -p build
	@echo '$(NVCC) $(NVFLAGS)' | cmp -s - $@ || echo '$(NVCC) $(NVFLAGS)' > $@
build/flags.sanitize: FORCE
	@mkdir -p build
	@echo '$(NVCC) $(SANFLAGS)' | cmp -s - $@ || echo '$(NVCC) $(SANFLAGS)' > $@
build/flags.vulkan: FORCE
	@mkdir -p build
	@echo 'g++ $(VKFLAGS) glslang $(GLSLFLAGS)' | cmp -s - $@ || echo 'g++ $(VKFLAGS) glslang $(GLSLFLAGS)' > $@
build/flags.cpu: FORCE
	@mkdir -p build
	@echo 'g++ $(CPUFLAGS)' | cmp -s - $@ || echo 'g++ $(CPUFLAGS)' > $@
build/puzzlebox-cuda: $(SRC) Makefile build/flags.cuda
	$(NVCC) $(NVFLAGS) -o $@ src/worker.cu
info: $(SRC) Makefile build/flags.cuda
	$(NVCC) $(NVFLAGS) -Xptxas -v -o build/puzzlebox-cuda src/worker.cu
cpu: build/puzzlebox-cpu
build/puzzlebox-cpu: $(SRC) Makefile build/flags.cpu
	g++ $(CPUFLAGS) -o $@ src/worker.cu
vulkan: build/puzzlebox-vulkan
build/vk_%.spv: vulkan/%.comp vulkan/fe.glsl vulkan/common.glsl vulkan/kangaroo.glsl build/flags.vulkan
	glslangValidator $(GLSLFLAGS) -o $@ $<
	spirv-val --target-env vulkan1.1 $@
build/vk_spv.h: $(VKSHADERS)
	cd build && xxd -i vk_init.spv > vk_spv.h && xxd -i vk_search.spv >> vk_spv.h && xxd -i vk_difftest.spv >> vk_spv.h && \
	  xxd -i vk_kinit.spv >> vk_spv.h && xxd -i vk_kstep.spv >> vk_spv.h
build/puzzlebox-vulkan: $(SRC) src/vk_backend.h Makefile build/flags.vulkan build/vk_spv.h
	g++ $(VKFLAGS) -o $@ src/worker.cu -ldl
vktest: vulkan
	tests/vktest.sh build/puzzlebox-vulkan
test: cpu
	cd tests && g++ -O2 -std=c++17 -w -o u128_test u128_test.cpp && ./u128_test
	cd tests && python3 gen_vectors.py vectors.txt && g++ -O2 -std=c++17 -w $(U128DEF) -o unit_test unit_test.cpp && ./unit_test vectors.txt && ./unit_test vectors.txt --no-accel
	cd tests && python3 protocol_test.py ../build/puzzlebox-cpu
	g++ $(filter-out -DKP_%,$(CPUFLAGS)) -DKP_EARLY_REJECT=0 -DKP_FUSED_INV=0 -o build/puzzlebox-cpu-ab0 src/worker.cu
	build/puzzlebox-cpu-ab0 --selftest-only --threads 8 --chunk-batches 2 | grep -q '"ev":"ready"' && echo "PASS self-test with EARLY_REJECT=0 FUSED_INV=0"
	build/puzzlebox-cpu --cctest | grep -q '"ok":true' && echo "PASS closest call (CPU engine)"
	g++ $(filter-out -DKP_%,$(CPUFLAGS)) -DKP_CLOSEST=0 -o build/puzzlebox-cpu-cc0 src/worker.cu
	build/puzzlebox-cpu-cc0 --cctest | grep -q '"closest":false.*"ok":true' && echo "PASS no closest call reported with CLOSEST=0 (CPU engine)"
gputest: tests/gpu_fe_test.cu src/fe.h src/u128.h Makefile build/flags.cuda build/puzzlebox-cuda
	$(NVCC) $(NVFLAGS) -o build/gpu_fe_test tests/gpu_fe_test.cu && build/gpu_fe_test
	build/puzzlebox-cuda --cctest | tee build/cctest.out && grep -q '"ok":true' build/cctest.out
	$(NVCC) $(filter-out -DKP_CLOSEST=%,$(NVFLAGS)) -DKP_CLOSEST=0 -o build/puzzlebox-cuda-cc0 src/worker.cu
	build/puzzlebox-cuda-cc0 --cctest | tee build/cctest0.out && grep -q '"closest":false.*"ok":true' build/cctest0.out
sanitize: build/sanitize/puzzlebox-cuda build/sanitize/gpu_fe_test
	tests/sanitize.sh build/sanitize
build/sanitize/puzzlebox-cuda: $(SRC) Makefile build/flags.sanitize
	@test -n "$(SANARCH)" || { echo "make sanitize: no NVIDIA GPU found (nvidia-smi); give ARCH=NN"; exit 1; }
	@mkdir -p build/sanitize
	$(NVCC) $(SANFLAGS) -o $@ src/worker.cu
build/sanitize/gpu_fe_test: tests/gpu_fe_test.cu src/fe.h src/u128.h Makefile build/flags.sanitize
	@mkdir -p build/sanitize
	$(NVCC) $(SANFLAGS) -o $@ tests/gpu_fe_test.cu
clean:
	rm -rf build tests/unit_test tests/u128_test tests/vectors.txt tests/worker_cpu
.PHONY: all info cpu vulkan vktest test gputest sanitize clean FORCE
FORCE:
