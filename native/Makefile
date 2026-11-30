# Native worker build.
#   make            GPU worker  -> build/krackpot-cuda   (needs the CUDA toolkit: nvcc)
#   make cpu        CPU reference worker -> build/krackpot-cpu (no GPU/CUDA needed; for tests)
#   make test       unit tests + protocol tests against the CPU worker (no GPU needed)
#   make info       compile the GPU worker with register/spill statistics
# Variables:  HALF=256 (batch half-size: 256 measured ~3.5% faster than 128 on an RTX 4050, alternating runs; try 128 or 512)   ARCH=89 (auto-detected from nvidia-smi)
#             CCBIN=g++-14 (host compiler, if nvcc rejects your default gcc as too new)   REGS=N (-maxrregcount)
NVCC  ?= nvcc
HALF  ?= 256
ARCH  ?= $(shell nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | head -1 | tr -d '. \r')
ifeq ($(ARCH),)
ARCH = 89
endif
NVFLAGS = -O3 -std=c++17 -DBATCH_HALF=$(HALF) \
          -gencode arch=compute_$(ARCH),code=sm_$(ARCH) -gencode arch=compute_$(ARCH),code=compute_$(ARCH) \
          $(if $(CCBIN),-ccbin $(CCBIN)) $(if $(REGS),-maxrregcount=$(REGS)) -Xcompiler -pthread
SRC = src/worker.cu src/kernels.h src/kangaroo.h src/fe.h src/kat.h src/vkat.h src/lowkat.h src/bkat.h

all: build/krackpot-cuda
build/krackpot-cuda: $(SRC)
	@mkdir -p build
	$(NVCC) $(NVFLAGS) -o $@ src/worker.cu
info: $(SRC)
	@mkdir -p build
	$(NVCC) $(NVFLAGS) -Xptxas -v -o build/krackpot-cuda src/worker.cu
cpu: build/krackpot-cpu
build/krackpot-cpu: $(SRC)
	@mkdir -p build
	g++ -O2 -std=c++17 -DKRACKPOT_CPU -DBATCH_HALF=$(HALF) -pthread -w -x c++ -o $@ src/worker.cu
test: cpu
	cd tests && python3 gen_vectors.py vectors.txt && g++ -O2 -std=c++17 -w -o unit_test unit_test.cpp && ./unit_test vectors.txt
	cd tests && python3 protocol_test.py ../build/krackpot-cpu
clean:
	rm -rf build tests/unit_test tests/vectors.txt tests/worker_cpu
.PHONY: all info cpu test clean
