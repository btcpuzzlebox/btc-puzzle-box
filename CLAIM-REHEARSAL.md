# Claim rehearsal

The claim runs once, with a prize on the line. `npm run rehearse` runs the **real production claim code** (the vendored
signing libraries, `buildSignedTx`, `buildShieldTx`, `orchestrateClaim`, `giftWrapClaim`) on a throwaway key against
synthetic UTXOs that copy the real prize's size (same number of inputs, same values, the real 6 BTC payout, the real developer
address), then checks the result with an independent implementation of the Bitcoin rules. It needs **no money** and makes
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
   (P2PKH, P2SH, P2WPKH, P2WSH, P2TR, and the developer-address fallback). The verifier (`scripts/tx-verify.mjs`) does not
   trust the library: it parses the raw bytes, recomputes every input's sighash, validates each DER signature strictly,
   requires SIGHASH_ALL and low-S, verifies each ECDSA signature with the repo's own reference curve code, recomputes the
   txid, checks that inputs = outputs + fee, that the outputs are exactly the expected set (6 BTC to the destination, the rest
   to the developer, plus the Shield fee output), and that the fee rate is in a sane band (so a bug cannot burn the prize in fees).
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
whether the relays store the event. That needs a **funded rehearsal**: a throwaway key with a small real UTXO, the same builders
with a scaled payout, submitted for real. It is best done after the confirmation-watching work (so there is something to
watch), and it is not part of this tool.
