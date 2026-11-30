#!/usr/bin/env bash
# Mutation test of the test-suite itself: inject ONE bug at a time into a COPY of the sources and require
# that the tests notice. A test that cannot fail would prove nothing.
#   * self-test group:  the worker must refuse to start ("fatal")
#   * unit group:       the vector checker must report failures (rare arithmetic branches that random
#                       data, and real searches, essentially never reach)
cd "$(dirname "$0")/.."
MUT=$(mktemp -d); caught=0; missed=0
mutate() {  # file old new  -> writes the mutated copy of src/ into $MUT/src
  rm -rf "$MUT/src"; cp -r src "$MUT/src"
  python3 - "$MUT/src/$1" "$2" "$3" <<'PYEOF'
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
assert old in s, 'pattern missing: ' + old
open(p, 'w').write(s.replace(old, new, 1))
PYEOF
}
run() {
  mutate "$2" "$3" "$4" || return
  g++ -O1 -std=c++17 -DPUZZLEBOX_CPU -pthread -w -x c++ -o "$MUT/w" "$MUT/src/worker.cu" 2>"$MUT/err.txt" || { echo "BUILD ERROR  $1"; head -3 "$MUT/err.txt"; return; }
  out=$("$MUT/w" --selftest-only --threads 8 --chunk-batches 2 2>&1 | head -1)
  if [[ "$out" == *'"ev":"fatal"'* ]]; then echo "CAUGHT       $1"; caught=$((caught+1)); else echo "NOT CAUGHT   $1"; missed=$((missed+1)); fi
}
run_unit() {
  mutate "$2" "$3" "$4" || return
  mkdir -p "$MUT/t"; sed 's#\.\./src/fe\.h#../src/fe.h#' tests/unit_test.cpp > "$MUT/t/unit_test.cpp"
  g++ -O1 -std=c++17 -w -o "$MUT/u" "$MUT/t/unit_test.cpp" 2>"$MUT/err.txt" || { echo "BUILD ERROR  $1"; head -3 "$MUT/err.txt"; return; }
  if "$MUT/u" tests/vectors.txt >/dev/null 2>&1; then echo "NOT CAUGHT   $1 (unit vectors)"; missed=$((missed+1)); else echo "CAUGHT       $1 (unit vectors)"; caught=$((caught+1)); fi
}
run "minus offset off-by-one"   kernels.h "c - 1 - (u64)i" "c - 2 - (u64)i"
run "plus offset off-by-one"    kernels.h "c + 1 + (u64)i" "c + 2 + (u64)i"
run "minus side uses +gy"       kernels.h "fe_sub(fe_neg(gy), py)" "fe_sub(gy, py)"
run "parity prefix inverted"    kernels.h "2u + (u32)(y.v[0] & 1u)" "3u - (u32)(y.v[0] & 1u)"
run "thread bit test wrong"     kernels.h "if ((ltid >> b) & 1u) r = jac_add_aff" "if ((ltid >> b) & 2u) r = jac_add_aff"
run "tid_base ignored in init"  kernels.h "const u32 ltid = tid + tid_base;
  jac r" "const u32 ltid = tid;
  jac r"
run "tid_base ignored in hits (centre)" kernels.h "check_key(ltid, c, px, py" "check_key(tid, c, px, py"
run "tid_base ignored in hits (plus)"   kernels.h "check_key(ltid, c + 1 + (u64)i" "check_key(tid, c + 1 + (u64)i"
run "top offset bit dropped"    worker.cu "for (int b = 0; b < OFF_BITS; b++) {
      u64 k[4]; limbs128(span << b, k);" "for (int b = 0; b < OFF_BITS - 1; b++) {
      u64 k[4]; limbs128(span << b, k);"
run "centre step wrong"         kernels.h "fe_mul(fe_sub(gy, py), A[BATCH_HALF])" "fe_mul(fe_sub(gy, py), A[0])"
run "batch0 ignored"            kernels.h "(batch0 + b) * (u64)BATCH_KEYS" "(b) * (u64)BATCH_KEYS"
run "sha pad length wrong"      fe.h "w[15] = 33 * 8;" "w[15] = 32 * 8;"
run "ripemd rotate wrong"       fe.h "al = el; el = dl; dl = kp_rotl(cl, 10);" "al = el; el = dl; dl = kp_rotl(cl, 11);"
run_unit "reduction drops overflow carry"   fe.h "  if (c) fe_add_c(res);" "  if (false) fe_add_c(res);"
run_unit "reduction skips final p-subtract" fe.h "  if (fe_ge_p(res)) fe_add_c(res);
  return res;
}

// 256x256" "  return res;
}

// 256x256"
run_unit "fe_add skips final p-subtract"    fe.h "  if (c || fe_ge_p(r)) fe_add_c(r);" "  if (c) fe_add_c(r);"
run "hash ignores last word (BENIGN)" kernels.h "h[4] == c_consts.target[4]" "true"
# bech32 (bc1q) vanity: the self-test's planted keys and negative controls must catch each of these
run "bech32 parity rows never fail"     kernels.h "if (kp_parity(x) != (u32)((c.lwant >> i) & 1u)) return false;" ""
run "bech32 parity always even"         kernels.h "return (u32)__builtin_popcount(v) & 1u;" "return 0u;"
run "bech32 row ignores last word"      kernels.h " ^ (b[4] & c.lrow[i][4]);" ";"
run "bech32 suffix skipped after prefix" kernels.h "    if (c.nlin) return lin_match(c, b);" ""
run "bech32 suffix-only matches all"    kernels.h "if (mode == 3) return c.nlin > 0 && lin_match(c, b);" "if (mode == 3) return true;"
run "bech32 rows not uploaded"          worker.cu "en.consts.nlin = cmd.nlin;" "en.consts.nlin = 0;"
run "bech32 address checksum constant"  worker.cu "  chk ^= 1u;
  std::string out = \"bc1\";" "  std::string out = \"bc1\";"
run "bech32 hrp expansion wrong"        worker.cu "std::vector<int> v = {3, 3, 0, 2, 3};" "std::vector<int> v = {3, 3, 0, 2, 2};"
echo "---"
echo "caught=$caught missed=$missed. The only expected survivor is 'hash ignores last word': it can only add false hits, which CPU verification rejects; it can never miss a key."
rm -rf "$MUT"
