# Vanity address search

Tray menu → **Vanity address search…** (or the "Vanity addresses" link in the main window). It opens its own window; the
puzzle page keeps running untouched. It needs the native CUDA engine.

## Using it
1. Type the wanted **prefix** (after the fixed `1`), a **suffix**, or both. Upper and lower case are different letters; Base58 has no `0 O I l`.
2. The page shows the odds per key and the typical (50%) and almost-sure (90%) time. The speed it assumes is your measured
   speed from the last run, or 400 Mkeys/s until there is one. Every extra character makes it 58 times harder.
3. **Start search**. **Stop** ends it. **How many** sets how many addresses to find before it stops by itself.
4. Found addresses appear in the block at the bottom, with Copy key / Copy address / Show key. Closing the window stops a
   running search; minimising keeps it running.

## Where the keys are
Each address is written to its own file the moment it is verified, **before** the page is told:

    ~/.config/krackpot/vanity-keys/VANITY-<address>-<time>.txt      (folder 0700, file 0600, never overwritten)

The file holds the address, the private key as **WIF** (compressed; any wallet's "import private key" takes it) and as hex.
"Open keys folder" opens it. Back these files up: lose one and the address is gone. Anyone who can read one can spend from it.

## What is guaranteed, and how it is checked
- Keys are **full 256-bit**: every chunk uses a fresh random 255-bit base plus a random window position, so a vanity key is
  as unguessable as any other.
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
- Limits: suffix up to 7 characters, 11 pattern characters in total, up to 1000 addresses per run. Mainnet `1…` (P2PKH, compressed key) only.
- The puzzle kernel is a separate instantiation of the same code and is unchanged; check with `./native/build/krackpot-cuda --bench 20`.

## Tests
`npm run test:js` (pattern maths against Python vectors, main-process logic against the real worker, page wiring),
`make -C native test` (worker protocol incl. vanity sessions, checked by the Python reference), `npm run test:mutation-vanity`.
Regenerate vectors: `cd native/tests && python3 gen_vkat.py && python3 gen_vanity_vectors.py ../../test/fixtures/vanity-vectors.json`.
