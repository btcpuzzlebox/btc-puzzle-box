'use strict';
// Sees every claim in progress through to a private pool (CONTEXT.md). The page builds, signs and submits a claim, as
// it always has; this keeps the record of it (electron/claim-store.js) and decides when the page runs it:
//
//   * at once when a key is found, and again at every start of the app until a pool accepted it;
//   * after a failure, again after 30 s, 1, 2, 5 and 10 minutes, then every 15 minutes, never giving up
//     (an offline attempt is retried after 10 s and does not count);
//   * one run at a time per claim: a run holds a lease, and a lease that runs out (the page died mid-run) counts as a
//     failed attempt;
//   * the clock decides, not a long timer, so after sleep every overdue claim runs on the next tick (and on 'resume').
//
// A sealed record that will not open here (a locked or reset keyring, a reset Windows password) is never run, retried,
// ended or touched: it is reported once (changed and notify) and kept as it is until it opens again. sealLabel: the
// sealer's wording (electron/key-sealer.js sealerLabel).
//
// A claim a pool accepted but whose end could not be written (no room for the key's file or the receipt) is never sent to
// the page again: it is ended here, at once after a start, then on the same backoff. It is not busy: nothing waits for it.
//
// When a claim is due and the page is not there (loading, crashed, window gone) it asks for the page (ensurePage) and
// waits; after a minute it says so once. Pure Node: store, clock, timers and the page are injected.
const { sealerLabel } = require('./key-sealer');

const BACKOFF_MS = [30e3, 60e3, 120e3, 300e3, 600e3, 900e3];
const OFFLINE_RETRY_MS = 10e3;
const TXID_RE = /^[0-9a-f]{64}$/i;
const HEX_RE = /^[0-9a-f]+$/i;
const MAX_LADDER = 4;

// one higher-fee version of the standard transaction (app/src/claim-ladder.js)
function cleanLadderVersion(v) {
  if (!v || typeof v.hex !== 'string' || !HEX_RE.test(v.hex) || v.hex.length > 800000 || !TXID_RE.test(String(v.txid)) ||
      !Number.isSafeInteger(v.fee) || v.fee < 0 || !Number.isSafeInteger(v.userAmount) || v.userAmount < 0 ||
      !Number.isFinite(v.feeRateSatPerVb) || v.feeRateSatPerVb <= 0 || v.feeRateSatPerVb > 100000) throw new Error('claim: bad higher-fee version');
  return { hex: v.hex.toLowerCase(), txid: String(v.txid).toLowerCase(), fee: v.fee, userAmount: v.userAmount, feeRateSatPerVb: v.feeRateSatPerVb };
}

const backoff = (attempts, rng = Math.random) => {
  const base = BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
  return Math.round(base * (0.9 + 0.2 * rng()));
};

// what the page may store in a record (anything else is dropped; sizes are capped)
function cleanUpdate(o) {
  const c = {};
  if (o.verified === true) c.verified = true;
  if (o.rebuild === true) c.rebuild = true;   // the stored transaction was refused again and again: build a fresh one
  if (o.utxos !== undefined) {
    if (!Array.isArray(o.utxos) || o.utxos.length > 500) throw new Error('claim: bad utxos');
    c.utxos = o.utxos.map((u) => {
      if (!u || !TXID_RE.test(String(u.txid)) || !Number.isInteger(u.vout) || u.vout < 0 || !Number.isSafeInteger(Number(u.value)) || Number(u.value) <= 0) throw new Error('claim: bad utxo');
      const x = { txid: String(u.txid).toLowerCase(), vout: u.vout, value: Number(u.value) };
      if (typeof u.prevTxHex === 'string' && HEX_RE.test(u.prevTxHex) && u.prevTxHex.length <= 400000) x.prevTxHex = u.prevTxHex;
      return x;
    });
  }
  if (o.signed !== undefined) {
    const s = o.signed;
    if (!s || !HEX_RE.test(String(s.standardHex)) || String(s.standardHex).length > 800000 || !TXID_RE.test(String(s.txid))) throw new Error('claim: bad signed transaction');
    c.signed = { standardHex: String(s.standardHex).toLowerCase(), txid: String(s.txid).toLowerCase(), userAmount: Number.isSafeInteger(Number(s.userAmount)) ? Number(s.userAmount) : null };
    if (s.fee !== undefined && Number.isSafeInteger(s.fee) && s.fee >= 0) c.signed.fee = s.fee;
    if (s.feeRateSatPerVb !== undefined && Number.isFinite(s.feeRateSatPerVb) && s.feeRateSatPerVb > 0 && s.feeRateSatPerVb <= 100000) c.signed.feeRateSatPerVb = s.feeRateSatPerVb;
    if (s.ladder !== undefined) {
      if (!Array.isArray(s.ladder) || s.ladder.length > MAX_LADDER) throw new Error('claim: bad higher-fee version');
      if (s.ladder.length) c.signed.ladder = s.ladder.map(cleanLadderVersion);
    }
  }
  if (o.shield !== undefined) {
    const h = o.shield;
    if (!h || typeof h.hex !== 'string' || !HEX_RE.test(h.hex) || h.hex.length > 800000 || !TXID_RE.test(String(h.txid)) || !TXID_RE.test(String(h.standardTxid)) ||
        !Number.isSafeInteger(h.userAmount) || h.userAmount < 0 || !Number.isSafeInteger(h.shieldFee) || h.shieldFee < 0) throw new Error('claim: bad Shield variant');
    c.shield = { hex: h.hex.toLowerCase(), txid: String(h.txid).toLowerCase(), standardTxid: String(h.standardTxid).toLowerCase(), userAmount: h.userAmount, shieldFee: h.shieldFee };
  }
  return c;
}

function createClaimSupervisor({
  store, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval, rng = Math.random,
  sendToPage = () => false, ensurePage = () => {}, notify = () => {}, onChange = () => {}, log = () => {},
  tickMs = 15e3, leaseMs = 180e3, pageWaitMs = 60e3, sealLabel = sealerLabel(),
  onSigned = () => {}, onAccepted = () => {},   // the claim file (electron/claim-file.js): a failure here is logged, never thrown
} = {}) {
  let pageReady = false, timer = null, waitingSince = null, waitNoticeSent = false;
  const unopenedSeen = new Set();
  const held = new Map();     // id -> accepted, when not even the record could keep it: for this run only
  const ending = new Map();   // id -> { tries, at }: when an accepted claim is ended next
  const hook = (fn, r, what) => { try { fn(r); } catch (e) { log(`claim ${r && r.id}: ${what} failed (${e.message})`); } };
  const changed = () => { try { onChange(); } catch (e) { log(`claim onChange: ${e.message}`); } };

  const withHeld = (r) => (r && !r.accepted && held.has(r.id) ? { ...r, accepted: held.get(r.id), inFlightSince: null } : r);
  const active = () => store.active().map(withHeld);
  const later = (id) => {
    const tries = (ending.get(id)?.tries || 0) + 1;
    ending.set(id, { tries, at: now() + BACKOFF_MS[Math.min(tries, BACKOFF_MS.length) - 1] });
  };
  const ended = (rec) => {
    held.delete(rec.id); ending.delete(rec.id);
    log(`claim ${rec.id}: accepted by ${Object.keys(rec.pools).join(' and ')}`);
    hook(onAccepted, rec, 'claim file move');
    return rec;
  };
  const end = (r) => {
    if ((ending.get(r.id)?.at || 0) > now()) return;
    try { ended(store.accept(r.id, r.accepted.pools)); changed(); }
    catch (e) { later(r.id); log(`claim ${r.id}: accepted, but it cannot end yet (${e.message})`); }
  };
  // a pool accepted it and it cannot end: remembered on the record, else here
  const keepAccepted = (id, pools, why) => {
    let r;
    try { r = store.patch(id, { accepted: { pools } }); }
    catch (e) {
      log(`claim ${id}: could not record the acceptance (${e.message}); remembered until the app quits`);
      held.set(id, { pools, at: now() });
      r = withHeld(store.get(id));
    }
    later(id);
    try { notify('BTC Puzzle Box: claim accepted, key file not written', `A private pool accepted the claim for puzzle #${r.puzzle}. Its key could not be saved to a file of its own (${why}), so the claim stays open, with the key in the app's claims folder. Free some disk space: the app tries again.`); } catch { /* UI only */ }
    return r;
  };

  const fail = (r, error, offline) => {
    const attempts = offline ? r.attempts : r.attempts + 1;
    const next = store.patch(r.id, { attempts, inFlightSince: null, lastError: String(error || 'failed').slice(0, 300),
      nextAttemptAt: now() + (offline ? OFFLINE_RETRY_MS : backoff(attempts, rng)) });
    log(`claim ${r.id}: attempt failed (${next.lastError}); next in ${Math.round((next.nextAttemptAt - now()) / 1000)} s`);
    return next;
  };

  const tick = () => {
    let list;
    try { list = active(); } catch (e) { log(`claim store: ${e.message}`); return; }
    let wanted = false;
    for (let r of list) {
      if (r.sealedUnopened) {
        if (!unopenedSeen.has(r.id)) {
          unopenedSeen.add(r.id);
          log(`claim ${r.id}: sealed, cannot open here; not claimable until it opens`);
          try { notify('A found key is sealed and cannot be opened', `The key for puzzle #${r.puzzle} is in the file claims/claim-${r.id}.json in the app's folder, but ${sealLabel.opener} could not open it. ${sealLabel.fix.replace(/try again\.$/, 'restart the app.')} Nothing was changed.`); } catch { /* UI only */ }
          changed();
        }
        continue;
      }
      try {   // one claim's disk error (full, read-only) must not stop the others or throw out of the timer
      if (r.accepted) { end(r); continue; }
      if (r.inFlightSince) {
        if (now() - r.inFlightSince < leaseMs) continue;
        r = fail(r, 'the page did not finish the attempt', false);   // the page died or hung mid-run
      }
      if (r.nextAttemptAt && r.nextAttemptAt > now()) continue;
      if (!pageReady) { wanted = true; continue; }
      r = store.patch(r.id, { inFlightSince: now(), lastAttemptAt: now() });
      let sent = false;
      try { sent = !!sendToPage(r); } catch (e) { log(`claim ${r.id}: could not reach the page: ${e.message}`); }
      // not taken (the page is still loading, or busy): give the lease back and try on the next tick. The page stays
      // "ready": it said so, and only a reload or a crash (pageGone) ends that.
      if (!sent) store.patch(r.id, { inFlightSince: null });
      } catch (e) { log(`claim ${r.id}: ${e.message}`); }
    }
    if (wanted) {
      if (waitingSince === null) waitingSince = now();
      try { ensurePage(); } catch (e) { log(`claim: could not bring the page back: ${e.message}`); }
      if (!waitNoticeSent && now() - waitingSince >= pageWaitMs) {
        waitNoticeSent = true;
        notify('A prize claim is waiting', 'The claim resumes as soon as the app window has loaded. Open BTC Puzzle Box.');
      }
    } else { waitingSince = null; waitNoticeSent = false; }
  };

  const leased = (id) => {
    const r = store.get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    return r;
  };

  return {
    start() {
      // a new start of the app runs nothing yet: a lease left by the previous run (it crashed or quit mid-attempt) is void
      try { for (const r of store.active()) if (r.inFlightSince && !r.sealedUnopened) store.patch(r.id, { inFlightSince: null }); } catch (e) { log(`claim store: ${e.message}`); }
      // a claim signed before the claim file existed, or whose file could not be written then: written now (idempotent)
      try { for (const r of store.active()) if (r.state === 'signed' && r.signed && !r.sealedUnopened) hook(onSigned, r, 'claim file'); } catch (e) { log(`claim store: ${e.message}`); }
      if (!timer) { timer = setTimer(tick, tickMs); timer && timer.unref && timer.unref(); }
      tick();
    },
    stop() { if (timer) clearTimer(timer); timer = null; },
    tick,
    // the worker reported a key: the record first, before anything else (the page is told separately)
    onHit(priv, ctx) {
      const r = store.begin({ priv, puzzle: ctx.puzzle, address: ctx.address, payout: ctx.payout, source: ctx.source });
      changed();
      return r;
    },
    // page lifecycle: it runs claims only once its handlers are in place
    ready() { pageReady = true; tick(); },
    pageGone() { pageReady = false; },
    isPageReady: () => pageReady,
    // the page found (or was handed) a key and is about to run its claim now: the record, with the lease taken
    begin(o, ctx) {
      try {
        const r = withHeld(store.begin({ priv: o.priv, puzzle: ctx.puzzle, address: ctx.address, payout: ctx.payout, source: ctx.source }));
        if (r.state === 'accepted' || r.state === 'dismissed' || r.accepted) return r;   // ended, or a pool has it: no lease
        return store.patch(r.id, { inFlightSince: now(), lastAttemptAt: now(), ...(o.verified === true ? { verified: true } : {}) });
      } finally { changed(); }   // also for a claim that ended before, and after an error: the key may just have got its file
    },
    update(id, o) {
      leased(id);
      const c = cleanUpdate(o || {});
      const r = store.patch(id, { ...c, inFlightSince: now() });
      if (c.signed || c.shield) hook(onSigned, r, 'claim file');
      changed();
      return r;
    },
    accepted(id, pools) {
      const before = leased(id);
      try {
        return ended(store.accept(id, pools));
      } catch (e) {
        if (!e.ending || before.sealedUnopened || !store.get(id)) throw e;
        return keepAccepted(id, pools, e.why || e.message);
      } finally { changed(); }
    },
    failed(id, o = {}) { const r = fail(leased(id), o.error, o.offline === true); changed(); return r; },
    dismiss(id, reason) { leased(id); try { return store.dismiss(id, reason); } finally { changed(); } },
    // the user stops retrying (tray, with a confirmation): the receipt keeps why, the FOUND-KEY file keeps the key
    giveUp(id) { if (withHeld(leased(id)).accepted) throw new Error('claim: a private pool already accepted it'); try { return store.dismiss(id, 'stopped by the user (the key stays in its FOUND-KEY file)', { any: true }); } finally { changed(); } },
    active,
    busy: () => { try { return active().some((r) => !r.sealedUnopened && !r.accepted); } catch { return false; } },
    // the puzzles this app has a claim of: its own spend there is not someone else's (app/src/own-claims.js)
    ours() {
      const mine = (r) => r.state === 'accepted' || String(r.reason || '').startsWith('stopped by the user');
      const puzzles = [...store.active(), ...store.receipts().filter(mine)].map((r) => r.puzzle).filter(Number.isInteger);
      return [...new Set(puzzles)].sort((a, b) => a - b);
    },
    // public view for the tray and the page: no key
    summary() {
      return active().map((r) => ({ id: r.id, state: r.state, puzzle: r.puzzle, payout: r.payout, attempts: r.attempts,
        nextAttemptAt: r.nextAttemptAt, lastError: r.lastError, running: !!r.inFlightSince,
        sealed: !!r.sealed, sealedUnopened: !!r.sealedUnopened, accepted: !!r.accepted }));
    },
  };
}

module.exports = { createClaimSupervisor, backoff, cleanUpdate, BACKOFF_MS };
