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
// What it cannot prove: what the real pools or relays will do. That needs a funded rehearsal (see docs/CLAIM-REHEARSAL.md).
import fs from "node:fs";
import { addressToScript, parseTx, verifySpend } from "./tx-verify.mjs";
import { containsKey, hexOf, p2pkhScriptFor, randomScalar, syntheticUtxos } from "./rehearsal-lib.mjs";
import { PUZZLE_UTXOS } from "../app/src/puzzle-utxos.js";
import { TARGET_ADDRESS } from "../app/src/config.js";
import { ladderRates } from "../app/src/claim-fee.js";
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
const DESTS = opt("--dest") ? [["your address", opt("--dest")]] : USER_DESTS;
// this install's claim key (--npub, or the key file `npm run claim-key -- new` makes); none: the relay copy is not rehearsed
const CLAIM_KEY = await (async () => {
  if (opt("--npub")) return opt("--npub");
  try { return JSON.parse(fs.readFileSync((await import("./claim-key.mjs")).DEFAULT_KEY_FILE, "utf8")).npub; } catch { return null; }
})();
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
const RATE = Number(claim.FEE_RATE_SAT_PER_VB);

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
for (const [kind, dest] of DESTS) {
  const std = await attempt(`standard variant to ${kind}`, () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos }));
  if (std) {
    // 68, not 69: the app's size estimator assumes 34-byte outputs, so taproot/P2WSH destinations come out about 0.6% under target
    // ONE output: the whole prize minus the fee to the target wallet (the bounded fee rate pins the amount)
    const v = verifyVariant(`standard variant -> ${kind}`, std, [{ script: addressToScript(dest) }], RATE - 1, RATE + 3);
    check(`standard -> ${kind}: everything minus the fee goes to the target wallet, reported amounts agree`, std.fee === Number(v.fee) && BigInt(std.userAmount) + BigInt(std.fee) === total && BigInt(std.totalInput) === total, `fee ${std.fee}, user ${std.userAmount}`);
  }
  const sh = await attempt(`Shield variant to ${kind}`, () => claim.buildShieldTx({ privBigInt: priv, userAddress: dest, utxos, shieldAddress: SHIELD_ADDR, shieldFeerateSatPerVb: 12 }));
  if (sh) {
    const v = verifyVariant(`Shield variant -> ${kind}`, sh,
      [{ script: addressToScript(dest), value: total - BigInt(sh.shieldFee) }, { script: addressToScript(SHIELD_ADDR), value: BigInt(sh.shieldFee) }], 0, 0);
    check(`Shield -> ${kind}: everything but Shield's fee goes to the target wallet, nothing on chain`, sh.shieldFee > 0 && v.fee === 0n && BigInt(sh.userAmount) + BigInt(sh.shieldFee) === total, `shield fee ${sh.shieldFee}, on-chain ${v.fee}`);
  }
}

// Dynamic fee: the same production builder at other rates, still verified independently.
for (const rate of [20, 150, 1000]) {
  const dyn = await attempt(`standard variant at ${rate} sat/vB`, () => claim.buildSignedTx({ privBigInt: priv, userAddress: DESTS[0][1], utxos, feeRateSatPerVb: rate }));
  if (dyn) {
    const v = verifyVariant(`dynamic fee ${rate} sat/vB (P2PKH)`, dyn, [{ script: addressToScript(DESTS[0][1]) }], rate * 0.99 - 1, rate * 1.02 + 3);   // the size estimate is ~1% conservative, so the paid rate lands slightly above the request
    check(`dynamic fee ${rate} sat/vB: reported rate and amounts agree`, dyn.feeRateSatPerVb === rate && dyn.fee === Number(v.fee) && BigInt(dyn.userAmount) + BigInt(dyn.fee) === total, `fee ${dyn.fee}`);
  }
}
{
  let refused = false;
  try { claim.buildSignedTx({ privBigInt: priv, userAddress: DESTS[0][1], utxos, feeRateSatPerVb: 6000 }); } catch { refused = true; }
  check("dynamic fee: a rate above the 5000 sat/vB ceiling is refused by the builder", refused);
}

// A small UTXO (what the funded rehearsal spends): the same builders, the same single-output shape, every check passes.
{
  const dest = DESTS[0][1];
  const small = syntheticUtxos([60000], priv);
  const sStd = await attempt("standard variant from a 60000 sat UTXO", () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos: small }));
  if (sStd) {
    const v = verifySpend({ rawHex: sStd.hex, reportedTxid: sStd.txid, utxos: small, expectOutputs: [{ script: addressToScript(dest) }], minFeeRate: RATE - 1, maxFeeRate: RATE + 3 });
    check(`small UTXO, standard: all ${v.checks.length} independent checks pass, one output`, v.ok && sStd.userAmount + sStd.fee === 60000, v.ok ? `fee ${v.fee} sats, payout ${sStd.userAmount}` : v.checks.filter((c) => !c.ok).map((c) => c.name).join(" | "));
  }
  const sSh = await attempt("Shield variant from a 60000 sat UTXO", () => claim.buildShieldTx({ privBigInt: priv, userAddress: dest, utxos: small, shieldAddress: SHIELD_ADDR, shieldFeerateSatPerVb: 12 }));
  if (sSh) {
    const v = verifySpend({ rawHex: sSh.hex, reportedTxid: sSh.txid, utxos: small, expectOutputs: [{ script: addressToScript(dest), value: BigInt(60000 - sSh.shieldFee) }, { script: addressToScript(SHIELD_ADDR), value: BigInt(sSh.shieldFee) }], minFeeRate: 0, maxFeeRate: 0 });
    check(`small UTXO, Shield: all ${v.checks.length} independent checks pass`, v.ok, v.ok ? `shield fee ${sSh.shieldFee}` : v.checks.filter((c) => !c.ok).map((c) => c.name).join(" | "));
  }
  let refused = false;
  try { claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos: syntheticUtxos([13500], priv) }); } catch { refused = true; }   // 13248 sat fee leaves 252 sats, below dust
  check("a UTXO too small to cover the fee and still pay out above dust is refused", refused);
}

// The fee ladder: the standard variant and its higher-fee versions, at full size, each checked on its own.
const LADDER_RATES = ladderRates({ rate: RATE });
{
  const dest = DESTS[0][1];
  const std = await attempt("replaceable standard variant", () => claim.buildSignedTx({ privBigInt: priv, userAddress: dest, utxos, sequence: claim.RBF_SEQUENCE }));
  const ladder = await attempt("higher-fee versions", () => claim.buildLadder({ privBigInt: priv, userAddress: dest, utxos, rates: LADDER_RATES }));
  const sh = await attempt("Shield variant beside the ladder", () => claim.buildShieldTx({ privBigInt: priv, userAddress: dest, utxos, shieldAddress: SHIELD_ADDR, shieldFeerateSatPerVb: 12 }));
  if (std && ladder && sh) {
    const inputsOf = (h) => parseTx(h).inputs.map((i) => `${i.txid}:${i.vout}`).join();
    const sequences = (h, want) => parseTx(h).inputs.every((i) => i.sequence === want);
    const vbytes = Number(claim.estimateClaimVbytes(utxos.length, 1));
    check("higher-fee versions: both are built", ladder.length === 2, LADDER_RATES.join(", "));
    check("ladder: the standard variant signals replace-by-fee, the Shield variant does not", sequences(std.hex, 0xfffffffd) && sequences(sh.hex, 0xffffffff));
    let below = RATE;
    for (const v of ladder) {
      const name = `higher-fee version at ${v.feeRateSatPerVb} sat/vB`;
      verifyVariant(name, v, [{ script: addressToScript(dest) }], v.feeRateSatPerVb * 0.99 - 1, v.feeRateSatPerVb * 1.02 + 3);
      check(`${name}: same inputs as the standard variant, sequence 0xfffffffd`, inputsOf(v.hex) === inputsOf(std.hex) && sequences(v.hex, 0xfffffffd));
      check(`${name}: fee = rate x vsize, payout above dust, rate above the one below`, v.fee === v.feeRateSatPerVb * vbytes && BigInt(v.userAmount) + BigInt(v.fee) === total && v.userAmount > 546 && v.feeRateSatPerVb > below, `fee ${v.fee}, user ${v.userAmount}`);
      below = v.feeRateSatPerVb;
    }
  }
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
const input = (online, dest = DESTS[0][1], fell = false) => ({ priv, privHex, addr, destination: dest, fellBackToDev: fell, utxos, online, puzzle: 71, ladderRates: LADDER_RATES });
const decrypt = (wrap) => { const rumor = nostr.nip59.unwrapEvent(wrap, recipientSK); return { rumor, text: rumor.content }; };

const A = await attempt("claim with the pools up", () => orch.orchestrateClaim(input(true), deps("ok")));
if (A) {
  check("pools up: no manual-claim fallback needed", A.showManualFallback === false, JSON.stringify(A.tier1 || {}).slice(0, 160));
  check("Slipstream was handed exactly the standard variant", rec.slip.length === 1 && rec.slip[0] === A.variants.standard.hex);
  check("Shield was handed exactly the Shield variant", rec.shield.length === 1 && A.variants.shield && rec.shield[0] === A.variants.shield.hex);
  const submitted = [...rec.slip, ...rec.shield];
  check("the higher-fee versions are signed, and none is sent at hit time", A.variants.ladder.length === LADDER_RATES.length && A.variants.ladder.every((v) => !submitted.includes(v.hex)));
  verifyVariant("the transaction actually submitted to Slipstream", { hex: rec.slip[0], txid: A.variants.standard.txid },
    [{ script: addressToScript(DESTS[0][1]) }], RATE - 1, RATE + 3);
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
const F = await attempt("claim with the backup copy switched off", () => orch.orchestrateClaim({ ...input(true), backup: false }, deps("ok")));
if (F) check("backup copy off: nothing is wrapped or published, the claim still goes to the pools", F.relay.off === true && !F.wrap && rec.published.length === publishedBefore + 1 && F.tier1.ok === true);

// ---------------------------------------------------------------- 5. production wrap to this install's claim key (local only)
head("5. the relay copy addressed to this install's claim key (built locally, never published)");
if (!CLAIM_KEY) {
  out("  (no claim key on this install: the backup copy is off, so there is nothing to address)");
} else {
  relay.setClaimRecipient(CLAIM_KEY);
  check("this install's claim key is a valid npub", relay.claimRecipient() === CLAIM_KEY, CLAIM_KEY.slice(0, 16) + "...");
  const real = await attempt("wrapping to this install's claim key", () => relay.giftWrapClaim({ rehearsal: true, note: "claim rehearsal: ignore" }));
  if (real) {
    const want = nostr.nip19.decode(CLAIM_KEY).data;
    check("it is a gift wrap (kind 1059) addressed to this install's claim key", real.kind === 1059 && real.tags.some((t) => t[0] === "p" && t[1] === want), `p tag ${String(real.tags && real.tags[0] && real.tags[0][1]).slice(0, 12)}...`);
    check("id, pubkey and signature have the right shape", /^[0-9a-f]{64}$/.test(real.id) && /^[0-9a-f]{64}$/.test(real.pubkey) && /^[0-9a-f]{128}$/.test(real.sig));
    check("created_at is randomized but recent (NIP-59)", Math.abs(Date.now() / 1000 - real.created_at) < 3 * 86400, `${Math.round((Date.now() / 1000 - real.created_at) / 3600)} h ago`);
    check("the event is far below typical relay size limits", JSON.stringify(real).length < 60000, `${JSON.stringify(real).length} bytes`);
  }
}

finish(0);
