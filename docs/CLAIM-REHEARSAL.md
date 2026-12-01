# Claim rehearsal

The claim runs once, with a prize on the line. `npm run rehearse` runs the **real production claim code** (the vendored
signing libraries, `buildSignedTx`, `buildShieldTx`, `orchestrateClaim`, `giftWrapClaim`) on a throwaway key against
synthetic UTXOs that copy the real prize's size (same number of inputs, same values, the whole prize paid to one address),
then checks the result with an independent implementation of the Bitcoin rules. It needs **no money** and makes
**no network requests**: every pool and relay call is replaced by a recorder, and the test suite proves this by running it with
all network access forbidden.

```bash
npm run vendor:claim     # once (see CLAIM-LIBS.md); the rehearsal refuses to run on unvendored libraries
npm run rehearse         # about 10 seconds
npm run rehearse -- --dest <your own address>     # rehearse with the address you will really use
```
Run it after any change to the claim code or to the libraries (it is also part of `npm test` once vendored, via the stand-ins).

## What it checks

1. **Libraries.** They load from `app/vendor` and verify against `MANIFEST.json`.
2. **Full-size inputs.** A throwaway key, and 6 synthetic UTXOs with the snapshot's exact values.
3. **Production builders, verified independently**, for the standard and the Shield variant, for each destination type
   (P2PKH, P2SH, P2WPKH, P2WSH, P2TR, and the default-payout-address fallback). The verifier (`scripts/tx-verify.mjs`) does not
   trust the library: it parses the raw bytes, recomputes every input's sighash, validates each DER signature strictly,
   requires SIGHASH_ALL and low-S, verifies each ECDSA signature with the repo's own reference curve code, recomputes the
   txid, checks that inputs = outputs + fee, that the outputs are exactly the expected set (one output: everything minus the
   fee to the destination; the Shield variant adds only Shield's fee output and pays nothing on chain), and that the fee rate is in a sane band (so a bug cannot burn the prize in fees).
4. **The orchestrator**, with pools replaced by recorders: pools up (Slipstream gets exactly the standard transaction, Shield
   exactly the Shield one, the relay copy is published and decrypts), pools down (the manual-claim fallback appears, the relay copy is
   still produced), offline (queued, nothing submitted), and no payout address set. In every case the decrypted payload is
   scanned for the private key in any form (hex of any width, decimal, WIF): it must never be there.
5. **The relay copy to the real recipient** is built locally (never published) and checked: kind 1059, tagged to `CLAIM_NPUB`,
   well-formed ids and signature, randomized recent timestamp, size well under relay limits.

## Reading a failure

A failed line names the check and, for transactions, which input failed. The most important ones:
"ECDSA signature VERIFIES" (a signature would be rejected by the network), "outputs are exactly the expected set" (money
would go somewhere unexpected), "fee rate ... within" (too low to confirm, or a runaway fee), "NEVER contains the private key".
Any failure means: do not rely on the claim path until it is understood.

A note on the fee band: the app's size estimator assumes 34-byte outputs, so for destinations with larger outputs (P2WSH,
P2TR) the real fee rate comes out about 0.6% under the 69 sat/vB target. The rehearsal accepts 68 to 72 and prints the
actual rate; this is expected, harmless for relay, and visible in the report.

## What was verified, and what was not

Verified here: the verifier against transactions built and signed by an **independent Python implementation** (a valid one
passes every check; each of 9 deliberately broken ones is caught by exactly the right check), and against published address
vectors; the rehearsal script end to end against **stand-in** libraries, including four deliberately broken signers
(high-S, a corrupted signature, a stolen extra output, a wrong key), each of which makes it fail on the right check.

**Not verified here:** the rehearsal has not been run against the real vendored libraries (no network in the build
environment). Your first `npm run rehearse` is that test. If it fails on something that looks like a mistake in the rehearsal
itself rather than in the claim, send me the output.

## What it cannot show

What the real pools and relays will do: whether Shield or Slipstream accept and mine the transaction, how long it takes, and
whether the relays store the event. That needs the **funded rehearsal** below.

## Claim drill (in the app)

The same rehearsal runs from the app: tray menu > **Run claim drill**, or the **Run claim drill** button under the
Payout notice (desktop app with the native engine). It runs in a separate process started with `scripts/no-network.mjs`,
which makes every network API throw, so it cannot reach the network even by mistake. When a valid payout address is set,
the transactions pay that address (as `--dest` above), so the drill rehearses the claim you would really get; otherwise
the test addresses are used. The result shows in a dialog or under the button; the full report (every check) is saved,
readable only by you, in `~/.config/BTC Puzzle Box/claim-drills/`, and the last result is shown in the tray menu.
Run it after installing a new version, and now and then: it takes a few seconds.

## Funded rehearsal (real money, small amounts)

`scripts/funded-rehearsal.mjs` runs the same claim path for real on a throwaway key holding a small UTXO **you** fund. It
is the claim exactly as it is: the whole UTXO, minus the fee, goes to `--dest` in one output; Shield is paid its fee in a
second output of its own variant; the relay copy goes to `CLAIM_NPUB`.

```bash
npm run rehearse:funded -- key
#   -> a throwaway key in ~/.config/puzzlebox/funded-rehearsal/key.json (0600) and the 1... address to fund.
#      Send it e.g. 50000 sats from your wallet and wait for one confirmation.
npm run rehearse:funded -- build --dest <your address> --txid <funding txid>
#   -> DRY RUN. Reads the funding tx, live fee quotes and Shield's /info (public GETs), builds both variants with the
#      production code, verifies them with scripts/tx-verify.mjs, prints every output and fee, writes plan.json.
npm run rehearse:funded -- submit --yes-spend-real-bitcoin
#   -> THE ONLY STEP THAT SPENDS: orchestrateClaim with the real Shield, Slipstream and relays.
npm run rehearse:funded -- watch
#   -> the app's own claim watcher (app/src/claim-watch.js) follows both variants and the funding output every 60 s
#      (--interval <s>, at least 10) until one variant has 6 confirmations. It warns at 3/6/12 blocks without a
#      confirmation, and stops at once if the funding output is spent by a transaction that is neither variant.
#      Ctrl-C is safe: the state is in watch.json (0600) and the next `watch` resumes it. Public GETs only.
npm run rehearse:funded -- status
#   -> a single check: which variant was mined (public GETs).
```

What `submit` refuses, before anything leaves: a plan that does not add up (payout + fee = funding) or comes from an older
version of the tool; a
funding output that is no longer unspent or not the planned one; a standard variant that does not pay exactly the planned
single output and amount at the planned fee rate (re-verified independently: signatures, inputs, outputs, fee); a Shield
variant that does not pay everything but Shield's fee to `--dest`, pays anything on chain, or whose Shield fee is more than twice the one shown at build time
(Shield's tier is live). The relay copy is published only if at least one variant passed, and it says
`rehearsal: true`, "FUNDED REHEARSAL, NOT A PRIZE CLAIM". It never contains the key (checked in the test).

Rough costs at 69 sat/vB with one input: the standard variant (192 vB) pays about 13250 sats in fee; the Shield variant pays
Shield `feerate x 226` sats. Whatever is left goes to `--dest`, so from e.g. 50000 sats about 36750 comes back. If
both pools refuse, the funds stay at the throwaway address and `key.json` (WIF) spends them from any wallet.

Tests: `test/funded-rehearsal.test.mjs` (stand-in libraries, fake explorer/pools/relays, real network blocked) and
`npm run test:mutation-funded`.
