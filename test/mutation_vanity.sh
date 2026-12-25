#!/usr/bin/env bash
# Mutation test of the vanity safety rules: break one rule at a time, require a test to fail. Runs on a throwaway copy of the project (test/mutation-lib.sh).
source "$(dirname "$0")/mutation-lib.sh"; mut_sandbox   # works on a copy: the real tree is never touched
FILES=(electron/vanity.js electron/native.js electron/native-glue.js electron/engine-pool.js electron/preload.js app/src/vanity.js app/src/vanity-pattern.js app/src/vanity-check.js app/src/vanity-dfa.js app/src/reference/bech32.js)
FAST=(test/vanity-pattern.test.mjs test/vanity-check.test.mjs test/vanity-dfa.test.mjs test/vanity-page.test.mjs)   # seconds; the real-worker tests run only if these pass
BK=$(mktemp -d); for f in "${FILES[@]}"; do mkdir -p "$BK/$(dirname "$f")"; cp "$f" "$BK/$f"; done
trap 'rm -rf "$MUT_TREE" "$BK"' EXIT
caught=0; missed=0
mut() { f="$1"; name="$2"; old="$3"; new="$4"; for g in "${FILES[@]}"; do cp "$BK/$g" "$g"; done
  python3 - "$f" "$old" "$new" <<'PYEOF' || { echo "PATTERN MISSING  $name"; missed=$((missed+1)); return; }
import sys
p, old, new = sys.argv[1:4]; s = open(p).read()
assert s.count(old) == 1, (s.count(old), old[:70]); open(p, 'w').write(s.replace(old, new))
PYEOF
  if timeout 60 node --test "${FAST[@]}" > /dev/null 2>&1 && timeout 90 node --test test/vanity-main.test.js > /dev/null 2>&1 && timeout 180 node --test test/native.test.js test/engine-pool.test.js > /dev/null 2>&1; then echo "NOT CAUGHT  $name"; missed=$((missed+1)); else echo "CAUGHT      $name"; caught=$((caught+1)); fi; }
mut electron/vanity.js "worker's address not cross-checked"            "if (addr !== msg.addr) return" "if (false) return"
mut electron/vanity.js "pattern not checked on the verified address"   "if (!matchesPattern(addr, plan.pattern)) return" "if (false) return"
mut electron/vanity.js "key range not checked (zero allowed)"          "if (k <= 0n || k >= N)" "if (k < 0n || k >= N)"
mut electron/vanity.js "key range not checked (>= N allowed)"          "if (k <= 0n || k >= N)" "if (k <= 0n)"
mut electron/vanity.js "key file world-readable"                       "{ mode: 0o600, flag: 'wx' }" "{ mode: 0o644, flag: 'wx' }"
mut electron/vanity.js "key file may overwrite"                        "{ mode: 0o600, flag: 'wx' }" "{ mode: 0o600 }"
mut electron/vanity.js "key folder not private"                        "fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file" "fs.mkdirSync(dir, { recursive: true });
  const file"
mut electron/vanity.js "page parameters trusted instead of recomputed" "const p = buildPlan(wishOf(o));" "const p = { ...o, mode: o.mode, error: null };"
mut electron/vanity.js "untrusted sender accepted"                    "if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a);" "return fn(...a);"
mut electron/vanity.js "key told to the page before the file is saved" "const v = await verifyVanityHit(m, p, { privToAddress, privToP2wpkhAddress, matchesPattern });" "send({ ev: 'vfound', n: 0, want: 0, addr: m.addr, wif: 'w', priv: m.priv, file: null, at: '' }); const v = await verifyVanityHit(m, p, { privToAddress, privToP2wpkhAddress, matchesPattern });"
mut electron/vanity.js "'stopped' overtakes pending keys"            "chain = chain.then(() => send(m)); return; }" "send(m); return; }"
mut electron/vanity.js "key written to the log"                        "log(\`vanity key file written: \${file}\`);" "log(\`vanity key file written: \${file} \${v.wif}\`);"
mut electron/vanity.js "stop would end a puzzle search"                "if (engine.kind === 'vanity') engine.stopSearch(); return true;" "engine.stopSearch(); return true;"
mut electron/vanity.js "WIF without compression flag"                  "Buffer.from([0x01])]);" "Buffer.from([])]);"
mut electron/native.js "vanity may start over a puzzle search"         "if (this.kind === 'puzzle') throw new Error('The puzzle search is running." "if (false) throw new Error('The puzzle search is running."
mut electron/native.js "puzzle may start over a vanity search"         "this._unpause();
    if (this.kind === 'vanity') throw new Error('A vanity address search is running." "this._unpause();
    if (false) throw new Error('A vanity address search is running."
mut electron/native.js "stale vanity 'stopped' ends a puzzle search"   "if (kind === 'vanity' && (msg.reason === 'stop' || msg.reason === 'done'))" "if (msg.reason === 'stop' || msg.reason === 'done')"
mut electron/native.js "resume asks for the original count"           "left = Math.max(1, v.want - v.found)" "left = v.want"
mut electron/native.js "vanity parameters unchecked"                   "res.length <= 64 && res.every(dec) &&" "res.length <= 64 &&"
mut electron/native-glue.js "puzzle page can stop a vanity search"     "else if (engine.kind !== 'vanity') engine.stopSearch();" "else engine.stopSearch();"
mut electron/native-glue.js "vanity keys forwarded to the puzzle page" "if (m.ev === 'vhit' || m.kind === 'vanity' || kind === 'vanity') return;" "if (false) return;"
mut app/src/vanity-pattern.js "prefix window too wide (lo not clamped)" "lo = max(lo, max(pow(58n, D - 1), pow(256n, 24 - z)));" "lo = max(lo, 0n);"
mut app/src/vanity-pattern.js "suffix modulus off by one char"         "mod: pow(58n, suffix.length)" "mod: pow(58n, suffix.length + 1)"
mut app/src/vanity-pattern.js "case variants: uppercase never tried"  "[...new Set([ch.toLowerCase(), ch.toUpperCase()])]" "[...new Set([ch.toLowerCase()])]"
mut app/src/vanity-check.js "case-insensitive address check is case-sensitive" "const f = (x) => (p.ignoreCase ? String" "const f = (x) => (false ? String"
mut electron/vanity.js "ignore-case flag dropped before verification"   "plan = { type: p.type, want: p.want, pattern: p.pattern };" "plan = { type: p.type, want: p.want, pattern: { ...p.pattern, ignoreCase: false } };"
mut electron/native.js "windows not range-checked"                      "(plan.mode === 2 ? wins.length === 0 : wins.length >= 1) &&
      wins.every((w) => w && HEX40.test(w.lo) && HEX40.test(w.hi) && w.lo.toLowerCase() <= w.hi.toLowerCase())" "(plan.mode === 2 ? wins.length === 0 : wins.length >= 1) &&
      wins.every((w) => w)"
# ---- bech32 (bc1q)
mut electron/vanity.js "bc1q hit checked with the legacy encoder"     "plan.type === 'p2wpkh' ? privToP2wpkhAddress : privToAddress" "privToAddress"
mut electron/vanity.js "address type dropped at start"               "type: o.type === 'p2wpkh' ? 'p2wpkh' : 'p2pkh', want: Number(o.want)," "type: 'p2pkh', want: Number(o.want),"
mut electron/vanity.js "bc1q key file lacks SegWit import hint"       "Electrum / Sparrow: import  p2wpkh:\${wif}" "Electrum / Sparrow: import  \${wif}"
mut electron/native.js "bc1q empty row accepted"                     "/[1-9a-f]/i.test(r.row) &&" ""
mut electron/native.js "bc1q row bit unchecked"                      "(r.bit === 0 || r.bit === 1)" "true"
mut electron/native.js "bc1q several windows accepted"               "(plan.mode === 1 ? wins.length === 1 :" "(plan.mode === 1 ? wins.length >= 1 :"
mut electron/native.js "bc1q windows not range-checked"              "(plan.mode === 1 ? wins.length === 1 : wins.length === 0 && rows.length >= 1) && rows.length <= 60 &&
        wins.every((w) => w && HEX40.test(w.lo) && HEX40.test(w.hi) && w.lo.toLowerCase() <= w.hi.toLowerCase())" "(plan.mode === 1 ? wins.length === 1 : wins.length === 0 && rows.length >= 1) && rows.length <= 60 &&
        wins.every((w) => w)"
mut electron/native.js "bc1q too many rows accepted"                 "rows.length <= 60 &&" "rows.length <= 99 &&"
mut electron/native.js "bc1q line misses the duty"                   "['vanitybech', v.mode, left, this.desiredDuty || 100," "['vanitybech', v.mode, left,"
mut electron/native.js "throttle overwrites a vanity line's last field" "this.vanity && this.kind === 'vanity' ? this._vanityLine() :" "false ? this._vanityLine() :"
mut app/src/vanity-pattern.js "bc1q checksum constant dropped"       "chk = (chk ^ 1) >>> 0;" "chk = chk >>> 0;"
mut app/src/vanity-pattern.js "bc1q row target ignores the constant" "return { row, bit: w ^ base[j] };" "return { row, bit: w };"
mut app/src/vanity-pattern.js "bc1q prefix window one short"         "(v << sh) | ((1n << sh) - 1n)" "(v << sh) | ((1n << sh) - 2n)"
mut app/src/vanity-pattern.js "bc1q odds as if base58"               "plan.probability = 32 ** -(prefix.length + suffix.length);" "plan.probability = 58 ** -(prefix.length + suffix.length);"
mut app/src/vanity-pattern.js "bc1q pattern limit raised"            "MAX_BECH_CHARS = 12;" "MAX_BECH_CHARS = 13;"
mut app/src/vanity-pattern.js "bc1q upper case not normalised"       "prefix = prefix.toLowerCase().replace(/^bc1q/, \"\"); suffix = suffix.toLowerCase();" "prefix = prefix.replace(/^bc1q/, \"\");"
mut app/src/vanity-pattern.js "bc1q prefix re-prefixed with 1"       "prefix: prefix ? \"bc1q\" + prefix : \"\"" "prefix: prefix ? \"1\" + prefix : \"\""
mut app/src/reference/bech32.js "reference bech32 checksum constant dropped" "0, 0, 0, 0, 0, 0]) ^ 1;" "0, 0, 0, 0, 0, 0]) ^ 0;"
mut app/src/reference/bech32.js "reference bech32 wrong hrp expansion" "out.push(c.charCodeAt(0) >> 5);" "out.push(c.charCodeAt(0) >> 4);"
# ---- made only of, repeated, regexp: the compiler (vanity-dfa.js), the independent check (vanity-check.js), the wiring
mut app/src/vanity-dfa.js "class machine never counts an exception"  "next[2 * e + 1] = e + 1; accept[e] = 1; }" "next[2 * e + 1] = e; accept[e] = 1; }"
mut app/src/vanity-dfa.js "repeat machine: another character keeps the run" "for (let r = 0; r < run; r++) { next[2 * r] = 1; next[2 * r + 1] = r + 1; }" "for (let r = 0; r < run; r++) { next[2 * r] = Math.max(r, 1); next[2 * r + 1] = r + 1; }"
mut app/src/vanity-dfa.js "odds: repeat frequencies swapped"         "freq[0] = 1 - 1 / A; freq[1] = 1 / A;" "freq[0] = 1 / A; freq[1] = 1 - 1 / A;"
mut app/src/vanity-dfa.js "odds: addresses without an extra 1 left out" "for (let z = 0; z <= 23; z++) {" "for (let z = 1; z <= 23; z++) {"
mut app/src/vanity-dfa.js "survival: checksum carries forgotten"     "return Math.min(1, 2 ** 32 / 58 ** cut + p2pkhShare(m, term, cut));" "return Math.min(1, p2pkhShare(m, term, cut));"
mut app/src/vanity-dfa.js "regexp: ^ matches anywhere"               "if (atStart) x.bol.forEach(push);" "x.bol.forEach(push);"
mut app/src/vanity-dfa.js "regexp: \$ matches anywhere"              "if (atEnd) x.eol.forEach(push);" "x.eol.forEach(push);"
mut app/src/vanity-dfa.js "machine bytes written without padding"    "v.toString(16).padStart(2, \"0\")" "v.toString(16)"
mut app/src/vanity-dfa.js "regexp work: one bound for all addresses" "if (groups.length > 32) groups" "if (groups.length > 0) groups"
mut electron/preload.js "bridge drops a field of the wish" "except: Number(o.except), " ""
mut app/src/vanity-dfa.js "regexp work: a group keeps its first paths, not the most" "else for (let j = 0; j < m; j++) if (U[j] > W[j]) W[j] = U[j];" "else {}"
mut app/src/vanity-check.js "made only of: one exception too many"   ".length <= p.except;" ".length <= p.except + 1;"
mut app/src/vanity-check.js "repeated: the character asked for ignored" "(!p.char || addr[i] === p.char)" "(true)"
mut app/src/vanity-check.js "bc1q regexp told apart by case"         "p.ignoreCase || p.type === \"p2wpkh\" ? \"iu\" : \"u\"" "p.ignoreCase ? \"iu\" : \"u\""
mut app/src/vanity-check.js "the fixed start not required"           "!addr.startsWith(FIXED[p.type])) return false;" "false) return false;"
mut app/src/vanity-check.js "pattern line loses the address type"    "const t = p.type === \"p2wpkh\" ? \" type=p2wpkh\" : \"\";" "const t = \"\";"
mut app/src/vanity-check.js "regexp line not quoted"                 "source=\${JSON.stringify(p.source)}" "source=\${p.source}"
mut electron/vanity.js "pattern line not written to the key file"    "patternLine: formatPattern(p.pattern), type: p.type });" "patternLine: '', type: p.type });"
mut electron/vanity.js "class not passed on to the plan"             "cls: String(o.cls || ''), except: Number(o.except)," "cls: '', except: Number(o.except),"
mut electron/vanity.js "exceptions not passed on to the plan"        "except: Number(o.except), run:" "except: 0, run:"
mut electron/vanity.js "regexp not passed on to the plan"            "source: String(o.source || ''), " "source: '', "
mut electron/native.js "pattern next states unchecked"               "next.every((q) => q < d.nstate)" "true"
mut electron/native.js "pattern classes unchecked"                   "cls.every((k) => k < d.nsym)" "true"
mut electron/native.js "pattern cut unchecked"                       "(d.atype === 1 ? [0, 6] : [0, 7, 8]).includes(d.cut)" "true"
mut electron/native.js "pattern accept unchecked"                    "/^[01]+\$/.test(d.accept)" "true"
mut electron/native.js "pattern line misses the duty"                "['vanitydfa', d.atype, left, this.desiredDuty || 100," "['vanitydfa', d.atype, left,"
# ---- a GPU engine older than the app, and the Repeated wording
mut electron/engine-pool.js "pattern search started on old engines"  "if (plan.mode === 'dfa' && !this.gpus.some(couldRunPatterns)) throw new Error(ENGINE_TOO_OLD);" ""
mut electron/engine-pool.js "old engine joining leaves the search hanging" "this._refuseVanity(ENGINE_TOO_OLD);" ";"
mut electron/native.js "refused start command not noticed"          "if (kind === 'vanity' && this.desired && typeof msg.cmd === 'string' && msg.cmd === this.desired.split(' ')[0]) {" "if (false) {"
mut app/src/vanity.js "refusal shown as an ordinary stop"           "say(m.reason === \"refused\" ? m.msg : " "say(false ? m.msg : "
mut app/src/vanity-check.js "repeated: the old wording"             "with \${p.char.repeat(p.run)}" "with \${p.char} \${p.run} times in a row"
echo "---"; echo "caught=$caught missed=$missed"
