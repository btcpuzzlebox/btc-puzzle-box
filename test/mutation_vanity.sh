#!/usr/bin/env bash
# Mutation test of the vanity safety rules: break one rule at a time, require a test to fail. Files restored on exit.
cd "$(dirname "$0")/.." || exit 1
FILES=(electron/vanity.js electron/native.js electron/native-glue.js app/src/vanity-pattern.js)
BK=$(mktemp -d); for f in "${FILES[@]}"; do mkdir -p "$BK/$(dirname "$f")"; cp "$f" "$BK/$f"; done
trap 'for f in "${FILES[@]}"; do cp "$BK/$f" "$f"; done; rm -rf "$BK"' EXIT
caught=0; missed=0
mut() { f="$1"; name="$2"; old="$3"; new="$4"; for g in "${FILES[@]}"; do cp "$BK/$g" "$g"; done
  python3 - "$f" "$old" "$new" <<'PYEOF' || { echo "PATTERN MISSING  $name"; missed=$((missed+1)); return; }
import sys
p, old, new = sys.argv[1:4]; s = open(p).read()
assert s.count(old) == 1, (s.count(old), old[:70]); open(p, 'w').write(s.replace(old, new))
PYEOF
  if timeout 60 node --test test/vanity-main.test.js test/vanity-pattern.test.mjs > /dev/null 2>&1; then echo "NOT CAUGHT  $name"; missed=$((missed+1)); else echo "CAUGHT      $name"; caught=$((caught+1)); fi; }
mut electron/vanity.js "worker's address not cross-checked"            "if (addr !== msg.addr) return" "if (false) return"
mut electron/vanity.js "pattern not checked on the verified address"   "if (!addressMatches(addr, plan.prefix, plan.suffix)) return" "if (false) return"
mut electron/vanity.js "key range not checked (zero allowed)"          "if (k <= 0n || k >= N)" "if (k < 0n || k >= N)"
mut electron/vanity.js "key range not checked (>= N allowed)"          "if (k <= 0n || k >= N)" "if (k <= 0n)"
mut electron/vanity.js "key file world-readable"                       "{ mode: 0o600, flag: 'wx' }" "{ mode: 0o644, flag: 'wx' }"
mut electron/vanity.js "key file may overwrite"                        "{ mode: 0o600, flag: 'wx' }" "{ mode: 0o600 }"
mut electron/vanity.js "key folder not private"                        "fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file" "fs.mkdirSync(dir, { recursive: true });
  const file"
mut electron/vanity.js "page parameters trusted instead of recomputed" "const p = buildPlan({ prefix: String(o.prefix || ''), suffix: String(o.suffix || ''), want: Number(o.want) });" "const p = { ...o, mode: o.mode, error: null };"
mut electron/vanity.js "untrusted sender accepted"                    "if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a);" "return fn(...a);"
mut electron/vanity.js "key told to the page before the file is saved" "const v = await verifyVanityHit(m, p, { privToAddress, addressMatches });" "send({ ev: 'vfound', n: 0, want: 0, addr: m.addr, wif: 'w', priv: m.priv, file: null, at: '' }); const v = await verifyVanityHit(m, p, { privToAddress, addressMatches });"
mut electron/vanity.js "'stopped' overtakes pending keys"            "chain = chain.then(() => send(m)); return; }" "send(m); return; }"
mut electron/vanity.js "key written to the log"                        "log(\`vanity key file written: \${file}\`);" "log(\`vanity key file written: \${file} \${v.wif}\`);"
mut electron/vanity.js "stop would end a puzzle search"                "if (engine.kind === 'vanity') engine.stopSearch(); return true;" "engine.stopSearch(); return true;"
mut electron/vanity.js "WIF without compression flag"                  "Buffer.from([0x01])]);" "Buffer.from([])]);"
mut electron/native.js "vanity may start over a puzzle search"         "if (this.kind === 'puzzle') throw new Error('The puzzle search is running." "if (false) throw new Error('The puzzle search is running."
mut electron/native.js "puzzle may start over a vanity search"         "if (this.kind === 'vanity') throw new Error('A vanity address search is running." "if (false) throw new Error('A vanity address search is running."
mut electron/native.js "stale vanity 'stopped' ends a puzzle search"   "if (kind === 'vanity' && (msg.reason === 'stop' || msg.reason === 'done'))" "if (msg.reason === 'stop' || msg.reason === 'done')"
mut electron/native.js "resume asks for the original count"           "left = Math.max(1, v.want - v.found)" "left = v.want"
mut electron/native.js "vanity parameters unchecked"                   "!dec(plan.sufMod) || !dec(plan.sufRes) ||" "false ||"
mut electron/native-glue.js "puzzle page can stop a vanity search"     "if (engine.kind !== 'vanity') engine.stopSearch(); return true;" "engine.stopSearch(); return true;"
mut electron/native-glue.js "vanity keys forwarded to the puzzle page" "if (m.ev === 'vhit' || m.kind === 'vanity' || kind === 'vanity') return;" "if (false) return;"
mut app/src/vanity-pattern.js "prefix window too wide (lo not clamped)" "lo = max(lo, max(pow(58n, D - 1), pow(256n, 24 - z)));" "lo = max(lo, 0n);"
mut app/src/vanity-pattern.js "suffix modulus off by one char"         "mod: pow(58n, suffix.length)" "mod: pow(58n, suffix.length + 1)"
echo "---"; echo "caught=$caught missed=$missed"
