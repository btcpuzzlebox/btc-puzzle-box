#!/usr/bin/env node
// FUNDED CLAIM REHEARSAL: the real claim path (production builders, orchestrateClaim, Rebar Shield, MARA Slipstream,
// the encrypted Nostr copy) on a throwaway key holding a SMALL REAL UTXO, paid out exactly like a real claim: everything,
// minus the fee, to one address. It answers
// what the offline rehearsal cannot: do the pools accept and mine it, and does the relay copy arrive.
//
//   node scripts/funded-rehearsal.mjs key
//        makes (once) a throwaway key in ~/.config/puzzlebox/funded-rehearsal/ and prints the 1... address to fund.
//   node scripts/funded-rehearsal.mjs build --dest <your address> --txid <funding txid> [--txid ...] [--fee <sat/vB>]
//        DRY RUN, nothing is sent. Reads the funding transaction, the live fee quotes and Shield's /info (public GETs),
//        builds both variants with the production code, verifies them independently and writes plan.json.
//   node scripts/funded-rehearsal.mjs submit --yes-spend-real-bitcoin
//        THE ONLY STEP THAT SPENDS. Runs orchestrateClaim for real: Shield and Slipstream in parallel, plus the relay
//        copy (marked as a rehearsal). Each transaction is checked against plan.json again before it leaves.
//   node scripts/funded-rehearsal.mjs status
//        public GETs only: which variant (if any) confirmed, and where the funding outpoint went.
//   node scripts/funded-rehearsal.mjs watch [--interval <seconds>]
//        public GETs only: the app's own claim watcher (app/src/claim-watch.js) follows both variants and the funding
//        outpoint until one variant has 6 confirmations, or the outpoint is spent by something else. Ctrl-C is safe:
//        the watch state is kept in watch.json and the next `watch` picks it up.
//
// The two variants spend the same UTXO, so at most one confirms. Money flow, as in a real claim: everything minus the
// fee to --dest, in one output; the Shield variant also pays Shield its fee in a second output.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addressToScript, parseTx, verifySpend } from "./tx-verify.mjs";
import { containsKey, hexOf, p2pkhScriptFor, randomScalar, toWif } from "./rehearsal-lib.mjs";

export const DEFAULT_DIR = path.join(os.homedir(), ".config", "BTC Puzzle Box", "funded-rehearsal");
export const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];

const loadApp = async () => {
  const [claim, orch, relay, fee, shield, slip, addr, cfg, watch] = await Promise.all([
    import("../app/src/prize-claim.js"), import("../app/src/claim-orchestrator.js"), import("../app/src/claim-relay.js"),
    import("../app/src/claim-fee.js"), import("../app/src/shield.js"), import("../app/src/slipstream.js"),
    import("../app/src/reference/address.js"), import("../app/src/config.js"), import("../app/src/claim-watch.js")]);
  return { claim, orch, relay, fee, shield, slip, addr, cfg, watch };
};

// GET from the first explorer that answers. Public data only (a txid), never a key.
const explorerGet = async (fetchFn, p, as = "text") => {
  let last;
  for (const base of EXPLORERS) {
    try {
      const r = await fetchFn(`${base}${p}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) { last = new Error(`${base}${p}: HTTP ${r.status}`); continue; }
      return as === "json" ? await r.json() : (await r.text()).trim();
    } catch (e) { last = e; }
  }
  throw last || new Error(`no explorer answered ${p}`);
};

const keyFile = (dir) => path.join(dir, "key.json");
const planFile = (dir) => path.join(dir, "plan.json");

export const loadKey = (dir) => {
  const k = JSON.parse(fs.readFileSync(keyFile(dir), "utf8"));
  if (!/^[0-9a-f]{64}$/.test(k.privHex)) throw new Error("key.json is damaged");
  return { ...k, priv: BigInt("0x" + k.privHex) };
};

export async function cmdKey({ dir, out, app }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(keyFile(dir))) {
    const priv = randomScalar(), privHex = priv.toString(16).padStart(64, "0");
    const address = await app.addr.privToAddress(priv);
    fs.writeFileSync(keyFile(dir), JSON.stringify({ privHex, wif: toWif(priv), address, created: new Date().toISOString() }, null, 1) + "\n", { mode: 0o600, flag: "wx" });
    out(`New throwaway key written to ${keyFile(dir)} (0600).`);
  } else out(`Using the existing throwaway key in ${keyFile(dir)}.`);
  const k = loadKey(dir);
  out(`\nFund this address with a small amount (for example 50000 sats), from your own wallet:\n\n    ${k.address}\n`);
  out(`It is a compressed-key P2PKH address, the same kind as the puzzle's. Then wait for one confirmation and run:`);
  out(`    node scripts/funded-rehearsal.mjs build --dest <your address> --txid <the funding txid>`);
  out(`Keep key.json until the rehearsal is over: it is the only way back to the funds if both pools refuse.`);
  return k;
}

// The expected outputs of each variant, for the independent verifier: everything but the fee to --dest.
const expectations = (plan) => {
  const dest = addressToScript(plan.dest), total = BigInt(plan.total);
  return {
    standard: [{ script: dest, value: total - BigInt(plan.standard.fee) }],
    shield: (sh) => [{ script: dest, value: total - BigInt(sh.shieldFee) }, { script: addressToScript(sh.shieldAddress), value: BigInt(sh.shieldFee) }],
  };
};
const checkSpend = (label, built, utxos, expectOutputs, minFeeRate, maxFeeRate) => {
  const v = verifySpend({ rawHex: built.hex, reportedTxid: built.txid, utxos, expectOutputs, minFeeRate, maxFeeRate });
  const bad = v.checks.filter((c) => !c.ok);
  if (bad.length) throw new Error(`${label} FAILED independent verification: ${bad.map((c) => `${c.name} (${c.detail})`).join("; ")}`);
  return v;
};

export async function cmdBuild({ dir, out, app, fetchFn, args, deps = {} }) {
  const k = loadKey(dir);
  const dest = args.dest;
  if (args.payout !== undefined) throw new Error("--payout is gone: a claim pays everything (minus the fee) to one address, so the whole UTXO goes to --dest");
  if (!dest) throw new Error("--dest <your address> is required: the whole UTXO, minus the fee, goes there");
  try { addressToScript(dest); } catch (e) { throw new Error(`--dest is not an address this tool understands: ${e.message}`); }
  if (!args.txid.length) throw new Error("--txid <funding txid> is required (repeat it for several funding transactions)");

  // UTXOs: every output of the funding transactions that pays the throwaway key and is still unspent.
  const script = hexOf(p2pkhScriptFor(k.priv)), utxos = [];
  for (const txid of args.txid) {
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error(`not a txid: ${txid}`);
    const rawHex = await explorerGet(fetchFn, `/tx/${txid}/hex`);
    const tx = parseTx(rawHex);
    if (tx.txid !== txid) throw new Error(`the explorer returned a different transaction for ${txid}`);
    const st = await explorerGet(fetchFn, `/tx/${txid}/status`, "json");
    if (!st.confirmed) out(`  note: ${txid.slice(0, 12)}... is not confirmed yet; Slipstream may refuse to spend an unconfirmed parent.`);
    for (let vout = 0; vout < tx.outputs.length; vout++) {
      if (hexOf(tx.outputs[vout].script) !== script) continue;
      const sp = await explorerGet(fetchFn, `/tx/${txid}/outspend/${vout}`, "json");
      if (sp.spent) { out(`  skipping ${txid.slice(0, 12)}...:${vout}: already spent`); continue; }
      utxos.push({ txid, vout, value: Number(tx.outputs[vout].value), prevTxHex: rawHex });
    }
  }
  if (!utxos.length) throw new Error(`no unspent output of those transactions pays ${k.address}`);
  const total = utxos.reduce((a, u) => a + BigInt(u.value), 0n);

  let feeRate, feeBasis;
  if (args.fee !== undefined) { feeRate = Number(args.fee); feeBasis = "given with --fee"; }
  else {
    const d = await app.fee.decideClaimFee({ fetchFn, totalInput: total, numInputs: utxos.length, userPayout: app.claim.DUST_LIMIT_SATS + 1n, vbytes: app.claim.estimateClaimVbytes });
    feeRate = d.rate; feeBasis = d.reason;
  }
  const standard = app.claim.buildSignedTx({ privBigInt: k.priv, userAddress: dest, utxos, feeRateSatPerVb: feeRate });
  const plan = { version: 2, created: new Date().toISOString(), address: k.address, dest, feeRate, feeBasis,
                 utxos: utxos.map(({ txid, vout, value }) => ({ txid, vout, value })), total: total.toString(),
                 standard: { txid: standard.txid, fee: standard.fee, userAmount: standard.userAmount } };
  const ex = expectations(plan);
  const vs = checkSpend("standard variant", standard, utxos, ex.standard, feeRate - 1, feeRate * 1.02 + 3);

  // The Shield variant depends on Shield's live fee tier; show what it would be now (submit builds it again).
  let shieldNote;
  try {
    const tier = app.shield.pickShieldTier(await (deps.getShieldInfo || app.shield.fetchShieldInfo)());
    const sh = app.claim.buildShieldTx({ privBigInt: k.priv, userAddress: dest, utxos, shieldAddress: tier.address, shieldFeerateSatPerVb: tier.feerateSatPerVb });
    checkSpend("Shield variant", sh, utxos, ex.shield(sh), 0, 0);
    plan.shield = { address: tier.address, feerate: Number(tier.feerateSatPerVb), fee: sh.shieldFee, onChainFee: sh.onChainFee };
    shieldNote = `Shield variant: ${sh.userAmount} sats to ${dest}, ${sh.shieldFee} sats to Shield (${tier.address}) at ${tier.feerateSatPerVb} sat/vB, nothing on chain`;
  } catch (e) { shieldNote = `Shield variant: not available now (${e.message}); submit will try again and go on with Slipstream alone if it still fails`; plan.shield = null; }

  if (containsKey(JSON.stringify(plan), k.priv)) throw new Error("internal error: the plan would contain the key");
  fs.writeFileSync(planFile(dir), JSON.stringify(plan, null, 1) + "\n", { mode: 0o600 });
  out(`\nDRY RUN: nothing was sent. Both variants were built by the production code and passed every independent check.\n`);
  out(`Spending ${utxos.length} UTXO(s) of ${k.address}: ${total} sats in total.`);
  out(`Standard variant (to Slipstream), txid ${standard.txid}:`);
  out(`    ${standard.userAmount} sats to ${dest}   (everything minus the fee, one output)`);
  out(`    ${standard.fee} sats fee, ${vs.vsize} vB, ${vs.feeRate.toFixed(2)} sat/vB   (${feeBasis})`);
  out(shieldNote);
  out(`\nThe relay copy (encrypted to this install's claim key, if it has one) will be marked as a rehearsal.`);
  out(`Plan written to ${planFile(dir)}. If all of this is what you want, spend it with:`);
  out(`    node scripts/funded-rehearsal.mjs submit --yes-spend-real-bitcoin`);
  return plan;
}

export async function cmdSubmit({ dir, out, app, fetchFn, args, deps = {} }) {
  if (!args.yes) throw new Error("submit spends real bitcoin: pass --yes-spend-real-bitcoin after reading the build output");
  const k = loadKey(dir), plan = JSON.parse(fs.readFileSync(planFile(dir), "utf8"));
  if (plan.address !== k.address) throw new Error("plan.json belongs to a different key");
  { // the plan must agree with itself (a hand-edited plan.json is refused before anything else happens)
    const sum = plan.utxos.reduce((x, u) => x + BigInt(u.value), 0n), st = plan.standard;
    if (plan.version !== 2) throw new Error("plan.json is from an older version of this tool: run build again");
    if (sum !== BigInt(plan.total) || BigInt(st.userAmount) + BigInt(st.fee) !== sum)
      throw new Error("plan.json is inconsistent (payout, fee and UTXOs do not add up): run build again");
  }
  // the UTXOs must still be exactly the planned ones, unspent
  const utxos = [];
  for (const u of plan.utxos) {
    const rawHex = await explorerGet(fetchFn, `/tx/${u.txid}/hex`), tx = parseTx(rawHex);
    if (tx.txid !== u.txid || Number(tx.outputs[u.vout].value) !== u.value) throw new Error(`funding output ${u.txid}:${u.vout} is not what was planned`);
    if ((await explorerGet(fetchFn, `/tx/${u.txid}/outspend/${u.vout}`, "json")).spent) throw new Error(`funding output ${u.txid}:${u.vout} is already spent`);
    utxos.push({ ...u, prevTxHex: rawHex });
  }
  const payout = BigInt(plan.standard.userAmount), total = BigInt(plan.total), ex = expectations(plan);
  const sent = { slipstream: null, shield: null };
  const real = { submitShield: app.shield.submitToShield, submitSlipstream: app.slip.submitToSlipstream, publish: app.relay.publishClaim, ...deps };
  // the relay copy goes to this install's own claim key (npm run claim-key -- new); none: no copy
  const claimKey = deps.claimKey !== undefined ? deps.claimKey : (() => {
    try { const p = [path.join(os.homedir(), ".config", "BTC Puzzle Box", "claim-key", "claim-key.json"), path.join(os.homedir(), ".config", "Krackpot", "claim-key", "claim-key.json")].find((f) => fs.existsSync(f)); return JSON.parse(fs.readFileSync(p, "utf8")).npub; } catch { return null; }
  })();
  if (claimKey) app.relay.setClaimRecipient(claimKey);
  const result = await app.orch.orchestrateClaim(
    { priv: k.priv, privHex: k.privHex, addr: k.address, destination: plan.dest, fellBackToDev: false, utxos, feeRateSatPerVb: plan.feeRate, online: true, puzzle: 71,
      backup: !!claimKey || !!deps.wrap },
    {
      // (deps.buildStandard / deps.buildShield: tests only, to prove a faulty builder is stopped before anything is sent)
      buildStandard: (o) => (deps.buildStandard || app.claim.buildSignedTx)(o),
      buildShield: (o) => (deps.buildShield || app.claim.buildShieldTx)(o),
      ...(deps.getShieldInfo ? { getShieldInfo: deps.getShieldInfo } : {}),
      // last check before anything leaves: a standard variant with exactly the planned single output, amount and fee, and
      // a Shield variant that pays everything but Shield's fee to --dest; both re-verified independently
      submitSlipstream: async (hex) => {
        const t = parseTx(hex);
        checkSpend("standard variant", { hex, txid: t.txid }, utxos, ex.standard, plan.feeRate - 1, plan.feeRate * 1.02 + 3);   // inputs and outputs exact, so the fee is too
        sent.slipstream = t.txid; return real.submitSlipstream(hex);
      },
      submitShield: async (hex) => {
        const t = parseTx(hex), destS = hexOf(addressToScript(plan.dest));
        const others = t.outputs.filter((o) => hexOf(o.script) !== destS);
        // Shield's fee tier is live, so it may have moved since build; never more than twice what was shown then
        const cap = 2n * BigInt(plan.shield ? plan.shield.fee : plan.standard.fee);
        if (others.length !== 1) throw new Error("refused: the Shield variant needs exactly one Shield fee output");
        if (others[0].value > cap) throw new Error(`refused: Shield now asks ${others[0].value} sats, more than twice the ${plan.shield ? plan.shield.fee : plan.standard.fee} shown at build time: run build again`);
        // nothing may be paid on chain: with these inputs and exactly one Shield output, that is the same as --dest getting
        // everything but Shield's fee (one rule, checked once)
        checkSpend("Shield variant", { hex, txid: t.txid }, utxos,
          [{ script: Buffer.from(destS, "hex") }, { script: others[0].script, value: others[0].value }], 0, 0);
        sent.shield = t.txid; return real.submitShield(hex);
      },
      buildPayload: (o) => ({ ...app.relay.buildClaimPayload(o), rehearsal: true,
        note: `FUNDED REHEARSAL, NOT A PRIZE CLAIM: ${payout} sats from throwaway key ${k.address}. Nothing to act on.` }),
      // the relay copy carries the variants: send it only if at least one of them passed the check above
      publish: async (w) => {
        if (!sent.slipstream && !sent.shield) throw new Error("not published: no variant passed the pre-send check");
        return real.publish(w);
      },
      ...(deps.wrap ? { wrap: deps.wrap } : {}),
    });
  const t1 = result.tier1 || {};
  out(`\nSubmitted. Slipstream: ${t1.slipstream && t1.slipstream.ok ? `accepted, txid ${t1.slipstream.txid}` : `REFUSED (${(t1.slipstream && t1.slipstream.error) || "not attempted"})`}`);
  out(`           Shield:     ${t1.shield && t1.shield.ok ? `accepted, txid ${t1.shield.txid}` : `REFUSED (${(t1.shield && t1.shield.error) || "not attempted"})`}`);
  out(`           relay copy: ${result.relay && result.relay.anyAccepted ? `stored by ${result.relay.perRelay.filter((r) => r.ok).map((r) => r.url).join(", ")}` : `not stored (${(result.relay && result.relay.error) || "no relay accepted"})`}`);
  if (result.showManualFallback) out(`Both pools refused. The funds are still at ${k.address}; key.json can spend them.`);
  const record = { submitted: new Date().toISOString(), standardTxid: sent.slipstream || plan.standard.txid, shieldTxid: (result.variants.shield && result.variants.shield.txid) || null, tier1: t1, relay: result.relay };
  fs.writeFileSync(path.join(dir, "submitted.json"), JSON.stringify(record, null, 1) + "\n", { mode: 0o600 });
  out(`Follow it with:  node scripts/funded-rehearsal.mjs watch     (or \`status\` for a single check)`);
  return { result, sent, record };
}

export async function cmdStatus({ dir, out, fetchFn }) {
  const plan = JSON.parse(fs.readFileSync(planFile(dir), "utf8"));
  const rec = fs.existsSync(path.join(dir, "submitted.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "submitted.json"), "utf8")) : null;
  const u = plan.utxos[0];
  const sp = await explorerGet(fetchFn, `/tx/${u.txid}/outspend/${u.vout}`, "json");
  if (!sp.spent) { out(`Funding output ${u.txid.slice(0, 12)}...:${u.vout} is not spent yet${rec ? " (submitted; waiting for a pool to mine it)" : ""}.`); return { spent: false }; }
  const which = sp.txid === (rec && rec.standardTxid) ? "the standard variant (Slipstream)" : sp.txid === (rec && rec.shieldTxid) ? "the Shield variant" : "a transaction this tool did not build";
  const st = sp.status || {};
  out(`Spent by ${which}: ${sp.txid}, ${st.confirmed ? `confirmed in block ${st.block_height}` : "in the mempool, not confirmed yet"}.`);
  out(`    https://mempool.space/tx/${sp.txid}`);
  return { spent: true, txid: sp.txid, confirmed: !!st.confirmed, which };
}

// A storage (getItem/setItem/removeItem) on one 0600 file, so an interrupted watch resumes where it was.
const fileStorage = (file) => ({
  getItem: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null),
  setItem: (_k, v) => fs.writeFileSync(file, v, { mode: 0o600 }),
  removeItem: () => fs.rmSync(file, { force: true }),
});

export async function cmdWatch({ dir, out, app, fetchFn, args, deps = {} }) {
  const subFile = path.join(dir, "submitted.json");
  if (!fs.existsSync(subFile)) throw new Error("nothing submitted yet: run `submit --yes-spend-real-bitcoin` first");
  const rec = JSON.parse(fs.readFileSync(subFile, "utf8")), plan = JSON.parse(fs.readFileSync(planFile(dir), "utf8"));
  const info = { txids: { standard: rec.standardTxid, shield: rec.shieldTxid || null }, outpoints: plan.utxos.map((u) => ({ txid: u.txid, vout: u.vout })) };
  const interval = args.interval == null ? 60 : Number(args.interval);
  if (!Number.isFinite(interval) || interval < 10) throw new Error("--interval must be at least 10 seconds");
  const wfile = path.join(dir, "watch.json"), storage = fileStorage(wfile);
  // a watch.json from an earlier submission (another txid) is not this watch
  try { const s = JSON.parse(storage.getItem() || "null"); if (s && (!s.txids || s.txids.standard !== info.txids.standard)) storage.removeItem(); } catch { storage.removeItem(); }
  let finish;
  const ended = new Promise((r) => { finish = r; });
  const stamp = deps.now ? () => new Date(deps.now()).toISOString() : () => new Date().toISOString();
  const w = app.watch.createClaimWatch({
    fetchFn, storage, storageKey: "watch", providers: EXPLORERS, intervalMs: interval * 1000,
    ...(deps.setTimer ? { setTimer: deps.setTimer, clearTimer: deps.clearTimer } : {}), ...(deps.now ? { now: deps.now } : {}),
    onEvent: (e) => {
      // the watcher speaks of a prize; here it is the rehearsal's own funding output
      out(`[${stamp()}] ${e.kind === "lost-race" ? `The funding output ${e.outpoint} was spent by ${e.spender}, which is neither rehearsal variant${e.spenderConfirmed ? " (confirmed)" : ""}. If you did not spend it yourself, the throwaway key has leaked.` : e.message}`);
      if (e.kind === "final") finish({ final: true, which: e.which, txid: e.txid, confirmations: e.confirmations });
      if (e.kind === "lost-race") finish({ final: false, lost: true, spender: e.spender });
    },
  });
  if (!w.resume()) w.start(info);
  const r = await ended;
  w.stop();
  if (r.final) out(`Rehearsal complete: the ${r.which === "shield" ? "Shield" : "standard (Slipstream)"} variant is final. https://mempool.space/tx/${r.txid}`);
  return r;
}

export const parseArgs = (argv) => {
  const a = { cmd: argv[0], txid: [], yes: false };
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--txid") a.txid.push(argv[++i]);
    else if (k === "--dest") a.dest = argv[++i];
    else if (k === "--payout") a.payout = argv[++i];
    else if (k === "--fee") a.fee = argv[++i];
    else if (k === "--dir") a.dir = argv[++i];
    else if (k === "--interval") a.interval = argv[++i];
    else if (k === "--yes-spend-real-bitcoin") a.yes = true;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
};

export async function main(argv, { out = console.log, fetchFn = globalThis.fetch, app, deps } = {}) {
  const args = parseArgs(argv), dir = args.dir || DEFAULT_DIR;
  app = app || await loadApp();
  const ctx = { dir, out, app, fetchFn, args, deps };
  if (args.cmd === "key") return cmdKey(ctx);
  if (args.cmd === "build") return cmdBuild(ctx);
  if (args.cmd === "submit") return cmdSubmit(ctx);
  if (args.cmd === "status") return cmdStatus(ctx);
  if (args.cmd === "watch") return cmdWatch(ctx);
  throw new Error("usage: funded-rehearsal.mjs key | build --dest <addr> --payout <sats> --txid <txid> [--fee <rate>] | submit --yes-spend-real-bitcoin | status | watch [--interval <s>]");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(`\n${e.message}`); process.exit(1); });
}
