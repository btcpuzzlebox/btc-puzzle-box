// The fee ladder of a stalled claim. When the claim was built, up to two higher-fee versions of the standard
// transaction were signed with it (prize-claim.js buildLadder). If the claim watch reports it stalled, the next one is
// sent to MARA Slipstream, and only there: never to Shield, never to a public explorer or node. It signs nothing and
// holds no key, only the signed transactions.
//
//   stalled at 6 blocks    the lowest version never tried is sent
//   stalled at 12 blocks   the next one never tried
//   confirmed, lost-race, final    done: nothing more is sent
//
// Each version is sent automatically at most once. A button can send the next one sooner (sendNext). A version whose
// send failed on the way (no answer from Slipstream) stays available to the button; one Slipstream refused does not.
// State is persisted (when `storage` is given) so a restart of the app carries on. No transaction hex goes into a message.
import { submitToSlipstream } from "./slipstream.js";

export const LADDER_STORAGE_KEY = "claimLadder";
const STALL_SENDS_FROM = 6;   // blocks
const ENDS = new Set(["confirmed", "lost-race", "final"]);
// Slipstream answered and said no to this transaction: a 4xx answer (slipstream.js puts the HTTP status on the error),
// but not 429, which only means "later". A 5xx or gateway page, a timeout or an odd answer is an outage, not a refusal.
const isRefusal = (e) => Number.isInteger(e && e.status) && e.status >= 400 && e.status < 500 && e.status !== 429;
const TXID_RE = /^[0-9a-f]{64}$/i;

export const createClaimLadder = ({
  storage = null, storageKey = LADDER_STORAGE_KEY, submit = submitToSlipstream, onEvent = () => {}, now = () => Date.now(),
} = {}) => {
  let state = null, busy = false, stopped = false;

  const save = () => {
    try {
      if (!storage) return;
      if (state && !state.done) storage.setItem(storageKey, JSON.stringify(state)); else storage.removeItem(storageKey);
    } catch { /* best effort */ }
  };
  const emit = (e) => { try { onEvent(e); } catch { /* a UI handler must never break the ladder */ } };

  // the lowest version that can still be sent; auto: only one never tried
  const next = (auto) => {
    if (stopped || !state || state.done) return null;
    return state.versions.find((v) => !v.sent || (!auto && !v.sent.ok && !v.sent.refused)) || null;
  };

  // the send under way (button or automatic), for an automatic one to wait on
  let inflight = Promise.resolve();
  // automatic sends, one after the other: the watch can report the 6- and the 12-block stall in the same poll (after a
  // sleep or a restart), and the second must not be lost because the first is still on its way
  let autoChain = Promise.resolve();

  const send = (v) => {
    if (!v || busy) return Promise.resolve(false);
    busy = true;
    inflight = sendNow(v);
    return inflight;
  };
  const sendNow = async (v) => {
    const run = state;
    // marked before it leaves: a restart while it is under way does not send it a second time by itself
    v.sent = { at: now(), ok: false, error: "not finished" };
    let event;
    try {
      save();
      await submit(v.hex, v.txid);
      v.sent = { at: now(), ok: true, error: null };
      event = { kind: "ladder-sent", level: "info", message: `Higher-fee version (${v.rate} sat/vB) sent privately to MARA Slipstream: ${v.txid}.` };
    } catch (e) {
      // the pool's own words, capped and without any long run of hex it may have echoed back
      const error = String(e && e.message || e).replace(/[0-9a-f]{80,}/gi, "...").slice(0, 200);
      v.sent = { at: now(), ok: false, error, ...(isRefusal(e) ? { refused: true } : {}) };
      event = { kind: "ladder-refused", level: "warn", message: v.sent.refused
        ? `Higher-fee version (${v.rate} sat/vB) refused by Slipstream: submit it privately yourself (it is in the claim file). (${error})`
        : `Higher-fee version (${v.rate} sat/vB) not sent: Slipstream did not take it (${error}). Try again with the button, or submit it privately yourself (it is in the claim file).` };
    } finally { busy = false; }
    if (run === state && !stopped) {   // a claim that took over meanwhile keeps its own state and status
      save();
      emit({ ...event, rate: v.rate, txid: v.txid });
    }
    return v.sent.ok;
  };

  return {
    // versions: buildLadder's [{ hex, txid, fee, feeRateSatPerVb }]
    start(versions) {
      state = { v: 1, done: false, versions: (versions || []).map((x) => ({ txid: x.txid, hex: x.hex, rate: Number(x.feeRateSatPerVb ?? x.rate), fee: x.fee, sent: null })) };
      if (!state.versions.length) state.done = true;
      save();
    },
    // After a restart: the versions and which of them were sent. Returns true if there was a ladder.
    resume() {
      try {
        const s = storage && JSON.parse(storage.getItem(storageKey) || "null");
        if (!s || s.v !== 1 || s.done || !Array.isArray(s.versions) || !s.versions.length
          || !s.versions.every((x) => x && TXID_RE.test(String(x.txid)) && typeof x.hex === "string")) return false;
        state = s;
        return true;
      } catch { return false; }
    },
    // the claim watch's events (claim-watch.js)
    async onWatchEvent(e) {
      if (!state || state.done || !e) return false;
      if (ENDS.has(e.kind)) { state.done = true; save(); return false; }
      if (e.kind !== "stalled" || !(e.blocks >= STALL_SENDS_FROM)) return false;
      const turn = autoChain.then(async () => {
        while (busy) await inflight.catch(() => {});
        return send(next(true));
      });
      autoChain = turn.catch(() => {});
      return turn;
    },
    // the button
    sendNext: () => send(next(false)),
    nextUnsent() { const v = next(false); return v ? { txid: v.txid, rate: v.rate, fee: v.fee } : null; },
    sending: () => busy,
    // another claim took over: this one sends nothing more
    stop() { stopped = true; },
  };
};
