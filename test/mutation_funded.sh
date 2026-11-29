#!/usr/bin/env bash
# Mutation test of the funded rehearsal's safety rules: break one rule at a time, require a test to fail. Runs on a throwaway copy of the project (test/mutation-lib.sh).
source "$(dirname "$0")/mutation-lib.sh"; mut_sandbox   # works on a copy: the real tree is never touched
F=scripts/funded-rehearsal.mjs; ORIG=$(mktemp); cp "$F" "$ORIG"; trap 'rm -rf "$MUT_TREE" "$ORIG"' EXIT
caught=0; missed=0
mut() { name="$1"; old="$2"; new="$3"; cp "$ORIG" "$F"
  python3 - "$F" "$old" "$new" <<'PYEOF' || { echo "PATTERN MISSING  $name"; missed=$((missed+1)); return; }
import sys
p, old, new = sys.argv[1:4]; s = open(p).read()
assert s.count(old) == 1, (s.count(old), old[:70]); open(p, 'w').write(s.replace(old, new))
PYEOF
  if timeout 60 node --test test/funded-rehearsal.test.mjs > /dev/null 2>&1; then echo "NOT CAUGHT  $name"; missed=$((missed+1)); else echo "CAUGHT      $name"; caught=$((caught+1)); fi; }
mut "submit without the explicit flag"          'if (!args.yes) throw' 'if (false) throw'
mut "plan consistency not checked"              'BigInt(st.userAmount) + BigInt(st.fee) !== sum)' 'false)'
mut "plan from an older version accepted"       'if (plan.version !== 2) throw' 'if (false) throw'
mut "--payout silently accepted"                'if (args.payout !== undefined) throw' 'if (false) throw'
mut "spent funding output not noticed"          '/outspend/${u.vout}`, "json")).spent) throw' '/outspend/${u.vout}`, "json")).spent && false) throw'
mut "standard variant sent unchecked"           '        checkSpend("standard variant", { hex, txid: t.txid }, utxos, ex.standard,' '        void ("standard variant", { hex, txid: t.txid }, utxos, ex.standard,'
mut "Shield fee cap dropped"                    'if (others[0].value > cap) throw' 'if (false) throw'
mut "Shield variant may pay an on-chain fee"    '{ script: others[0].script, value: others[0].value }], 0, 0);' '{ script: others[0].script, value: others[0].value }], 0, 2);'
mut "relay copy published after failed checks"  'if (!sent.slipstream && !sent.shield) throw' 'if (false) throw'
mut "relay copy not marked as rehearsal"        'rehearsal: true,' 'rehearsal: false,'
mut "build skips spent check"                   'if (sp.spent) { out(' 'if (false) { out('
mut "key file world-readable"                   '{ mode: 0o600, flag: "wx" }' '{ mode: 0o644, flag: "wx" }'
mut "key overwritten on every run"              'if (!fs.existsSync(keyFile(dir))) {' 'if (true) {'
mut "key leaks into the plan check"             'if (containsKey(JSON.stringify(plan), k.priv)) throw' 'plan.wif = k.wif; if (false) throw'
mut "watch resumes a stale watch.json"            'if (s && (!s.txids || s.txids.standard !== info.txids.standard)) storage.removeItem();' ''
mut "watch state world-readable"                'setItem: (_k, v) => fs.writeFileSync(file, v, { mode: 0o600 }),' 'setItem: (_k, v) => fs.writeFileSync(file, v, { mode: 0o644 }),'
mut "watch never ends on final"                 'if (e.kind === "final") finish(' 'if (false) finish('
mut "watch ignores a stranger spending it"      'if (e.kind === "lost-race") finish(' 'if (false) finish('
mut "watch interval not bounded"                '|| interval < 10) throw' ') throw'
mut "watch not resumed after Ctrl-C"            'if (!w.resume()) w.start(info);' 'w.start(info);'
mut "watch runs without a submission"           'if (!fs.existsSync(subFile)) throw' 'if (false) throw'
echo "---"; echo "caught=$caught missed=$missed"
