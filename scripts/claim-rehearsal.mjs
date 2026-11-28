#!/usr/bin/env node
// CLAIM REHEARSAL: runs the REAL production claim code (the vendored signing libraries, buildSignedTx / buildShieldTx,
// orchestrateClaim, giftWrapClaim) on a throwaway key against synthetic UTXOs that mirror the real prize's size, then
// checks the output with an independent verifier (scripts/tx-verify.mjs). It involves NO money and makes NO network
// requests: every pool and relay call is replaced by a recorder. Run it after any change to the claim code or its libraries.
//
//   npm run rehearse                     human-readable report
//   node scripts/claim-rehearsal.mjs --json | --allow-cdn | --dest <your address> | --report <file>
//
// What it proves: that the code which will build and sign the prize transaction produces transactions that a separate
// implementation of the Bitcoin rules accepts (every signature valid, right outputs, sane fee, all destination address
// types), that the orchestrator wires the standard and Shield variants and the relay copy correctly in each situation
// (pools up, pools down, offline), that the relayed payload decrypts and never contains the private key.
// What it cannot prove: what the real pools or relays will do. That needs a funded rehearsal (see CLAIM-REHEARSAL.md).
import fs from "node:fs";
import { addressToScript, parseTx, verifySpend } from "./tx-verify.mjs";
import { containsKey, hexOf, p2pkhScriptFor, randomScalar, syntheticUtxos } from "./rehearsal-lib.mjs";
import { PUZZLE_UTXOS } from "../app/src/puzzle-utxos.js";
import { TARGET_ADDRESS, DEFAULT_PAYOUT_ADDRESS, CLAIM_NPUB } from "../app/src/config.js";
import { claimLibsPreflight, loadNostrTools } from "../app/src/claim-libs.js";
import { privToAddress } from "../app/src/reference/address.js";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const JSON_MODE = flag("--json");

const results = [];
let section = "";
const out = (s) => { if (!JSON_MODE) console.log(s); };
const head = (t) => { section = t; out(`\n== ${t}`); };
const check = (name, ok, detail = "") => {
  results.push({ section, name, ok: !!ok, detail: String(detail) });
  out(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
  return !!ok;
};
const attempt = async (what, fn) => {
  try { return await fn(); } catch (e) { check(`${what}: runs without an exception`, false, String((e && e.message) || e).slice(0, 220)); return undefined; }
};
const finish = (code) => {
  const failed = results.filter((r) => !r.ok);
  const ok = failed.length === 0 && code === 0;
  const summary = `${results.length - failed.length}/${results.length} checks passed${ok ? "" : `; ${failed.length} FAILED`}`;
  if (JSON_MODE) console.log(JSON.stringify({ ok, summary, results }));
  else {
    console.log(`\n${ok ? "REHEARSAL PASSED" : "REHEARSAL FAILED"}: ${summary}`);
    console.log("No money was involved and nothing was sent over any network.");
    if (!ok) for (const f of failed) console.log(`  - [${f.section}] ${f.name}${f.detail ? ` (${f.detail})` : ""}`);
  }
  const rp = opt("--report");
  if (rp) fs.writeFileSync(rp, results.map((r) => `${r.ok ? "PASS" : "FAIL"}  [${r.section}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`).join("\n") + `\n\n${summary}\n`);
  process.exit(ok ? 0 : 1);   // explicit: the orchestrator's deadline timers would otherwise keep the process alive
};

const USER_DESTS = [["P2PKH", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2"], ["P2SH", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"],
  ["P2WPKH", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"], ["P2WSH", "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3"],
  ["P2TR", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"]];
const DESTS = opt("--dest") ? [["your address", opt("--dest")]] : [...USER_DESTS, ["the developer address (no payout address set)", DEFAULT_PAYOUT_ADDRESS]];
const SHIELD_ADDR = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";   // stands in for Shield's fee address (the real one comes from /info)

// ---------------------------------------------------------------- 1. libraries
head("1. claim libraries (production loader)");
const pre = await claimLibsPreflight();
check("libraries come from app/vendor and verify against MANIFEST.json", pre.mode === "vendored" && pre.ok,
  `mode ${pre.mode}${pre.problems && pre.problems.length ? `: ${pre.problems.join("; ")}` : ""}`);
if (pre.mode !== "vendored" && !flag("--allow-cdn")) {
  out("\n  Run `npm run vendor:claim` first (or pass --allow-cdn to rehearse with the CDN libraries, which needs the network).");
  finish(1);
}
const claim = await attempt("importing prize-claim.js (loads the signing libraries)", () => import("../app/src/prize-claim.js"));
const orch = await attempt("importing claim-orchestrator.js", () => import("../app/src/claim-orchestrator.js"));
const relay = await attempt("importing claim-relay.js", () => import("../app/src/claim-relay.js"));
const nostr = await attempt("loading nostr-tools", () => loadNostrTools());
if (!claim || !orch || !relay || !nostr) finish(1);
const USER = claim.USER_PAYOUT_SATS, RATE = Number(claim.FEE_RATE_SAT_PER_VB);

// ---------------------------------------------------------------- 2. throwaway key and full-size UTXOs
head("2. throwaway key and full-size synthetic UTXOs");
const priv = randomScalar(), privHex = priv.toString(16).padStart(64, "0");
const addr = await privToAddress(priv);
check("throwaway address is P2PKH, the same kind as the puzzle's", addr.startsWith("1"), addr);
check("its script equals the script the synthetic UTXOs pay", hexOf(addressToScript(addr)) === hexOf(p2pkhScriptFor(priv)));
const snapshot = PUZZLE_UTXOS.addresses[TARGET_ADDRESS];
const utxos = syntheticUtxos(snapshot.map((u) => u.value), priv);
const total = utxos.reduce((a, u) => a + BigInt(u.value), 0n);
check("UTXOs mirror the real prize snapshot (same count and values)", utxos.length === snapshot.length && total === snapshot.reduce((a, u) => a + BigInt(u.value), 0n), `${utxos.length} inputs, ${total} sats`);

// ---------------------------------------------------------------- 3. production builders, verified independently
head("3. production transaction builders, verified by an independent implementation");
const verifyVariant = (label, built, expectOutputs, minFeeRate, maxFeeRate) => {
  const v = verifySpend({ rawHex: built.hex, reportedTxid: built.txid, utxos, expectOutputs, minFeeRate, maxFeeRate });
  const bad = v.checks.filter((c) => !c.ok);
  check(`${label}: all ${v.checks.length} independent checks pass`, bad.length === 0,
    bad.length ? bad.map((c) => `${c.name}: ${c.detail}`).join(" | ").slice(0, 400) : `fee ${v.fee} sats, ${v.vsize} vB, ${v.feeRate.toFixed(2)} sat/vB`);
  return v;
};
const devScript = addressToScript(DEFAULT_PAYOUT_ADDRESS);
for (const [kind, dest] of DESTS) {
  const std = await attempt(`standard variant to ${kind}`, () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos }));
  if (std) {
    // 68, not 69: the app's size estimator assumes 34-byte outputs, so taproot/P2WSH destinations come out about 0.6% under target
    const v = verifyVariant(`standard variant -> ${kind}`, std, [{ script: addressToScript(dest), value: USER }, { script: devScript }], RATE - 1, RATE + 3);
    check(`standard -> ${kind}: reported amounts agree with the verified transaction`, std.fee === Number(v.fee) && BigInt(std.userAmount) === USER && BigInt(std.totalInput) === total, `fee ${std.fee}, user ${std.userAmount}`);
  }
  const sh = await attempt(`Shield variant to ${kind}`, () => claim.buildShieldTx({ privBigInt: priv, userAddress: dest, utxos, shieldAddress: SHIELD_ADDR, shieldFeerateSatPerVb: 12 }));
  if (sh) {
    const v = verifyVariant(`Shield variant -> ${kind}`, sh,
      [{ script: addressToScript(dest), value: USER }, { script: devScript }, { script: addressToScript(SHIELD_ADDR), value: BigInt(sh.shieldFee) }], 0, 2);
    check(`Shield -> ${kind}: fee is paid in the Shield output, almost nothing on chain`, sh.shieldFee > 0 && v.fee <= 2000n, `shield fee ${sh.shieldFee}, on-chain ${v.fee}`);
  }
}

// Dynamic fee: the same production builder at other rates, still verified independently.
for (const rate of [20, 150, 1000]) {
  const dyn = await attempt(`standard variant at ${rate} sat/vB`, () => claim.buildSignedTx({ privBigInt: priv, userAddress: DESTS[0][1], utxos, feeRateSatPerVb: rate }));
  if (dyn) {
    const v = verifyVariant(`dynamic fee ${rate} sat/vB (P2PKH)`, dyn, [{ script: addressToScript(DESTS[0][1]), value: USER }, { script: devScript }], rate * 0.99 - 1, rate * 1.02 + 3);   // the size estimate is ~1% conservative, so the paid rate lands slightly above the request
    check(`dynamic fee ${rate} sat/vB: reported rate and amounts agree`, dyn.feeRateSatPerVb === rate && dyn.fee === Number(v.fee) && BigInt(dyn.userAmount) === USER, `fee ${dyn.fee}`);
  }
}
{
  let refused = false;
  try { claim.buildSignedTx({ privBigInt: priv, userAddress: DESTS[0][1], utxos, feeRateSatPerVb: 6000 }); } catch { refused = true; }
  check("dynamic fee: a rate above the 5000 sat/vB ceiling is refused by the builder", refused);
}

// Scaled payout (used only by the funded rehearsal): the default must be byte-for-byte the 6 BTC claim, and a small
// payout from a small UTXO must still pass every independent check.
{
  const dest = DESTS[0][1];
  const a = await attempt("standard variant with the default payout", () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos }));
  const b = await attempt("standard variant with an explicit 6 BTC payout", () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos, userPayoutSats: USER }));
  // compared on the parsed transaction (inputs, outputs, amounts, fee), so a non-deterministic signer cannot mask a difference or fake one
  const shape = (t) => { const x = parseTx(t.hex); return JSON.stringify({ i: x.inputs.map((i) => `${i.txid}:${i.vout}`), o: x.outputs.map((o) => `${hexOf(o.script)}:${o.value}`), fee: t.fee, user: t.userAmount, dev: t.devAmount }); };
  check("scaled payout: omitting it builds exactly the 6 BTC claim (same inputs, outputs, amounts and fee)", a && b && shape(a) === shape(b) && BigInt(a.userAmount) === USER);
  const small = syntheticUtxos([60000], priv), P = 20000n;
  const sStd = await attempt("standard variant, 20000 sat payout from a 60000 sat UTXO", () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos: small, userPayoutSats: P }));
  if (sStd) {
    const v = verifySpend({ rawHex: sStd.hex, reportedTxid: sStd.txid, utxos: small, expectOutputs: [{ script: addressToScript(dest), value: P }, { script: devScript }], minFeeRate: RATE - 1, maxFeeRate: RATE + 3 });
    check(`scaled payout, standard: all ${v.checks.length} independent checks pass`, v.ok, v.ok ? `fee ${v.fee} sats, dev ${sStd.devAmount}` : v.checks.filter((c) => !c.ok).map((c) => c.name).join(" | "));
  }
  const sSh = await attempt("Shield variant, 20000 sat payout", () => claim.buildShieldTx({ privBigInt: priv, userAddress: dest, utxos: small, userPayoutSats: P, shieldAddress: SHIELD_ADDR, shieldFeerateSatPerVb: 12 }));
  if (sSh) {
    const v = verifySpend({ rawHex: sSh.hex, reportedTxid: sSh.txid, utxos: small, expectOutputs: [{ script: addressToScript(dest), value: P }, { script: devScript }, { script: addressToScript(SHIELD_ADDR), value: BigInt(sSh.shieldFee) }], minFeeRate: 0, maxFeeRate: 2 });
    check(`scaled payout, Shield: all ${v.checks.length} independent checks pass`, v.ok, v.ok ? `shield fee ${sSh.shieldFee}` : v.checks.filter((c) => !c.ok).map((c) => c.name).join(" | "));
  }
  let refused = false;
  try { claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos: small, userPayoutSats: 546n }); } catch { refused = true; }
  check("scaled payout: a payout at the dust limit is refused", refused);
}

// ---------------------------------------------------------------- 4. orchestrator, pools replaced by recorders
head("4. orchestrator end to end (pools and relays replaced by recorders)");
const recipientSK = nostr.generateSecretKey();
const recipientHex = nostr.getPublicKey(recipientSK);
const rec = { shield: [], slip: [], published: [] };
const deps = (mode) => ({
  getShieldInfo: async () => ({}),
  chooseTier: () => ({ address: SHIELD_ADDR, feerateSatPerVb: 12 }),
  submitShield: async (h) => { rec.shield.push(h); if (mode === "fail") throw new Error("rehearsal: Shield refused"); return { txid: parseTx(h).txid }; },
  submitSlipstream: async (h) => { rec.slip.push(h); if (mode === "fail") throw new Error("rehearsal: Slipstream refused"); return { txid: parseTx(h).txid }; },
  wrap: (payload, o) => relay.giftWrapClaim(payload, { ...o, recipientHex }),
  publish: async (w) => { rec.published.push(w); return { anyAccepted: true, perRelay: {}, eventId: w.id }; },
});
const input = (online, dest = DESTS[0][1], fell = false) => ({ priv, privHex, addr, destination: dest, fellBackToDev: fell, utxos, online });
const decrypt = (wrap) => { const rumor = nostr.nip59.unwrapEvent(wrap, recipientSK); return { rumor, text: rumor.content }; };

const A = await attempt("claim with the pools up", () => orch.orchestrateClaim(input(true), deps("ok")));
if (A) {
  check("pools up: no manual-claim fallback needed", A.showManualFallback === false, JSON.stringify(A.tier1 || {}).slice(0, 160));
  check("Slipstream was handed exactly the standard variant", rec.slip.length === 1 && rec.slip[0] === A.variants.standard.hex);
  check("Shield was handed exactly the Shield variant", rec.shield.length === 1 && A.variants.shield && rec.shield[0] === A.variants.shield.hex);
  verifyVariant("the transaction actually submitted to Slipstream", { hex: rec.slip[0], txid: A.variants.standard.txid },
    [{ script: addressToScript(DESTS[0][1]), value: USER }, { script: devScript }], RATE - 1, RATE + 3);
  check("the relay copy was published once, and is the wrapped event returned", rec.published.length === 1 && rec.published[0].id === A.wrap.id);
  const d = await attempt("decrypting the relayed event with the recipient key", () => decrypt(A.wrap));
  if (d) {
    check("the decrypted payload carries both variants", d.text.includes(A.variants.standard.hex) && !!A.variants.shield && d.text.includes(A.variants.shield.hex));
    check("the decrypted payload NEVER contains the private key (hex, decimal or WIF)", !containsKey(d.text, priv));
  }
  check("the relayed event itself does not contain the private key either", !containsKey(JSON.stringify(A.wrap), priv));
}
const publishedBefore = rec.published.length;
const B = await attempt("claim with both pools refusing", () => orch.orchestrateClaim(input(true), deps("fail")));
if (B) {
  check("pools down: the manual-claim fallback IS offered", B.showManualFallback === true);
  check("pools down: the encrypted relay copy is still produced and published", !!B.wrap && rec.published.length === publishedBefore + 1);
  const d = await attempt("decrypting the relayed event (pools down)", () => decrypt(B.wrap));
  if (d) check("pools down: payload still contains the signed transaction and no key", d.text.includes(B.variants.standard.hex) && !containsKey(d.text, priv));
}
const subsBefore = rec.shield.length + rec.slip.length;
const C = await attempt("claim while offline", () => orch.orchestrateClaim(input(false), deps("ok")));
if (C) {
  check("offline: the claim is queued for later, nothing is submitted", C.queued === true && rec.shield.length + rec.slip.length === subsBefore);
  check("offline: the queue entry holds the signed standard transaction", !!C.queueEntry && C.queueEntry.standardHex === C.variants.standard.hex);
}
const E = await attempt("claim with no payout address (developer address as destination)", () => orch.orchestrateClaim(input(true, DEFAULT_PAYOUT_ADDRESS, true), deps("ok")));
if (E) {
  check("developer-address fallback: flagged as such, both outputs pay it", E.fellBackToDev === true && E.destination === DEFAULT_PAYOUT_ADDRESS);
  verifyVariant("developer-address fallback transaction", E.variants.standard, [{ script: devScript, value: USER }, { script: devScript }], RATE - 1, RATE + 3);
}

// ---------------------------------------------------------------- 5. production wrap to the REAL recipient (local only)
head("5. the relay copy addressed to the real recipient (built locally, never published)");
const real = await attempt("wrapping to CLAIM_NPUB", () => relay.giftWrapClaim({ rehearsal: true, note: "claim rehearsal: ignore" }));
if (real) {
  const want = nostr.nip19.decode(CLAIM_NPUB).data;
  check("it is a gift wrap (kind 1059) addressed to CLAIM_NPUB", real.kind === 1059 && real.tags.some((t) => t[0] === "p" && t[1] === want), `p tag ${String(real.tags && real.tags[0] && real.tags[0][1]).slice(0, 12)}...`);
  check("id, pubkey and signature have the right shape", /^[0-9a-f]{64}$/.test(real.id) && /^[0-9a-f]{64}$/.test(real.pubkey) && /^[0-9a-f]{128}$/.test(real.sig));
  check("created_at is randomized but recent (NIP-59)", Math.abs(Date.now() / 1000 - real.created_at) < 3 * 86400, `${Math.round((Date.now() / 1000 - real.created_at) / 3600)} h ago`);
  check("the event is far below typical relay size limits", JSON.stringify(real).length < 60000, `${JSON.stringify(real).length} bytes`);
}

finish(0);
