// Three-tier private claim orchestration. main.js owns the DOM/banners and the
// payout-address decision; this module decides what to build, submit, and relay,
// and returns a structured result to render. It NEVER broadcasts to the public
// mempool. Network + signing calls are injectable so the branching is testable.
//
// Loaded dynamically on a hit. Both third-party libraries are now genuinely
// hit-time-only: @scure/btc-signer via prize-claim.js, and nostr-tools via a cached
// dynamic import inside claim-relay.js. claim-relay.js is still reached by a static
// chain (main.js -> claim-queue -> here), but it no longer drags esm.sh with it, so
// the page loads no third-party code at all.
//
// Tiers:
//   1  browser submits privately to TWO pools IN PARALLEL (automatic):
//        1a Rebar Shield  <- the shield variant (0 on-chain fee + Shield fee output)
//        1b MARA Slipstream <- the standard variant (real 69 sat/vB; Slipstream
//           enforces a fee-rate floor, so the 0-fee shield variant cannot go here)
//      The two variants spend the same UTXOs and therefore CONFLICT. That is
//      intended: at most one can confirm, both pay the finder the same amount, and
//      two independent pools beat one. The 2026-07-27 dry run is the reason
//      (Shield accepted, then did not mine it for 64 blocks).
//   2  browser relays both variants, encrypted to the install's claim key (the user's), over Nostr
//   3  UI concern (showManualFallback): only if BOTH 1a and 1b failed to send

import { buildSignedTx, buildShieldTx, buildLadder, RBF_SEQUENCE } from "./prize-claim.js";
import { fetchShieldInfo, pickShieldTier, submitToShield } from "./shield.js";
import { submitToSlipstream } from "./slipstream.js";
import { buildClaimPayload, giftWrapClaim, publishClaim } from "./claim-relay.js";

const POOL_DEADLINE_MS = 25000;
const WRAP_DEADLINE_MS = 13000;
const SHIELD_STORE_DEADLINE_MS = 5000;
const makeDeadline = (ms) => (promise, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: no response after ${ms / 1000}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

const capError = (e) => String(e && e.message ? e.message : e).slice(0, 200);

// Shield's fee comes from its own /info, which this code does not control. A broken or hostile answer (an absurd
// rate, a fee address that is not a plain bc1q one, a fee that eats the prize) must not move the prize: the Shield
// variant is then skipped and only the standard variant (its fee capped in claim-fee.js) goes out.
export const SHIELD_MAX_RATE = 5000;          // sat/vB
export const SHIELD_MAX_FEE_SHARE = 50n;      // fee <= prize / 50 (2%) ...
export const SHIELD_FEE_FLOOR = 50000n;       // ... or 50,000 sats, whichever is larger (small rehearsal claims)
const BC1Q_RE = /^bc1q(?:[02-9ac-hj-np-z]{38}|[02-9ac-hj-np-z]{58})$/;   // v0 segwit: key hash or script hash
export const checkShieldTier = (tier) => {
  const rate = Number(tier && tier.feerateSatPerVb);
  if (!Number.isFinite(rate) || rate <= 0 || rate > SHIELD_MAX_RATE) throw new Error(`shield fee rate out of bounds (${tier && tier.feerateSatPerVb})`);
  if (!BC1Q_RE.test(String(tier.address))) throw new Error("shield fee address is not a bc1q address");
};

export const orchestrateClaim = async (input, deps = {}) => {
  const {
    priv, privHex, addr, destination, fellBackToDev = false, utxos, feeRateSatPerVb,
    puzzle,          // the puzzle's number: it goes into the backup copy
    ladderRates = [],   // sat/vB of the higher-fee versions to sign along with the standard variant (claim-fee.js)
    backup = true,   // false: no encrypted backup copy (no claim key on this install, or the user switched it off)
    online = (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean" ? navigator.onLine : true),
  } = input;
  if (!Number.isInteger(Number(puzzle)) || Number(puzzle) < 1) throw new Error("orchestrateClaim: the puzzle number is required");
  const {
    buildStandard = buildSignedTx,
    buildShield   = buildShieldTx,
    buildLadder: signLadder = buildLadder,
    getShieldInfo = fetchShieldInfo,
    chooseTier    = pickShieldTier,
    submitShield  = submitToShield,
    submitSlipstream = submitToSlipstream,
    buildPayload  = buildClaimPayload,
    wrap          = giftWrapClaim,
    publish       = publishClaim,
    now           = () => Math.floor(Date.now() / 1000),
    onBuilt       = async () => {},   // the signed standard variant, before anything is submitted: the caller keeps it
    onShieldBuilt = async () => {},   // the Shield variant, before it is submitted: the caller keeps it (the claim file); never blocks it
    shieldStoreDeadlineMs = SHIELD_STORE_DEADLINE_MS,
    deadlineMs    = POOL_DEADLINE_MS,
    wrapDeadlineMs = WRAP_DEADLINE_MS,
  } = deps;

  const withDeadline = makeDeadline(deadlineMs);
  const withWrapDeadline = makeDeadline(wrapDeadlineMs);
  const withStoreDeadline = makeDeadline(shieldStoreDeadlineMs);
  const ts = now();

  let standard = buildStandard({ privBigInt: priv, userAddress: destination, utxos, sequence: RBF_SEQUENCE,
    ...(feeRateSatPerVb === undefined ? {} : { feeRateSatPerVb }) });
  // The higher-fee versions, for a claim that stalls (claim-ladder.js): signed now, while the key is here, and kept
  // with the standard variant. Nothing below submits them.
  let ladder = [];
  if (ladderRates.length) {
    try { ladder = signLadder({ privBigInt: priv, userAddress: destination, utxos, rates: ladderRates }) || []; }
    catch (e) { console.warn(`higher-fee versions not built: ${capError(e)}`); ladder = []; }
  }
  if (ladder.length) standard = { ...standard, ladder };
  await onBuilt(standard);

  let shield = null;
  let tier1;

  if (online) {
    const shieldAttempt = (async () => {
      let info, tier;
      try {
        info = await withDeadline(getShieldInfo(), "shield /info");
        tier = chooseTier(info);
        checkShieldTier(tier);
      } catch (e) {
        return { attempted: true, ok: false, error: `shield unavailable: ${capError(e)}` };
      }
      let built;
      try {
        built = buildShield({
          privBigInt: priv, userAddress: destination, utxos,
          shieldAddress: tier.address, shieldFeerateSatPerVb: tier.feerateSatPerVb,
        });
      } catch (e) {
        return { attempted: true, ok: false, error: `shield build failed: ${capError(e)}` };
      }
      const prize = utxos.reduce((a, u) => a + BigInt(u.value), 0n);
      const cap = prize / SHIELD_MAX_FEE_SHARE > SHIELD_FEE_FLOOR ? prize / SHIELD_MAX_FEE_SHARE : SHIELD_FEE_FLOOR;
      let fee = null;
      try { fee = BigInt(built.shieldFee); } catch { fee = null; }   // a malformed variant is refused by the checks after this
      if (fee !== null && fee > cap) {
        return { attempted: true, ok: false, error: `shield fee ${built.shieldFee} sats is more than 2% of the prize: skipped` };
      }
      try { await withStoreDeadline(Promise.resolve().then(() => onShieldBuilt(built)), "shield store"); } catch { /* the variant is submitted anyway */ }
      try {
        const res = await withDeadline(submitShield(built.hex, built.txid), "shield submit");
        return { attempted: true, ok: true, txid: res.txid, built };
      } catch (e) {
        return { attempted: true, ok: false, error: capError(e), built };
      }
    })();

    const slipstreamAttempt = (async () => {
      try {
        const res = await withDeadline(submitSlipstream(standard.hex, standard.txid), "slipstream submit");
        return { attempted: true, ok: true, txid: res.txid };
      } catch (e) {
        return { attempted: true, ok: false, error: capError(e) };
      }
    })();

    const [shieldRes, slipRes] = await Promise.all([shieldAttempt, slipstreamAttempt]);
    shield = shieldRes.built ?? null;
    const { built, ...shieldStatus } = shieldRes;

    tier1 = {
      attempted: true,
      ok: shieldStatus.ok || slipRes.ok,
      txid: shieldStatus.ok ? shieldStatus.txid : (slipRes.ok ? slipRes.txid : undefined),
      shield: shieldStatus,
      slipstream: slipRes,
    };
    if (!tier1.ok) {
      tier1.error = `shield: ${shieldStatus.error || "failed"}; slipstream: ${slipRes.error || "failed"}`;
    }
  } else {
    tier1 = { attempted: false, reason: "offline" };
  }

  const context = { puzzle: String(Number(puzzle)), target: addr, userAddress: destination, pubkeyHex: null, ts };
  const payload = buildPayload({ shield, standard, ladder, tier1, context });
  let wrapped = null;
  let wrapError = null;
  if (backup) {
    try {
      wrapped = await withWrapDeadline(wrap(payload, { createdAt: ts }), "gift-wrap");
    } catch (e) {
      wrapError = capError(e);
    }
  }

  let relay = { attempted: false };
  let queued = false;
  if (!backup) {
    relay = { attempted: false, off: true };
    queued = !online;   // no backup copy to relay, but the signed tx still goes to the pools once back online
  } else if (wrapError) {
    relay = { attempted: false, error: `gift-wrap failed: ${wrapError}` };
    queued = !online;
  } else if (online) {
    try {
      const pub = await publish(wrapped);
      relay = { attempted: true, anyAccepted: pub.anyAccepted, perRelay: pub.perRelay, eventId: pub.eventId };
    } catch (e) {
      relay = { attempted: true, anyAccepted: false, error: e.message };
    }
  } else {
    queued = true;
  }

  const showManualFallback = !(tier1.attempted && tier1.ok);

  const queueEntry = queued
    ? {
        // no private key here: the queue only needs the signed hex and the backup copy
        wrap: wrapped, txid: standard.txid, address: addr,
        userAddress: destination, standardHex: standard.hex,
        userAmount: standard.userAmount,
      }
    : null;

  return {
    destination, fellBackToDev,
    variants: { standard, shield, ladder },
    tier1, relay, queued, queueEntry, showManualFallback,
    wrap: wrapped,
  };
};
