#!/usr/bin/env bash
# The Vulkan engine on every Vulkan GPU it lists: the GPU-vs-CPU differential test (k*G and hash160 for 4096 scalars),
# then the worker's self-test (known answers of the puzzle scan). VKALLOW_CPU=1 also runs them on llvmpipe (a Vulkan
# driver on the CPU), which is how CI tests the shaders without a GPU.
set -euo pipefail
bin="${1:-build/puzzlebox-vulkan}"
if [ "${VKALLOW_CPU:-0}" = 1 ]; then export PUZZLEBOX_VK_ALLOW_CPU=1; fi
list="$("$bin" --list-devices)"
echo "$list"
n="$(printf '%s' "$list" | python3 -c 'import json, sys; print(len(json.load(sys.stdin)["devices"]))')"
if [ "$n" = 0 ]; then echo "no Vulkan device to test"; exit 1; fi
for d in $(seq 0 $((n - 1))); do
  "$bin" --device "$d" --difftest "${VKDIFF_N:-4096}"
  "$bin" --device "$d" --kangtest "${VKKANG_LAUNCHES:-4}"
  "$bin" --device "$d" --selftest-only
  cc="$("$bin" --device "$d" --cctest)"; echo "$cc"; echo "$cc" | grep -q '"ok":true'   # the closest call, GPU against CPU
done
