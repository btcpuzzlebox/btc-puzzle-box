#!/usr/bin/env bash
# Mutation test of the claim watcher's tests: break one rule at a time and require a test to fail.
# Runs on a throwaway copy of the project (test/mutation-lib.sh), so even a killed run cannot touch the real tree.
source "$(dirname "$0")/mutation-lib.sh"; mut_sandbox   # works on a copy: the real tree is never touched
F=app/src/claim-watch.js; ORIG=$(mktemp); cp "$F" "$ORIG"; trap 'rm -rf "$MUT_TREE" "$ORIG"' EXIT
caught=0; missed=0
mut() { name="$1"; old="$2"; new="$3"; cp "$ORIG" "$F"
  python3 - "$F" "$old" "$new" <<'PYEOF' || { echo "PATTERN MISSING  $name"; missed=$((missed+1)); return; }
import sys
p, old, new = sys.argv[1:4]; s = open(p).read()
assert s.count(old) == 1, (s.count(old), old[:70]); open(p, 'w').write(s.replace(old, new))
PYEOF
  if timeout 20 node --test test/claim-watch.test.mjs > /dev/null 2>&1; then echo "NOT CAUGHT  $name"; missed=$((missed+1)); else echo "CAUGHT      $name"; caught=$((caught+1)); fi; }
mut "our own variant counts as a lost race"        'if (ours.has(sp.txid)) continue;' 'if (false) continue;'
mut "alerts repeat on every poll (no dedupe)"      'if (state.fired[key]) return null; state.fired[key] = true; return emit(e);' 'return emit(e);'
mut "lost-race downgraded from critical"           'level: "critical", outpoint' 'level: "warn", outpoint'
mut "stall warnings continue after confirmation"   '    if (!hit) {
      const blocks' '    if (true) {
      const blocks'
mut "only the first prize input is checked"        'for (const op of state.outpoints) {' 'for (const op of state.outpoints.slice(0, 1)) {'
mut "the Shield txid is never watched"             'if (!txid) continue;' "if (!txid || which === 'shield') continue;"
mut "unverifiable needs one failure too many"      'if (state.failures >= cfg.unverifiableAfter) once("unverifiable"' 'if (state.failures > cfg.unverifiableAfter) once("unverifiable"'
mut "state never persisted"                        'storage.setItem(storageKey, JSON.stringify(state));' 'void 0;'
mut "stall clock restarts on every poll"           'if (state.tipAtStart == null) state.tipAtStart = tip;' 'state.tipAtStart = tip;'
mut "confirmation count off by one"                'confirmations = tip - m.height + 1;' 'confirmations = tip - m.height;'
mut "an unknown tx (404) is treated as failure"    'if (res.status === 404) return { found: false };' 'if (res.status === 404) throw new Error("404");'
mut "final depth ignored"                          'if (confirmations >= cfg.finalConfs) {' 'if (confirmations >= 1) {'
mut "a reorg is not noticed"                       '} else if (state.confirmed) {' '} else if (false) {'
mut "recovery is never announced"                  'emit({ kind: "recovered" }); }' '}'
mut "failures never reset"                         '    state.failures = 0;

    const ours' '
    const ours'
echo "---"; echo "caught=$caught missed=$missed"
