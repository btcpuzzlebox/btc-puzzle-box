# Native CUDA engine

The tray app can search with a native CUDA worker (`native/`) instead of WebGPU. Everything else is
unchanged: the same page, the same payout handling, the same hit verification and the same claim
pipeline (UTXO refresh, Shield/Slipstream, Nostr relay, queue). Only the search engine behind the
`SearchCoordinator` seam is swapped.

```
Electron main (tray, hidden window)
 ├─ electron/native.js      spawns + supervises the worker, resumes the search after a crash
 ├─ electron/native-glue.js IPC with sender checks; writes a private safety copy of any key found
 ├─ page (app/)             NativeCoordinator -> window.puzzleboxNative -> IPC     (claim logic lives here)
 └─ native/build/puzzlebox-cuda   line protocol on stdin/stdout, CUDA kernels
```

## Build (Ubuntu 26.04, NVIDIA driver already installed)

```bash
sudo apt install build-essential nvidia-cuda-toolkit      # or NVIDIA's own toolkit from developer.nvidia.com
make -C native                                            # builds native/build/puzzlebox-cuda for your GPU
#   if nvcc rejects your default gcc as too new:  make -C native CCBIN=g++-14
./native/build/puzzlebox-cuda --selftest-only              # must print {"ev":"ready", ... "selftest":"12 known-answer cases + negative control"}
./native/build/puzzlebox-cuda --bench 20                   # prints progress lines; "rate" is keys per second
```

Then `npm install`, `node node_modules/electron/install.js` (if the Electron binary was not downloaded), and
`npm start` for a trial or `npm run dist:deb` for the package (it builds the worker first and ships it inside).

Engine choice: Options tab > Engine (Auto = native when the binary exists; falls back to WebGPU for one launch
if the native engine fails). Environment overrides: `PUZZLEBOX_ENGINE=native|webgpu|auto`,
`PUZZLEBOX_NATIVE_BIN=/path/to/worker` (e.g. `native/build/puzzlebox-cpu` to try the whole app without a GPU),
`PUZZLEBOX_NATIVE_ARGS="--blocks-per-sm 6 --target-ms 60"`.

## Tuning (this is where your measurements matter)

Run `--bench 20` for each setting and compare the `rate`:

| Knob | How | Notes |
|------|-----|-------|
| Batch size | `make -C native HALF=64` (also 192) | keys per batch = 2*HALF+1; one inversion is shared per batch, but per-thread memory grows |
| Resident threads | `--blocks-per-sm N` | default = what the occupancy calculator says |
| Registers | `make -C native REGS=128` (also 160, 192) | `make -C native info` prints register/spill counts |
| Launch length | `--target-ms 40..150` | shorter = more responsive stop, easier on a GPU that also draws your desktop |
| Power | laptop performance mode, charger | a 35 W cap dominates everything else |

### Scan speed-ups measured (RTX 4050 laptop, 2026-12-08)

Each change against the build with everything on: 6 or more alternating pairs of `--bench 30` on an otherwise idle
GPU, after a discarded warm-up, comparing the mean rate of each run's second half. Kept only with a median gain of
about 0.5% or more and most pairs won. The kept ones can be switched off for a new A/B (`make EARLY_REJECT=0`,
`make FUSED_INV=0`; see `src/kernels.h`).

| Change | Result | |
|--------|--------|--|
| Fused inversion: the batch inversion's backward walk and the key loop are one pass, so A is written once and read once (102 → 120 registers, same occupancy) | +1.6% median, 6 of 6 pairs | kept |
| Early reject: the hash compare stops at RIPEMD-160 output word 2, 3 left and 4 right steps early (`hash160_pub_match`) | +0.47% median, 7 of 9 clean pairs (pairs whose clock dropped thrown out) | kept (just under the line, kept by choice: it only removes work) |
| Both, against neither (about 668 → 686 M keys/s) | +2.6% median, 6 of 6 pairs | |
| L1 carveout: `cudaFuncAttributePreferredSharedMemoryCarveout = 0` on the scan kernel | −0.1% median, 2 of 6 pairs | dropped: A is far larger than L1 |
| Early reject in the Vulkan engine | RTX 4050: +0.15% median; Radeon 780M: **−17%** | dropped: not in `vulkan/` |
| Closest call on CUDA (`KP_CLOSEST`, 2026-12-09): MODE 0 hashes every key fully, giving up the word-2 early stop, then a prefix test against `cc_min` and an `atomicMax` on the rare key that passes it | **−0.66% median** (0.50 to 0.82%), 8 of 8 pairs slower; about 341.5 against 343.6 M keys/s | kept: under the 1% line, so `KP_CLOSEST` stays 1 (`make CLOSEST=0` builds without it) |

The closest-call pairs: 8 alternating `--bench 30` pairs of `build/puzzlebox-cuda` and a `CLOSEST=0` build (same flags
otherwise), each run followed by 5 s of rest, the SM clock and throttle reasons logged once a second. The clock stayed
between 1965 and 2100 MHz in every run and the only throttle reason was the power cap (0x4, normal on this laptop), so no
pair was thrown out. The cost is the work the early reject skipped (the last 3 left and 4 right RIPEMD-160 steps and the
final adds, for the 2^32-1 of 2^32 keys it stopped at word 2), not the atomics: they fire for about one key in 2^24 at the
start of a session and ever more rarely after. Vulkan never had the early reject, so it has the closest call for free.

Not worth trying again: a PTX field multiply (RCKangaroo's: +0.3%, noise; an earlier generic one: −7%), and a hand-written
hash160 (nvcc's is already at the instruction count of a minimal one). Shared memory cannot hold A (about 6 field elements
per thread at full occupancy), and recomputing A from checkpoints costs more field multiplies than it saves.

## What was verified, and how

Verified here, on the CPU, with the **same source files** the GPU compiles (`fe.h`, `kernels.h`, `worker.cu`):
- field arithmetic, inversion, point multiplication, SHA-256, RIPEMD-160 and full hash160 against an
  independent pure-Python implementation: 25,708 vectors, including crafted overflow / `>= p` cases;
- the search algorithm end to end: keys generated by the Python reference are planted at chosen
  (thread, offset) positions, including the highest thread ids, batch boundaries, both the plus and minus
  sides, and across launches; the engine must find exactly that key and nothing else;
- mutation testing of those tests: all 33 injected bugs make the tests fail, including 3 in the A/B baseline (`make EARLY_REJECT=0 FUSED_INV=0`)
  (`npm run test:mutation`);
- the worker protocol, crash/restart/resume, the IPC glue and the real `electron/main.js` (against a fake
  `electron` module). `npm test` runs all of it in about 30 seconds without a GPU.

**Not verified (no CUDA toolkit or GPU in the build environment):**
- that the CUDA build compiles with your nvcc/gcc combination (paste any error and it can be fixed);
- GPU speed. Nothing here claims a keys/s figure; measure with `--bench`;
- Electron itself (window, tray, hidden-window behaviour), which was only exercised through the fake module.

## Safety design

- **Self-test on every worker start** with known-answer keys from the Python reference. Failure means the
  worker refuses to run (`fatal`), and the app falls back to WebGPU rather than searching blind.
- **Per-chunk spot check**: after every chunk initialisation three threads' start points are recomputed on
  the CPU and compared, so a silent GPU error cannot turn into silently missed keys.
- **Two independent verifications of every hit**: the worker re-derives the hash160 on the CPU, then the page
  re-derives the address with its own JS code (`secp.js`, `ripemd160.js`) and checks the range.
- **Safety copy**: the moment the worker reports a hit, the main process writes it to
  `~/.config/BTC Puzzle Box/FOUND-KEY-<time>.txt` (mode 0600, never overwritten), before the page does anything.
- The worker exits when the app does (stdin closing is treated as quit), so it never keeps the GPU busy
  as an orphan.

## Limits

- Range start must be at least 2^16: the batch table only holds multiples up to 257·G, so any centre key above that can never make a divisor zero, and the offset-table additions use complete point addition (equal and opposite points are exact). Keys just above 2^16 are part of the start-up self-test. (Earlier builds demanded 2^50; test targets between 2^16 and 2^50 now work.)
- A `stop` produces exactly one `stopped` event, and replacing a running search with a new `start` reports the old one as `superseded` (the app ignores that), so a late event can no longer end the search that just began.
- NVIDIA only. Chunks are picked uniformly at random, as before, with no coordination between machines.
- The field arithmetic is portable C++ with `unsigned __int128`, chosen so it could be verified on the CPU.
  Hand-written PTX carry chains for the multiply are the obvious next optimisation; add them only after
  `--bench` gives a baseline, and let the same tests judge them.

## Vulkan engine (AMD and Intel GPUs)

`make -C native vulkan` builds `native/build/puzzlebox-vulkan` from the same `worker.cu` (`-DPUZZLEBOX_VULKAN`, the
back end in `src/vk_backend.h`) and the GLSL port of the kernels in `native/vulkan/`, compiled to SPIR-V and embedded
(needs `glslang-tools spirv-tools libvulkan-dev`). It speaks the same line protocol and runs the puzzle scan and the
kangaroo walk; vanity commands are refused (CUDA only). `make -C native vktest` runs, on every Vulkan GPU, the
GPU-vs-CPU differential test (`--difftest`: k*G and hash160), the kangaroo check (`--kangtest`: every distinguished
point and a spread of kangaroos against the CPU) and the self-test; `VKALLOW_CPU=1` adds llvmpipe.

The app looks for both workers (`npm run build:native` builds both and the Linux packages ship both) and merges their
device lists (`discoverDevices` in `electron/engine-pool.js`): CUDA's GPUs first, so their indices and saved settings
are unchanged, then the Vulkan GPUs CUDA does not have (NVIDIA ones only when CUDA lists none). Saved settings of a
Vulkan GPU live under `vulkan-<n>`. An integrated GPU starts switched off when there is a discrete one. A vanity search
runs on the CUDA GPUs only; with no CUDA GPU it says it needs an NVIDIA GPU. `PUZZLEBOX_NATIVE_BIN` names one worker
to use alone (a file name containing "vulkan" is taken as the Vulkan worker). On Windows both workers are built by CI (`.github/workflows/windows-worker.yml`).

## Several GPUs

The app runs one worker per enabled GPU (`electron/engine-pool.js`); to the rest of the app the pool looks like a single
engine. At start it asks the worker for the devices (`puzzlebox-cuda --list-devices`, one JSON line with index, name,
memory and PCI bus id).

- Puzzle search: every enabled GPU searches the whole range on its own random chunks (each worker already samples at
  random, so nothing needs splitting). Progress and speed are summed; the first hit stops the other GPUs.
- Vanity search: every enabled GPU searches; the pool stops them all once the requested number of keys is found.
- A GPU that fails for good (self-test, driver) is taken out and the others carry on.
- The CPU is one more device in the pool, listed first in the GPU panel: `puzzlebox-cpu`, the portable x86-64 CPU build
  (`make -C native cpu`, `-O2`, no `-march`), runs `--cpu-threads N` OS threads (default: logical cores less one, at least
  one). Its loops over "GPU threads" are cut into contiguous slices, one per thread, and their hits, closest call and
  distinguished points are merged in slice order, so the result is the same whatever N is. `--list-devices` on it gives
  the processor's model name (`/proc/cpuinfo`, or the registry on Windows), `cores`, `"vendor":"cpu"` and `"cpu":true`.
  The pool gives it the reserved index -1 and the settings key `cpu` (GPU indices and saved GPU settings do not change);
  it is off by default beside a GPU and on when it is the only device. It takes part in puzzle scans and kangaroo searches,
  sits out the vanity search, follows load, Smooth mode and the battery and hours holds, and has no temperature, so no
  heat hold. A hit it finds gets the same re-check as a GPU hit. `PUZZLEBOX_NATIVE_BIN` naming a worker whose file name
  contains "cpu" uses it alone.
- The GPU panel on the puzzle page shows each GPU's speed, keys checked and temperature, load and power (matched by PCI
  bus id): from `nvidia-smi` for NVIDIA GPUs, and on Linux from the amdgpu driver's files for AMD GPUs on the Vulkan
  worker (`/sys/bus/pci/devices/<pci>/hwmon`, `gpu_busy_percent`; `--list-devices` gives each Vulkan GPU's PCI address).
  An integrated GPU shows no power: the driver reports the whole processor's. The temperature limit uses the same
  readings, so it works on AMD GPUs too; Intel GPUs have no reading yet and are never paused for heat. Each GPU can be switched off or on and given its own GPU load, also mid-search;
  "Default" follows the default GPU load in the Options tab. At least one GPU stays on. Settings are kept in `config.json`
  under `gpus`.
- The battery and heat guard (`electron/power-guard.js`) holds a GPU through `EnginePool.setHolds`. A puzzle scan or
  vanity search on that GPU is stopped and started again (it samples at random, so nothing is lost). A kangaroo search
  is paused in place instead (`pause` / `resume` on the worker's stdin): the herd stays in GPU memory and the worker
  reports `kpaused`, then `kprogress` with `"paused":true` (its speed is the average over the last 15 s, pauses
  included, so it falls while paused), then `kresumed`. Stopping it would throw the
  herd away, and with it every walk since its last distinguished point; on a big puzzle that is nearly all of them,
  because a merge of two walks is only seen once both reach the next distinguished point (about 2^dp jumps later).
