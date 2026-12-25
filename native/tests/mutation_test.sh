#!/usr/bin/env bash
# Mutation test of the test-suite itself: inject ONE bug at a time into a COPY of the sources and require
# that the tests notice. A test that cannot fail would prove nothing.
#   * self-test group:  the worker must refuse to start ("fatal")
#   * unit group:       the vector checker must report failures (rare arithmetic branches that random
#                       data, and real searches, essentially never reach)
#   * protocol group:   the protocol tests must fail (rules only a search shows, such as one address per base)
cd "$(dirname "$0")/.."
MUT=$(mktemp -d); caught=0; missed=0; DEFS=""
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
build() {  # name -> the mutated CPU worker in $MUT/w
  g++ -O1 -std=c++17 -DPUZZLEBOX_CPU $DEFS -pthread -w -x c++ -o "$MUT/w" "$MUT/src/worker.cu" 2>"$MUT/err.txt" && return
  echo "BUILD ERROR  $1"; head -3 "$MUT/err.txt"; missed=$((missed+1)); return 1
}
run() {
  mutate "$2" "$3" "$4" || { echo "NO PATTERN   $1"; missed=$((missed+1)); return; }
  build "$1" || return
  out=$("$MUT/w" --selftest-only --threads 8 --chunk-batches 2 2>&1 | head -1)
  if [[ "$out" == *'"ev":"fatal"'* ]]; then echo "CAUGHT       $1"; caught=$((caught+1)); else echo "NOT CAUGHT   $1"; missed=$((missed+1)); fi
}
run_proto() {
  mutate "$2" "$3" "$4" || { echo "NO PATTERN   $1"; missed=$((missed+1)); return; }
  build "$1" || return
  if (cd tests && timeout 300 python3 protocol_test.py "$MUT/w" >/dev/null 2>&1); then echo "NOT CAUGHT   $1 (protocol)"; missed=$((missed+1)); else echo "CAUGHT       $1 (protocol)"; caught=$((caught+1)); fi
}
run_unit() {
  mutate "$2" "$3" "$4" || { echo "NO PATTERN   $1"; missed=$((missed+1)); return; }
  mkdir -p "$MUT/t"; sed 's#\.\./src/fe\.h#../src/fe.h#' tests/unit_test.cpp > "$MUT/t/unit_test.cpp"
  g++ -O1 -std=c++17 -w -o "$MUT/u" "$MUT/t/unit_test.cpp" 2>"$MUT/err.txt" || { echo "BUILD ERROR  $1"; head -3 "$MUT/err.txt"; missed=$((missed+1)); return; }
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
run "tid_base ignored in hits (centre)" kernels.h "check_key<MODE>(ltid, c, px, py" "check_key<MODE>(tid, c, px, py"
run "tid_base ignored in hits (pairs)"  kernels.h "check_pair<MODE>(ltid, c, i, inv," "check_pair<MODE>(tid, c, i, inv,"
run "tid_base ignored in hits (pair 0)" kernels.h "check_pair<MODE>(ltid, c, 0, u," "check_pair<MODE>(tid, c, 0, u,"
run "top offset bit dropped"    worker.cu "for (int b = 0; b < OFF_BITS; b++) {
      u64 k[4]; limbs128(span << b, k);" "for (int b = 0; b < OFF_BITS - 1; b++) {
      u64 k[4]; limbs128(span << b, k);"
run "centre step wrong"         kernels.h "const fe inv_c = fe_mul(u, A[BATCH_HALF - 1]);" "const fe inv_c = fe_mul(u, A[0]);"
run "fused walk skips a divisor" kernels.h "u = fe_mul(u, fe_sub(c_consts.kg_x[i], px));     // 1 / A[i-1]" ""
run "batch0 ignored"            kernels.h "(batch0 + b) * (u64)BATCH_KEYS" "(b) * (u64)BATCH_KEYS"
run "sha pad length wrong"      fe.h "w[15] = 33 * 8;" "w[15] = 32 * 8;"
run "ripemd rotate wrong"       fe.h "al = el; el = dl; dl = kp_rotl(cl, 10);" "al = el; el = dl; dl = kp_rotl(cl, 11);"
# the scan's early-reject compare (hash160_pub_match): the planted keys, and the negative control with one word flipped.
# Only a build without the closest call has it (KP_CLOSEST=0): the default build would never run these mutants.
DEFS="-DKP_CLOSEST=0"
run "early reject on wrong word"        fe.h "kp_rotl(br, 10) != target[2]) return false;" "kp_rotl(br, 10) != target[1]) return false;"
run "early reject skips the last steps" fe.h "KP_UNROLL for (int j = 76; j < 80; j++) {" "KP_UNROLL for (int j = 76; j < 79; j++) {"
run "early reject never compares all 5" fe.h "  return 0xEFCDAB89u + cl + dr == target[0] &&" "  return true || 0xEFCDAB89u + cl + dr == target[0] &&"
run "early reject ignores last word"    fe.h "0x67452301u + bl + cr == target[4];" "true;"
DEFS=""
run_unit "reduction drops overflow carry"   fe.h "  if (c) fe_add_c(res);" "  if (false) fe_add_c(res);"
run_unit "reduction skips final p-subtract" fe.h "  if (fe_ge_p(res)) fe_add_c(res);
  return res;
}

// 256x256" "  return res;
}

// 256x256"
run_unit "fe_add skips final p-subtract"    fe.h "  if (c || fe_ge_p(r)) fe_add_c(r);" "  if (c) fe_add_c(r);"
# bech32 (bc1q) vanity: the self-test's planted keys and negative controls must catch each of these
run "bech32 parity rows never fail"     kernels.h "if (kp_parity(x) != (u32)((c.lwant >> i) & 1u)) return false;" ""
run "bech32 parity always even"         kernels.h "return (u32)kp_popcount32(v) & 1u;" "return 0u;"
run "bech32 row ignores last word"      kernels.h " ^ (b[4] & c.lrow[i][4]);" ";"
run "bech32 suffix skipped after prefix" kernels.h "    if (c.nlin) return lin_match(c, b);" ""
run "bech32 suffix-only matches all"    kernels.h "if (mode == 3) return c.nlin > 0 && lin_match(c, b);" "if (mode == 3) return true;"
run "bech32 rows not uploaded"          worker.cu "en.consts.nlin = cmd.nlin;" "en.consts.nlin = 0;"
run "bech32 address checksum constant"  worker.cu "  chk ^= 1u;
  std::string out = \"bc1\";" "  std::string out = \"bc1\";"
run "bech32 hrp expansion wrong"        worker.cu "std::vector<int> v = {3, 3, 0, 2, 3};" "std::vector<int> v = {3, 3, 0, 2, 2};"
# pattern machines (vanitydfa, dfa.h): the self-test's planted keys (dkat.h) and negative controls must catch each of these
run "pattern: carry past the cut ignored"   dfa.h "  if (r + 0xFFFFFFFFull >= (u64)LOW * B58_5) return 2;" ""
run "pattern: rep symbol inverted"          dfa.h "(c_dfa.rep ? (u32)(v == prev) : v)" "(c_dfa.rep ? (u32)(v != prev) : v)"
run "pattern: extra 1s skipped"             dfa.h "  const u32 z = dfa_zero_bytes(w, 6);
  for (u32 i = 0; i < z; i++) dfa_step(q, prev, 0);" ""
run "pattern: live keys reported early"     dfa.h "return !(f & DFA_LIVE) ? 0 : (f & DFA_SURE) ? 1 : 2;" "return !(f & DFA_LIVE) ? 0 : 1;"
run "pattern: top chunk read as 2 digits"   dfa.h "  dfa_digits<3>(ch[6], q, prev, on);
  dfa_digits<5>(ch[5]" "  dfa_digits<2>(ch[6], q, prev, on);
  dfa_digits<5>(ch[5]"
run "pattern: last 5 digits dropped"        dfa.h "dfa_digits<5>(ch[1], q, prev, on); dfa_digits<5>(ch[0], q, prev, on);" "dfa_digits<5>(ch[1], q, prev, on);"
run "pattern: bech32 checksum constant"     dfa.h "  chk ^= 1u;
  KP_UNROLL" "  KP_UNROLL"
run "pattern: bech32 character off by a bit" dfa.h "return (u32)(two >> (59 - o)) & 31u;" "return (u32)(two >> (58 - o)) & 31u;"
run "pattern: bech32 live keys reported"    dfa.h "if (f & DFA_SURE) return true; }" "if (f & DFA_LIVE) return true; }"
run "pattern: live/sure one step short"     worker.cu "  for (int s = 0; s < c.dcut; s++) {" "  for (int s = 1; s < c.dcut; s++) {"
run "pattern: rep table built from classes" worker.cu "(c.drep ? k : c.dcls[k])" "(c.drep ? 0u : c.dcls[k])"
run "pattern: host check accepts anything"  worker.cu "  return c.daccept[q] != 0;" "  return true;"
# The A/B baseline (make EARLY_REJECT=0 FUSED_INV=0): the plain compare and the two-pass inversion
DEFS="-DKP_EARLY_REJECT=0 -DKP_FUSED_INV=0"
run "unfused: centre step wrong"         kernels.h "centre_step(px, py, A[BATCH_HALF]);" "centre_step(px, py, A[0]);"
run "unfused: tid_base ignored in pairs" kernels.h "check_pair<MODE>(ltid, c, i, A[i]," "check_pair<MODE>(tid, c, i, A[i],"
run "plain compare ignores last word"    kernels.h "h[3] == c_consts.target[3] && h[4] == c_consts.target[4];" "h[3] == c_consts.target[3];"
DEFS=""
run_proto "vanity: one base gives several addresses" worker.cu "if (found >= cmd.want || spent) break;" "if (found >= cmd.want) break;"
run_proto "unknown command ignored in silence" worker.cu 'emit("{\"ev\":\"error\",\"msg\":\"unknown command: %s\",\"cmd\":\"%s\"}", jesc(kind).c_str(), jesc(kind).c_str());' ""
run_proto "ready: the CPU build says no patterns" worker.cu "const bool patterns = true;" "const bool patterns = false;"
run_proto "bad vanitydfa error names no command" worker.cu '\"msg\":\"bad vanity command\",\"cmd\":\"vanitydfa\"' '\"msg\":\"bad vanity command\"'
echo "---"
echo "caught=$caught missed=$missed. Every mutant should be caught (the one-word-flipped negative control now catches a compare that ignores a word)."
rm -rf "$MUT"
[ "$missed" -eq 0 ]   # the exit status: any mutant not caught fails the run
