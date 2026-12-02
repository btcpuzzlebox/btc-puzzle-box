#!/usr/bin/env bash
# The CUDA kernels under NVIDIA Compute Sanitizer (make sanitize). Every run must end with zero errors, or this fails:
#   memcheck (+ leak check)  the field-arithmetic test, the self-test (k_init, k_search modes 0-3), the kangaroo test
#                            (k_kinit, k_kstep), then SANBENCH seconds of the real #71 scan at production size (--bench)
#   racecheck, synccheck     the kangaroo test: k_kstep is the only kernel with shared memory and a barrier
#   initcheck                all three tests (global memory)
# Usage: tests/sanitize.sh <dir holding puzzlebox-cuda and gpu_fe_test built with -lineinfo>. Logs: <dir>/*.log
set -uo pipefail
dir="${1:-build/sanitize}"
cs="${COMPUTE_SANITIZER:-compute-sanitizer}"
bench="${SANBENCH:-20}"
w="$dir/puzzlebox-cuda"
kang=(--kangtest 2 --seed 1 --threads 1024)
"$cs" --version | tail -1
fails=0
run() {   # run <name> <sanitizer options...> -- <program and arguments...>
  local name="$1"; shift
  local opts=(); while [ "$1" != -- ]; do opts+=("$1"); shift; done; shift
  local log="$dir/$name.log" t0=$SECONDS
  "$cs" --error-exitcode 1 --print-limit 20 "${opts[@]}" "$@" </dev/null >"$log" 2>&1
  local rc=$?
  local summary; summary="$(grep -E '^========= (ERROR|RACECHECK) SUMMARY' "$log" | tail -1 | sed 's/^========= //')"
  if [ "$rc" = 0 ]; then
    printf '  ok    %-16s %4ss  %s\n' "$name" $((SECONDS - t0)) "$summary"
  else
    printf '  FAIL  %-16s %4ss  exit %s  %s  (see %s)\n' "$name" $((SECONDS - t0)) "$rc" "${summary:-no summary}" "$log"
    fails=$((fails + 1))
  fi
}
run memcheck-fe     --tool memcheck --leak-check full -- "$dir/gpu_fe_test" 1
run memcheck-self   --tool memcheck --leak-check full -- "$w" --selftest-only
run memcheck-kang   --tool memcheck --leak-check full -- "$w" "${kang[@]}"
run racecheck-kang  --tool racecheck --racecheck-detect-level info -- "$w" "${kang[@]}"
run synccheck-kang  --tool synccheck -- "$w" "${kang[@]}"
run initcheck-fe    --tool initcheck -- "$dir/gpu_fe_test" 1
run initcheck-self  --tool initcheck -- "$w" --selftest-only
run initcheck-kang  --tool initcheck -- "$w" "${kang[@]}"
if [ "$bench" -gt 0 ]; then
  run memcheck-71     --tool memcheck --padding 256 --leak-check full -- "$w" --bench "$bench"
fi
if [ "$fails" -gt 0 ]; then echo "compute-sanitizer: $fails run(s) failed"; exit 1; fi
echo "compute-sanitizer: all runs clean"
