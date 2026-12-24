# Vanity address search

The **Vanity** tab at the top of the main window (or tray menu → **Vanity address search…**, which opens that tab). It
needs the native CUDA engine. Switching tabs stops nothing: the puzzle search and the vanity search each keep running
(a dot on the tab says so), but the GPU runs one search at a time. If the puzzle search holds it, the Vanity tab says so,
and **Stop puzzle search** there stops it, using the Search tab's own Stop, so Start can be pressed.

## Using it
0. Choose the **address type**: `1…` (legacy P2PKH) or `bc1q…` (native SegWit P2WPKH, cheaper to spend from). The
   `bc1q` rules are in [their own section](#bc1q-native-segwit-addresses) below; the rest of this list is about `1…`.
1. Type the wanted **prefix** (after the fixed `1`), a **suffix**, or both. Upper and lower case are different letters; Base58 has no `0 O I l`.
2. Tick **Ignore upper/lower case** to accept any spelling (`bit` finds `1Bit…`, `1BIT…`, `1bIt…`). It is easier by the number of spellings (2 per letter that exists in both cases), and limited to what the worker takes: up to 32 address windows and 64 suffix remainders. Letters whose other case is not base58 (`i`, `o`, `l`) have one spelling; and the first letter after the `1` can only be `1`–`Q` (so `a`–`z` cannot start an address, `A`–`Q` can).
3. The page shows the odds per key and the typical (50%) and almost-sure (90%) time. The speed it assumes is your measured
   speed from the last run, or 400 Mkeys/s until there is one. Every extra character makes it 58 times harder.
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
- The worker's self-test now also plants known keys (answers from an independent Python implementation) through all three
  vanity kernels, plus negative controls, on every start.

## How it searches
- **Prefix**: all addresses starting with a prefix have their hash160 in one numeric window, which the GPU tests (cheap).
  A prefix is somewhat easier than 58^n because the first character after `1` only runs from `1` to `Q`.
- **Suffix**: the last k characters are the payload number modulo 58^k, so the GPU computes the address checksum (a double
  SHA-256) for each key. Suffix-only is therefore a bit slower per key; with a prefix it is only tested on prefix matches (free).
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

## Tests
`npm run test:js` (pattern maths against Python vectors, main-process logic against the real worker, page wiring),
`make -C native test` (worker protocol incl. vanity sessions, checked by the Python reference), `npm run test:mutation-vanity`.
Regenerate vectors: `cd native/tests && python3 gen_vkat.py && python3 gen_bkat.py && python3 gen_vanity_vectors.py ../../test/fixtures/vanity-vectors.json`.
