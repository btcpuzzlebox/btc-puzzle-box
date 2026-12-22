// Tier 2 of the private claim submission: an encrypted backup copy of the signed tx, sent over Nostr to this
// install's own claim key (the user's), as a backup to the Tier-1 private pool submission.
//
// The payload carries MULTIPLE pre-signed tx variants, because whoever opens the copy
// holds no puzzle key and cannot build new ones:
//   - shield   : buildShieldTx output (3 outputs incl. Shield fee, 0 on-chain fee)
//   - standard : buildSignedTx output (normal on-chain fee; Slipstream)
// plus a `tier1` status note saying whether the browser's own Rebar submission
// already succeeded. The private key is NEVER included.
//
// The payload is NIP-44 encrypted and NIP-59 gift-wrapped (kind 1059) to THIS INSTALL'S claim key (made on first start,
// see scripts/claim-key.mjs; set with setClaimRecipient) with a fresh throwaway sender key, then published to CLAIM_RELAYS.
// wss:// WebSocket connections are exempt from CORS, so this runs straight from
// the browser to any relay. See docs/claim-privacy.md.
//
// nostr-tools is loaded on demand, NOT at module scope (nothing here is needed until a key is found, and this file is
// reached by a static chain from main.js). claim-libs.js loads it from the vendored, hash-verified bundle in app/vendor,
// or from the pinned CDN only if `npm run vendor:claim` has never been run. It also owns the load deadline and clears
// its cache on any failure, so one transient problem cannot become permanent for the session.
import { CLAIM_RELAYS } from "./config.js";

// This install's claim key (npub), from the app (GET /__install.json). null: no key, or the backup copy is switched off.
let RECIPIENT_NPUB = null;
export const setClaimRecipient = (npub) => { RECIPIENT_NPUB = typeof npub === "string" && /^npub1[02-9ac-hj-np-z]{58}$/.test(npub) ? npub : null; return RECIPIENT_NPUB; };
export const claimRecipient = () => RECIPIENT_NPUB;
import { loadNostrTools } from "./claim-libs.js";

export const PAYLOAD_VERSION = 1;
// The higher-fee versions go into the copy only while it stays this small: NIP-44 (wrapped twice) and the relays have
// size limits, and a claim with very many inputs must still get its backup copy.
export const LADDER_PAYLOAD_MAX_CHARS = 30000;

const withLadder = (payload, ladder) => {
  if (!ladder || !ladder.length) return payload;
  const full = { ...payload, variants: { ...payload.variants,
    ladder: ladder.map((v) => ({ txid: v.txid, hex: v.hex, feeSats: v.fee, feeRateSatPerVb: v.feeRateSatPerVb })) } };
  return JSON.stringify(full).length <= LADDER_PAYLOAD_MAX_CHARS ? full : payload;
};

// Assemble the plaintext claim payload. Pure (no crypto, no network). `shield`
// and `standard` are the return objects from prize-claim.js (buildShieldTx /
// buildSignedTx); either may be null. `tier1` is the browser's own Rebar Shield
// attempt result: { attempted, ok, txid?, error? }. NEVER include the priv key.
// `ladder`: the standard variant's higher-fee versions, if any.
export const buildClaimPayload = ({ shield, standard, ladder, tier1, context } = {}) => withLadder({
  v: PAYLOAD_VERSION,
  puzzle: context?.puzzle ?? null,
  target: context?.target ?? null,
  userAddress: context?.userAddress ?? null,
  pubkeyHex: context?.pubkeyHex ?? null,
  ts: context?.ts ?? null,
  tier1: tier1 ?? { attempted: false },
  note: tier1?.ok
    ? `Rebar Shield submission SUCCEEDED (txid ${tier1.txid}). This copy is a backup; act only if it fails to confirm.`
    : `Rebar Shield submission did NOT confirm sent${tier1?.error ? ` (${tier1.error})` : ""}. Submit one of the variants privately: Shield RPC or Slipstream (standard variant).`,
  variants: {
    shield: shield
      ? { txid: shield.txid, hex: shield.hex, feeAddress: shield.shieldAddress, feeSats: shield.shieldFee }
      : null,
    standard: standard
      ? { txid: standard.txid, hex: standard.hex, feeSats: standard.fee }
      : null,
  },
}, ladder);

// Resolve the recipient hex pubkey from this install's claim key (or an override, for tests).
// The override skips the nip19 decode but NOT the module load: giftWrapClaim already
// awaited it for generateSecretKey and nip59 before calling this.
const claimPubkeyHex = async (override) => {
  if (override) return override;
  if (!RECIPIENT_NPUB) throw new Error("this install has no claim key (the backup copy is off)");
  const { nip19 } = await loadNostrTools();
  const d = nip19.decode(RECIPIENT_NPUB);
  if (d.type !== "npub") throw new Error(`the claim key is not an npub (got ${d.type})`);
  return d.data;
};

// NIP-44 encrypt + NIP-59 gift-wrap the payload to the claim key, signed by a
// fresh throwaway key (the user has no persistent Nostr identity, and we want
// none). Resolves to the signed kind-1059 gift-wrap event. `recipientHex` overrides
// this install's claim key, for testing only.
//
// ASYNC because it loads nostr-tools on demand (see the top of this file), so it can
// now fail on a network problem rather than only on bad input. Callers must treat
// that as a reportable status, not a fatal error: this is the user's backup
// copy, and the finder holds the key and the signed hex either way. See the guard in
// claim-orchestrator.js.
export const giftWrapClaim = async (payload, { recipientHex, createdAt } = {}) => {
  const { generateSecretKey, nip59 } = await loadNostrTools();
  const recipient = await claimPubkeyHex(recipientHex);
  const senderSK = generateSecretKey();                 // ephemeral, discarded
  const rumor = {
    kind: 14,
    created_at: createdAt ?? Math.floor(Date.now() / 1000),
    tags: [["p", recipient]],
    content: JSON.stringify(payload),
  };
  return nip59.wrapEvent(rumor, senderSK, recipient);
};

// Publish a signed event to one relay over a raw wss:// WebSocket. Resolves
// true on OK-accepted, false on OK-rejected; rejects on timeout / ws error.
// Raw WS (not SimplePool) keeps this dependency-light and works in the browser.
const publishToRelay = (url, event, timeoutMs = 8000) =>
  new Promise((resolve, reject) => {
    let done = false;
    let ws;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      try { ws && ws.close(); } catch {}
      fn(arg);
    };
    try { ws = new WebSocket(url); }
    catch (e) { return reject(new Error(`relay ${url}: ${e.message}`)); }
    const timer = setTimeout(() => finish(reject, new Error(`relay ${url}: timeout`)), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", event]));
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg[0] === "OK" && msg[1] === event.id) {
        clearTimeout(timer);
        finish(resolve, msg[2] === true);
      }
    };
    ws.onerror = () => { clearTimeout(timer); finish(reject, new Error(`relay ${url}: ws error`)); };
  });

// Publish the gift wrap to all configured relays. Never throws: returns a
// summary so the caller can decide to queue (offline) or fall back to the
// manual path. Resolves after every relay settles.
export const publishClaim = async (wrap, relays = CLAIM_RELAYS) => {
  const settled = await Promise.allSettled(relays.map((r) => publishToRelay(r, wrap)));
  const perRelay = relays.map((url, i) => {
    const r = settled[i];
    return {
      url,
      ok: r.status === "fulfilled" && r.value === true,
      error: r.status === "rejected" ? r.reason.message
           : (r.status === "fulfilled" && r.value === false ? "rejected by relay" : null),
    };
  });
  return { anyAccepted: perRelay.some((r) => r.ok), perRelay, eventId: wrap.id };
};

// Full Tier-2: assemble -> gift-wrap -> publish. Caller decides whether to queue
// on total failure (offline) or surface the manual fallback.
export const relayClaim = async ({ shield, standard, tier1, context, relays } = {}) => {
  const payload = buildClaimPayload({ shield, standard, tier1, context });
  const wrap = await giftWrapClaim(payload, { createdAt: context?.ts });
  const pub = await publishClaim(wrap, relays);
  return { ...pub, payload };
};
