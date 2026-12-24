# Vanity address search

The **Vanity** tab at the top of the main window (or tray menu → **Vanity address search…**, which opens that tab). It
needs the native CUDA engine. Switching tabs stops nothing: the puzzle search and the vanity search each keep running
(a dot on the tab says so), but the GPU runs one search at a time. If the puzzle search holds it, the Vanity tab says so,
and **Stop puzzle search** there stops it, using the Search tab's own Stop, so Start can be pressed.

## Using it
0. Choose the **address type**: `1…` (legacy P2PKH) or `bc1q…` (native SegWit P2WPKH, cheaper to spend from). The
   `bc1q` rules are in [their own section](#bc1q-native-segwit-addresses) below; the rest of this list is about `1…`.
   Then the **kind of pattern**: **Starts / ends with** (this list), or **Made only of**, **Repeated** and **Regexp**
   ([their own section](#made-only-of-repeated-regexp)).
1. Type the wanted **prefix** (after the fixed `1`), a **suffix**, or both. Upper and lower case are different letters; Base58 has no `0 O I l`.
2. Tick **Ignore upper/lower case** to accept any spelling (`bit` finds `1Bit…`, `1BIT…`, `1bIt…`). It is easier by the number of spellings (2 per letter that exists in both cases), and limited to what the worker takes: up to 32 address windows and 64 suffix remainders. Letters whose other case is not base58 (`i`, `o`, `l`) have one spelling; and the first letter after the `1` can only be `1`–`Q` (so `a`–`z` cannot start an address, `A`–`Q` can).
3. The page shows the odds per key and the typical (50%) and almost-sure (90%) time. The speed it assumes comes from your
   last search, or 400 Mkeys/s until there is one. It is kept as the speed of a prefix search, and each pattern says how
   fast it runs against that (a suffix alone about half, the other kinds 45–95%). Every extra character makes it 58 times harder.
4. **Start search**. **Stop** ends it. **How many** sets how many addresses to find before it stops by itself.
5. Found addresses appear in the block at the bottom, with Copy key / Copy address / Show key. Like the puzzle search, a
   running vanity search keeps going when the window is closed to the tray; Stop (or Quit) ends it.

## Where the keys are
Each address is written to its own file the moment it is verified, **before** the page is told:

    ~/.config/BTC Puzzle Box/vanity-keys/VANITY-<address>-<time>.txt      (folder 0700, file 0600, never overwritten)

The file holds the address, the private key as **WIF** (compressed; any wallet's "import private key" takes it) and as hex.
"Open keys folder" opens it. Back these files up: lose one and the address is gone. Anyone who can read one can spend from it.

## What is guaranteed, and how it is checked
- Keys are **full 256-bit**: every chunk uses a fresh random 255-bit base plus a random window position, so a vanity key is
  as unguessable as any other. A base gives **at most one address**: the keys of one chunk lie close together, so after a
  key is found the rest of the chunk is dropped and a new base drawn. No two found keys are related.
- Every GPU hit is recomputed on the CPU by the worker (point multiplication, hash160, base58check), then **again in the app
  by a separate pure-JavaScript implementation** (`app/src/reference/address.js`); only a key that passes both, and matches the
  pattern exactly, is shown or saved.
- The page sends only the wish; the search parameters are recomputed in the main process. The GPU runs one search at a time:
  the vanity and puzzle searches refuse to start over each other.
- The worker's self-test also plants known keys (answers from an independent Python implementation) through every vanity
  kernel, the pattern machines included, plus negative controls, on every start.

## How it searches
- **Prefix**: all addresses starting with a prefix have their hash160 in one numeric window, which the GPU tests (cheap).
  A prefix is somewhat easier than 58^n because the first character after `1` only runs from `1` to `Q`.
- **Suffix**: the last k characters are the payload number modulo 58^k, so the GPU computes the address checksum (a double
  SHA-256) for each key. Suffix-only therefore runs at about half the speed of a prefix search; with a prefix it is only
  tested on prefix matches (free).
- About 3.5% of addresses use a shorter encoding and are not searched for prefixes: at most that much speed, never a wrong match.
- Case-insensitive matching: the GPU tests a short list of windows / remainders (one per spelling, merged where they touch); the worker's start-up self-test plants known keys through these too, with answers from the Python reference.
- Limits: suffix up to 7 characters, 11 pattern characters in total, up to 1000 addresses per run. Mainnet, compressed keys: `1…` (P2PKH) or `bc1q…` (P2WPKH, see below).
- The puzzle kernel is a separate instantiation of the same code and is unchanged; check with `./native/build/puzzlebox-cuda --bench 20`.

## bc1q (native SegWit) addresses
- Type the characters after the fixed `bc1q`. Bech32 has **one case** (capitals are accepted and mean the same address,
  so "ignore case" does not apply) and 32 characters: digits and lower-case letters without `1`, `b`, `i`, `o`.
- Every character is exactly **32 times** harder (no first-character quirk, no shorter encoding: nothing is skipped).
  Prefix and suffix together: up to **12** characters.
- **Prefix**: the characters after `bc1q` are hash160 bits, 5 each, so a prefix is one exact numeric window (the same
  GPU test as a `1…` prefix).
- **Suffix**: the last 6 characters are the BIP173 checksum. It is affine over GF(2) in the hash160 bits, so each bit of
  a suffix character is a parity test `popcount(hash160 & row) mod 2 == bit`: 5 rows per character, a handful of AND +
  popcount instructions per key. A `bc1q` suffix search is therefore **cheaper per key** than a `1…` suffix search
  (no double SHA-256). Suffixes longer than 6 characters reach into the data part and are rows too.
- The key file holds the same compressed WIF. A wallet must be told the key is for a **SegWit** address, or it shows the
  `1…` address of the same key (empty). The file says how: Electrum / Sparrow `p2wpkh:<WIF>`, Bitcoin Core
  `importdescriptors` with `wpkh(<WIF>)`.
- Checked as for `1…`: the worker re-derives and re-encodes every hit, the app re-derives it with a separate bech32
  encoder (`app/src/reference/bech32.js`), and the worker's self-test plants keys from the Python reference
  (`native/tests/bech32_ref.py`, `gen_bkat.py` → `src/bkat.h`): prefix window, prefix + suffix, 4- and 8-character
  suffixes, three negative controls each.
- Worker command: `vanitybech <mode 1|3> <want> <duty> <nwin> <nrows> [<lo40> <hi40>]... [<row40> <bit>]...`
  (mode 1 = window, optionally with rows; mode 3 = rows only).

## Made only of, Repeated, Regexp
- **Made only of**: every character after the fixed `1` (or `bc1q`) is of the chosen kind (digits, letters of any case,
  capital letters or small letters), except at most **Others allowed** of them (0 to 40). In a `1…` address digits are `1`–`9` (base58 has no zero);
  in a `bc1q` one `0`, `2`–`9`, and its letters are all small ("Capital letters" cannot be chosen there).
- **Repeated**: the same character a number of times in a row (2 to 20), anywhere after the fixed start. Leave the
  character empty for any one (`77777777`, `zzzzzzzz`, …); a chosen one is 58 times (bc1q: 32 times) rarer.
- **Regexp**: a JavaScript regular expression, tested on the **whole** address with its `1` or `bc1q`: `^` is the start,
  `$` the end, and without them it may match anywhere. Letters, digits, `.`, sets such as `[0-9]` and `[^A-Z]`, `\d \D \w
  \s \S`, groups (also `(?:…)` and named ones), `|` and the repeats `* + ? {n} {n,} {n,m}` (lazy ones too) work; "Ignore
  upper/lower case" applies to `1…`, and a `bc1q` expression ignores case anyway. Refused, with the reason on the screen:
  back-references, look-ahead and look-behind, `\b \B \W`, `\x` and `\u` escapes, anything over 100 characters or 256
  states (`a.{20}b` would need millions), and expressions such as `(\d+)+`, `(a|\w)*` or `.*.*.*.*.*.*.*z` that would take the check
  of a found address too long.

Typical (50%) times at 400 Mkeys/s of a prefix search, the figure the tab uses before your first search (the tab shows
the figures for your GPU, and the odds per key):

| Pattern | `1…` | `bc1q…` |
|---|---|---|
| Made only of digits, 6 others | 178 days | 32 minutes |
| Made only of digits, 8 others | 12 hours | 16 seconds |
| Made only of digits, 10 others | 3.7 minutes | under a second |
| Made only of capital letters | 1.5 hours | (no capitals) |
| Made only of small letters | 6.4 hours | under a second |
| Made only of letters, any case | under a second (1 in 338 addresses) | under a second |
| One character 8 times in a row | 5.5 minutes | 2.5 seconds |
| One character 9 times in a row | 5.5 hours | 1.2 minutes |
| One character 10 times in a row | 9.5 days | 38 minutes |
| `(Satoshi\|Nakamoto)` | 5.3 minutes | (no `i` or `o` in bc1q) |

How it searches: the page compiles the pattern into a **state machine** over the address characters
(`app/src/vanity-dfa.js`, at most 256 states; "repeated" reads "same as the one before" instead of the character), and
the main process compiles it again from the wish. For `1…` addresses its odds are exact: the machine is walked over
every possible length of address (every number of leading `1`s, each with its true share of keys). For `bc1q` addresses
the last 6 characters are the checksum, worked out from the other 32; the odds count them as random, so for a pattern
that reaches into them (any "made only of" or "repeated", a regexp that can match there) they are an estimate, checked
against random addresses. For "made only of" and "repeated" the odds are checked against an independent Python count
(`native/tests/vanity_odds_ref.py`, whole numbers); a regexp's against the same pattern written another way (a class, a
prefix window, a power of 58) and against random addresses. On the GPU (`native/src/dfa.h`) each key's hash160 is
computed as for a prefix; the machine then reads the characters that hash160 alone decides (for `1…` all but the last 7
or 8 base58 digits, for `bc1q` the 32 data characters) and drops the key there when it can no longer match, which most
keys cannot. Only the others take the checksum (a double SHA-256, or the BIP173 checksum) and the rest of the walk. How
many characters to leave for after the checksum is picked per pattern from a measured cost model, so these searches run
at about 45–95% of a prefix search's speed.

How it is checked: the worker re-derives every hit on the CPU and walks the machine again over the address string; then
the app re-derives the address with its own JavaScript and checks it against the pattern with `app/src/vanity-check.js`,
which knows nothing of state machines: plain rules for "made only of" and "repeated", JavaScript's own RegExp for a
regexp. A wrong machine, from the compiler or the GPU, can miss addresses but cannot let a wrong one through. The
self-test builds machines from known addresses (`native/tests/gen_dkat.py` → `src/dkat.h`) and must find the planted keys:
64 cases at every cut, on every start.

Key files say what was searched for: `pattern: kind=only class=digits except=10`, `kind=repeat run=8 char=any` (or the
character), `kind=regexp source="(Satoshi|Nakamoto)"`, with ` ignore-case=yes` and ` type=p2wpkh` where they apply; a
starts / ends with search writes `prefix=… suffix=…` as before.

Worker command: `vanitydfa <atype 0|1> <want> <duty> <cut> <rep 0|1> <nstate> <nsym> <start> <accept> <cls|-> <next>`:
`1…` or `bc1q`; the characters left for after the checksum (0, 7 or 8; bc1q 0 or 6); whether symbols are "same as the
one before"; the number of states and of symbols; the start state (after the fixed start); one `0`/`1` per state for
accepting; the symbol of each alphabet character as hex bytes (`-` with rep); the next-state table as hex bytes.

## Tests
`npm run test:js` (pattern maths and odds against Python vectors, the pattern check, main-process logic against the real
worker, the page on a fake DOM, page wiring), `make -C native test` (worker protocol incl. vanity and pattern-machine
sessions, checked by the Python reference), `npm run test:mutation-vanity`, `native/tests/mutation_test.sh`.
Regenerate vectors: `cd native/tests && python3 gen_vkat.py && python3 gen_bkat.py && python3 gen_dkat.py && python3 gen_vanity_vectors.py ../../test/fixtures/vanity-vectors.json`.
