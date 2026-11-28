#!/usr/bin/env bash
# Mutation test of the fee logic's tests: break one rule at a time, require a test to fail. Runs on a throwaway copy of the project (test/mutation-lib.sh).
source "$(dirname "$0")/mutation-lib.sh"; mut_sandbox   # works on a copy: the real tree is never touched
F=app/src/claim-fee.js; ORIG=$(mktemp); cp "$F" "$ORIG"; trap 'rm -rf "$MUT_TREE" "$ORIG"' EXIT
caught=0; missed=0
mut() { name="$1"; old="$2"; new="$3"; cp "$ORIG" "$F"
  python3 - "$F" "$old" "$new" <<'PYEOF' || { echo "PATTERN MISSING  $name"; missed=$((missed+1)); return; }
import sys
p, old, new = sys.argv[1:4]; s = open(p).read()
assert s.count(old) == 1, (s.count(old), old[:70]); open(p, 'w').write(s.replace(old, new))
PYEOF
  if timeout 30 node --test test/claim-fee.test.mjs > /dev/null 2>&1; then echo "NOT CAUGHT  $name"; missed=$((missed+1)); else echo "CAUGHT      $name"; caught=$((caught+1)); fi; }
mut "floor lowered"                    'floor: 69,' 'floor: 10,'
mut "cap raised"                       'cap: 2000,' 'cap: 9000,'
mut "headroom dropped"                 'headroom: 1.5,' 'headroom: 1,'
mut "lowest quote wins instead of highest" 'Math.max(...used.map((q) => q.rate))' 'Math.min(...used.map((q) => q.rate))'
mut "rate not rounded up"              'BigInt(Math.ceil(r))' 'BigInt(Math.floor(r))'
mut "ceiling not enforced"             'n < 1n || n > MAX_FEE_RATE_SAT_PER_VB' 'n < 1n'
mut "zero rate accepted"               'n < 1n ||' 'n < 0n ||'
mut "NaN accepted by normalize"        'Number.isFinite(r))' 'true)'
mut "insane quotes accepted"           'q > 0 && q <= sane' 'q > 0'
mut "zero quote accepted"              'q > 0 && q <= sane' 'q >= 0 && q <= sane'
mut "affordability ignored"            'rate > affordableMax' 'false'
mut "cap not applied"                  'if (rate > cap) {' 'if (false) {'
mut "network below floor wins"         'if (want > floor) {' 'if (true) {'
mut "per-source timeout guard removed" 'rej(new Error("timeout")), timeoutMs + 250' 'rej(new Error("timeout")), 1e9'
mut "HTTP errors accepted"             'if (!res || !res.ok) throw' 'if (!res) throw'
mut "stale snapshot never expires"     'now() - last.at <= maxAgeMs' 'true'
mut "failed refresh overwrites good snapshot" 'if (quotes.some((q) => validQuote(q.rate))) {' 'if (true) {'
mut "tracker start not idempotent"     'if (timer === null) { refresh()' 'if (true) { refresh()'
mut "decide throws instead of floor"   'return { rate: policy.floor, basis: "floor", used: [], dropped: [],' 'throw e; return { rate: policy.floor, basis: "floor", used: [], dropped: [],'
echo "---"; echo "caught=$caught missed=$missed"
