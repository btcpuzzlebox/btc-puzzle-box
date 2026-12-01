> **A dated record.** This review was written for v4.0.2; the open items are tracked in [SECURITY.md](../SECURITY.md) under *Known limitations*.
>
> **Status at 4.28.0 (2026-11-30).** Each finding, checked against the code now:
>
> | Finding | Now |
> |---|---|
> | Stale UTXO snapshot | **Fixed** in 4.0.2: `app/src/utxo-refresh.js` re-reads and checks the inputs before a claim. |
> | Disclosure vs. developer output | **Gone.** There is no developer output: the whole prize, minus the fee, pays the user's payout address. |
> | Claim libraries fetched from esm.sh at hit time | **Fixed.** Vendored in `app/vendor/` (`npm run vendor:claim`, checked by `vendor:check`); esm.sh is only a fallback when they were never vendored, and the app warns about it. |
> | Pool reliability, no playbook for an unmined claim | **Mitigated.** Two pools in parallel, the desktop app retries a claim in progress until a pool accepts it (`electron/claim-supervisor.js`), and claim watch warns after 3, 6 and 12 blocks with escalating advice (CLAIM-WATCH.md). A third private route is still open. |
> | Offline queue sends the standard hex to Shield's RPC | **Open** in the browser and WebGPU path: whether Shield mines a transaction that does not pay its fee output is still unverified. The desktop claim supervisor submits to both pools. |
> | Queue entry holds the private key | **Fixed:** the entry holds no key (`claim-orchestrator.js`). |
> | Found key unencrypted in localStorage | **Open, deliberate:** the key found is kept so it is never lost; the page says where it is. The claim key itself is now sealed with DPAPI on Windows (after 4.28.0). |
> | Encrypted copy said to go "to the developer" | **Fixed** in comments and one on-screen banner: the copy goes to the install's own claim key. |
>
> The rest of this file is the original review, kept as written.

# BTC Puzzle Box v4.0.2: code review, performance, claim check

Scope: the `kfix.zip` you sent (app logic + the Electron wrapper). Nothing here could be run on a GPU
or against live services (sandbox has neither), so each item says whether it was **verified**
(executed here), **reasoned** (from reading code), or **unmeasured** (needs your hardware).

## 1. Is the claim workable?

**Short answer: the design is sound and the mechanics check out, but it had one real weakness (a stale
UTXO snapshot) which I fixed, and a few things can only be proven by a live dry run.**

### Verified
- **Snapshot integrity.** All 6 UTXOs in `puzzle-utxos.js`: each `prevTxHex` hashes to its `txid`, the
  referenced output pays `1PWo3J...` (P2PKH `f6f5431d...`), and the value matches. Total 7.10104957 BTC.
- **Amount math** (on the real snapshot): standard variant fee 66,654 sats (966 vB estimate x 69),
  user output 6.00000000 BTC, developer output 1.10038303 BTC. Real vsize is about 957 vB, so the
  effective rate is about 69.6 sat/vB, i.e. the estimator errs on the safe side. Dust branch is correct.
- **Key persistence order** (key saved before anything that can fail), **deadlines** on every network
  step, **never-public-mempool** rule, and the **hit re-verification on the CPU** are all as designed.

### Fixed in this version
1. **Stale snapshot (new `app/src/utxo-refresh.js`, wired into `runClaim`).** The snapshot is from
   2026-07-05. A press article ~2 months later reports 7.10182686 BTC at the address, i.e. about
   **77,729 sats more than your snapshot**, so inputs have changed since capture. If the owner ever
   spends or consolidates a snapshot UTXO, every claim built from it is an invalid double-spend and no
   pool can mine it, with no fallback. The new module asks mempool.space for the current set
   (address-only lookups: no key, pubkey or tx leaves the machine), then **independently validates each
   input** (prev tx hashes to its txid, the vout pays the target script, value matches), drops sub-dust
   and unconfirmed outputs, and **falls back to the snapshot on any failure, timeout or implausible
   total**. 7 tests (`npm test`, 10 in total with the existing ones) cover: unchanged, spent input, new deposit, lying API, offline, empty,
   below-payout total, hang. Tested with a mocked API plus your real snapshot; **not tested against the
   live API**.
2. **Disclosure mismatch.** `index.html` told users the remainder goes to `0000`, while the transaction
   pays `DEFAULT_PAYOUT_ADDRESS`. The page now renders the real address from `config.js` at load. A user
   disclosure and the actual output must come from the same constant.
3. `package.json` had `homepage: .../YOUR_USERNAME/crackpot`; removed.

### Remaining risks (not code bugs; decide consciously)
- **Pool reliability is unproven.** Your own dry run: Shield accepted a tx and did not mine it for 64
  blocks. While it sits unmined, the pubkey is known to the pool operators, and for a 2^70 range a known
  pubkey falls to Pollard's kangaroo on one GPU in roughly minutes to hours (your own comments say the
  same). Two pools in parallel is the right mitigation. A third private route, and a documented
  "if unconfirmed after N blocks, do X" playbook, would reduce the exposure further.
- **Third-party code handles the key at the worst moment.** `prize-claim.js` imports
  `@scure/btc-signer` and `nostr-tools` from esm.sh at hit time. Version pins do not make esm.sh's built
  output immutable, so (a) an outage or block stops the claim build, and (b) a compromised response
  would run with your private key in scope. Recommended: vendor both libraries into `app/vendor/`
  (`esbuild --bundle --format=esm`, pinned in `package-lock.json`) and import locally. In Electron this is
  free because the app is served locally and works offline. I did not do it here because it needs
  `npm install` from the registry, which is unavailable in this sandbox.
- **Offline queue submits the *standard* hex to Shield's RPC** (`claim-queue.js`), but Shield's fee model
  is a fee output with 0 on-chain fee. Whether Shield mines a tx that does not pay its output is unverified.
  Slipstream is the safe half of that pair.
- **`claim-queue.js` header says the queue entry does not hold the private key,** but
  `claim-orchestrator.js` puts `privHex` into `queueEntry`. The key is also stored deliberately in
  `recoveredKeys`, so nothing new leaks, but the comment is wrong. Either drop `privHex` from the entry
  or fix the comment.
- The key lives unencrypted in localStorage (Electron: `~/.config/BTC Puzzle Box/`). Deliberate, but worth one
  line in the UI.
- Referenced but **missing from the zip**: `sw.js`, `docs/`, `scripts/` (capture-utxos, verify-claim-key).
  Re-run `scripts/capture-utxos.mjs` before every release.

### Do this before you rely on it
A dry run of the *whole* path with a throwaway key and a tiny test UTXO on mainnet (the refresh code
works against any address if you temporarily point `TARGET_ADDRESS` and the snapshot at it).

## 2. Performance

### Where the time goes (reasoned from the code)
The search kernel is already a strong design: affine batch addition around a centre point, one Fermat
inverse per 257 keys (Montgomery's trick), both P+kG and P-kG from each inverse, fully specialised
SHA-256/RIPEMD-160. Per key that is roughly 1 mul + 1 sqr + 1 mul (y for parity) + ~1.5 mul (batch inverse
share) + ~1 (Fermat share) + the two hashes. The field multiply (`mul32` built from four 16x16 products, 64
per multiply, plus `mod_p`) dominates.

The host loop is not a bottleneck: the code's own measurements put the gap between dispatches at ~2 ms
on a ~250 ms dispatch (<1%), and a CPU chunk is prepared while the GPU runs. **Double-buffering the
dispatches would gain about 1% and risk the TDR-recovery logic. Not worth it.**

### Ranked opportunities
| # | Change | Expected gain | Risk | Status |
|---|--------|---------------|------|--------|
| 1 | **Per-GPU autotune** (workgroup size 32/64/128/256, `BATCH_HALF` 64/128/192, dedicated squaring on/off). Every experiment in your comments was measured on an Apple M1 (Metal). NVIDIA/AMD under Vulkan have different register files and compilers, so the optimum can differ. Squaring in particular: you measured -4% on Tint/M1 and +9% on naga, so retest on NVIDIA/AMD. | 10-40%, unmeasured | Low (suite re-validates on the new fingerprint) | **Needs your GPU** |
| 2 | `mul977` in `mod_p` (two multiplies instead of four, 8+1 call sites) | ~3-5% of field-mul cost, unmeasured | Low | `patches/mul977-optional.patch`, **not applied**. Equivalent to `mul32(x,977)` and BigInt on 5,000,010 inputs (verified); apply, let the 47-test suite pass, A/B the keys/s meter |
| 3 | 13-bit-limb field arithmetic (20 limbs, ~400 mul-add, no per-product splitting; the approach I recall from the ZPrize WebGPU MSM entries, please verify) | possibly 1.5-2x on field mul, unmeasured | High: rewrite of the core, needs the full suite and GPU | Not attempted |
| 4 | Native sidecar (CUDA/Vulkan compute with `mul.hi`/carry intrinsics) instead of WGSL | order of 10-50x on NVIDIA by public tool figures, unmeasured by me | Large scope | Only if raw speed on your own hardware is the goal |

I deliberately did **not** change the kernel blind: a silent miscompile is a missed key, and I cannot run a GPU here.

### Ubuntu/Electron specifics
- **Hybrid laptops (Intel/AMD iGPU + NVIDIA):** the app already requests `high-performance`, but check the
  adapter name in the tray menu. If it shows the iGPU, launch with
  `__NV_PRIME_RENDER_OFFLOAD=1 __VK_LAYER_NV_optimus=NVIDIA_only puzzlebox` (or `DRI_PRIME=1` on AMD).
  An iGPU is typically 5-20x slower.
- Run hidden in the tray: a visible window competes for the same GPU with page compositing and CSS animation.
- The Electron binary was **not downloaded** in the `node_modules` you sent (`node_modules/electron/dist`
  missing, `dist/` empty), so `npm start` would fail with "Electron failed to install correctly". Run
  `node node_modules/electron/install.js` (or `npm rebuild electron`, or reinstall without `--ignore-scripts`).

### Perspective on the odds
Using your own measured M1 figure of ~7 MK/s: sweeping 2^70 keys takes about 5 million years for one
machine; at 100 MK/s about 374,000 years, i.e. roughly a **1-in-374,000 chance per machine-year**. A 10-40%
speedup does not change that materially. Only orders of magnitude (more machines, or #4) do. It is worth
saying clearly in the UI, which "World's Worst Lottery" already does.

## 3. Files changed in this version
- `app/src/utxo-refresh.js` (new), `test/utxo-refresh.test.js` (new, 7 tests), `npm test` runs all 10 tests
- `app/src/main.js`: imports `DEFAULT_PAYOUT_ADDRESS`, fills the disclosure, calls `refreshUtxos` before the claim
- `app/index.html`: disclosure uses `<code id="dev-address">`
- `package.json`: removed placeholder `homepage`; `test` script lists both test files
- `patches/mul977-optional.patch` (not applied)
