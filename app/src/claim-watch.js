// Watches what happens to a submitted claim. READ-ONLY: it never submits or signs anything and holds no key.
//
// The standard and the Shield variant spend the SAME inputs, so at most one of them can ever confirm; the watcher follows
// both txids. It also follows the prize inputs themselves: if any of them is spent by a transaction that is NOT ours,
// somebody else got there first, and that is reported at once (level "critical").
//
//   confirmed     one of our transactions is in a block                     (success)
//   final         ... and has reached the final confirmation depth           (success)
//   lost-race     a prize input was spent by a transaction that is not ours  (critical)
//   stalled       no confirmation after 3 / 6 / 12 blocks, with advice       (warn)
//   unverifiable  no explorer reachable for a while (the claim is unaffected) (warn)
//   seen-in-mempool, reorg, recovered, started                               (info / warn)
//
// Uses the Esplora REST API that mempool.space and blockstream.info both serve:
//   GET /blocks/tip/height          GET /tx/:txid/status          GET /tx/:txid/outspend/:vout
// Privacy: it asks about our txids (which reveal nothing about the transaction) and about the public prize outputs
// (which everyone watches). It never sends a transaction, a key or a public key.
// State is persisted (when `storage` is given) so a restart of the app resumes watching.

export const DEFAULT_PROVIDERS = Object.freeze(["https://mempool.space/api", "https://blockstream.info/api"]);
export const WATCH_DEFAULTS = Object.freeze({
  intervalMs: 60_000, errorIntervalMs: 120_000, maxIntervalMs: 600_000,
  finalConfs: 6, stallBlocks: [3, 6, 12], unverifiableAfter: 5, timeoutMs: 15_000,
});

const TXID_RE = /^[0-9a-f]{64}$/;
const short = (t) => `${String(t).slice(0, 10)}...`;
const WHICH = { standard: "standard", shield: "Shield" };
const MAX_LADDER = 4;
// every transaction of ours, as [which, txid]: the two variants, then the higher-fee versions of the standard one
const ownTxids = ({ txids, ladderRates = [] }) => [
  ["standard", txids.standard], ["shield", txids.shield],
  ...(txids.ladder || []).map((t, i) => [ladderRates[i] ? `higher-fee (${ladderRates[i]} sat/vB)` : "higher-fee", t]),
].filter(([, t]) => t);

export function describeEvent(e) {
  const w = WHICH[e.which] || e.which;
  switch (e.kind) {
    case "started": return `Watching the claim on public explorers (every ${Math.round(e.intervalMs / 1000)} s): standard ${short(e.txids.standard)}${e.txids.shield ? `, Shield ${short(e.txids.shield)}` : ""}${e.txids.ladder ? `, ${e.txids.ladder.length} higher-fee version${e.txids.ladder.length === 1 ? "" : "s"}` : ""}.`;
    case "seen-in-mempool": return `The ${w} transaction ${short(e.txid)} is visible in the public mempool.`;
    case "confirmed": return `CONFIRMED: the ${w} transaction ${e.txid} is in block ${e.height} (${e.confirmations} confirmation${e.confirmations === 1 ? "" : "s"}).`;
    case "final": return `Claim final: ${e.confirmations} confirmations.`;
    case "lost-race": return `ALERT: prize input ${e.outpoint} was spent by transaction ${e.spender}, which is NOT yours${e.spenderConfirmed ? " (already confirmed)" : " (still unconfirmed)"}. The prize may have been taken. Check the transaction on an explorer. Your key and signed transactions are still saved.`;
    case "stalled":
      if (e.blocks >= 12) return `Still unconfirmed after ${e.blocks} blocks (about ${e.blocks * 10 / 60} hours). If Shield accepted its variant but never mined it, only the standard variant can still confirm: submit that transaction yourself, privately, to a direct-to-miner service (its hex is in the claim panel). Do not paste it into a public explorer or node.`;
      if (e.blocks >= 6) return `Still unconfirmed after ${e.blocks} blocks (about an hour). Consider submitting the standard transaction yourself, privately, to another direct-to-miner service (its hex is in the claim panel). Do not paste it into a public explorer or node.`;
      return `No confirmation yet after ${e.blocks} blocks (about ${e.blocks * 10} minutes). Private pools can take a while; keep the app running.`;
    case "unverifiable": return `Cannot reach any block explorer (${e.failures} failed checks in a row). The claim itself is unaffected; its confirmation cannot be verified until an explorer answers again.`;
    case "recovered": return "Block explorers are reachable again; watching resumed.";
    case "reorg": return "A block that contained the claim was reorganized away; it is unconfirmed again and being watched.";
    default: return String(e.kind);
  }
}

export const createClaimWatch = ({
  fetchFn = (...a) => globalThis.fetch(...a), now = () => Date.now(), storage = null, storageKey = "claimWatch",
  onEvent = () => {}, providers = DEFAULT_PROVIDERS, setTimer = setTimeout, clearTimer = clearTimeout, ...overrides
} = {}) => {
  const cfg = { ...WATCH_DEFAULTS, ...overrides };
  let state = null, timer = null;

  const save = () => { try { if (storage) { if (state && !state.done) storage.setItem(storageKey, JSON.stringify(state)); else storage.removeItem(storageKey); } } catch { /* best effort */ } };
  const emit = (e) => { const ev = { ...e, level: e.level || "info" }; ev.message = describeEvent({ ...ev, intervalMs: cfg.intervalMs }); try { onEvent(ev); } catch { /* a UI handler must never break the watcher */ } return ev; };
  const once = (key, e) => { if (state.fired[key]) return null; state.fired[key] = true; return emit(e); };

  // Ask the providers in turn; a 404 is an answer ("not found"), anything else that is not OK moves on to the next provider.
  const get = async (path, asText = false) => {
    let last;
    for (const base of providers) {
      try {
        const res = await fetchFn(`${base}${path}`, { signal: AbortSignal.timeout(cfg.timeoutMs) });
        if (res.status === 404) return { found: false };
        if (res.status === 429) { last = new Error(`rate limited by ${new URL(base).host}`); continue; }
        if (!res.ok) { last = new Error(`HTTP ${res.status} from ${new URL(base).host}`); continue; }
        return { found: true, body: asText ? await res.text() : await res.json() };
      } catch (e) { last = e; }
    }
    throw last || new Error("no explorer configured");
  };

  const fail = (e) => {
    state.failures = (state.failures || 0) + 1;
    if (state.failures >= cfg.unverifiableAfter) once("unverifiable", { kind: "unverifiable", level: "warn", failures: state.failures });
    save();
    return { ok: false, error: e && e.message ? e.message : String(e) };
  };

  // One round of checks. Safe to call directly (tests do); the scheduler calls it too.
  const pollOnce = async () => {
    if (!state || state.done) return { ok: true, idle: true };
    let tip;
    try {
      const t = await get("/blocks/tip/height", true);
      tip = t.found ? parseInt(String(t.body).trim(), 10) : NaN;
      if (!Number.isInteger(tip) || tip < 1) throw new Error("unexpected chain height answer");
    } catch (e) { return fail(e); }
    if (state.tipAtStart == null) state.tipAtStart = tip;

    const mine = [];
    const spenders = [];
    try {
      for (const [which, txid] of ownTxids(state)) {
        const r = await get(`/tx/${txid}/status`);
        if (!r.found || !r.body) continue;
        mine.push({ which, txid, ...(r.body.confirmed === true && Number.isInteger(r.body.block_height) ? { confirmed: true, height: r.body.block_height } : { confirmed: false }) });
      }
      for (const op of state.outpoints) {
        const r = await get(`/tx/${op.txid}/outspend/${op.vout}`);
        if (r.found && r.body && r.body.spent === true) spenders.push({ op, txid: String(r.body.txid || ""), confirmed: !!(r.body.status && r.body.status.confirmed) });
      }
    } catch (e) { return fail(e); }

    if (state.failures >= cfg.unverifiableAfter) { state.fired.unverifiable = false; emit({ kind: "recovered" }); }
    state.failures = 0;

    const ours = new Set(ownTxids(state).map(([, t]) => t));
    const events = [];
    const push = (ev) => { if (ev) events.push(ev); };

    for (const m of mine) if (!m.confirmed) push(once(`seen:${m.txid}`, { kind: "seen-in-mempool", which: m.which, txid: m.txid }));

    const hit = mine.find((m) => m.confirmed);
    if (hit) {
      const { which, txid, height } = hit, confirmations = tip - height + 1;
      state.confirmed = { which, txid, height };
      push(once(`confirmed:${txid}:${state.reorgs || 0}`, { kind: "confirmed", level: "success", which, txid, height, confirmations }));
      if (confirmations >= cfg.finalConfs) { push(once("final", { kind: "final", level: "success", which, txid, confirmations })); state.done = true; }
    } else if (state.confirmed) {
      state.reorgs = (state.reorgs || 0) + 1; state.confirmed = null;
      push(emit({ kind: "reorg", level: "warn" }));
    }

    for (const sp of spenders) {
      if (ours.has(sp.txid)) continue;      // spent by our other variant: that is us
      push(once(`lost:${sp.txid}`, { kind: "lost-race", level: "critical", outpoint: `${sp.op.txid}:${sp.op.vout}`, spender: sp.txid, spenderConfirmed: sp.confirmed }));
    }

    if (!hit) {
      const blocks = tip - state.tipAtStart;
      for (const n of cfg.stallBlocks) if (blocks >= n) push(once(`stall:${n}`, { kind: "stalled", level: "warn", blocks: n }));
    }
    save();
    return { ok: true, tip, events, confirmed: !!hit, spenders: spenders.length };
  };

  const schedule = (delay) => {
    if (timer) clearTimer(timer);
    timer = null;
    if (!state || state.done) return;
    timer = setTimer(async () => {
      timer = null;
      let r; try { r = await pollOnce(); } catch (e) { r = { ok: false }; }
      const backoff = r.ok ? cfg.intervalMs : Math.min(cfg.maxIntervalMs, cfg.errorIntervalMs * 2 ** Math.max(0, Math.min(6, (state && state.failures || 1) - 1)));
      schedule(backoff);
    }, delay);
    if (timer && timer.unref) timer.unref();
  };

  const validate = (info) => {
    const tx = info && info.txids;
    if (!tx || !TXID_RE.test(String(tx.standard))) throw new Error("claim watch needs the standard txid");
    if (tx.shield != null && !TXID_RE.test(String(tx.shield))) throw new Error("invalid Shield txid");
    if (tx.ladder != null && !(Array.isArray(tx.ladder) && tx.ladder.length <= MAX_LADDER && tx.ladder.every((t) => TXID_RE.test(String(t))))) throw new Error("invalid higher-fee txids");
    if (!Array.isArray(info.outpoints) || info.outpoints.length === 0 || !info.outpoints.every((o) => o && TXID_RE.test(String(o.txid)) && Number.isInteger(o.vout) && o.vout >= 0))
      throw new Error("claim watch needs the prize outpoints");
  };

  return {
    // info: { txids: { standard, shield|null, ladder? }, ladderRates?, outpoints: [{ txid, vout }] }
    start(info, { run = true } = {}) {
      validate(info);
      const ladder = info.txids.ladder && info.txids.ladder.length ? [...info.txids.ladder] : null;
      state = { v: 1, txids: { standard: info.txids.standard, shield: info.txids.shield || null, ...(ladder ? { ladder } : {}) },
        ...(ladder && info.ladderRates ? { ladderRates: info.ladderRates.map(Number) } : {}), outpoints: info.outpoints.map((o) => ({ txid: o.txid, vout: o.vout })),
        startedAt: now(), tipAtStart: null, confirmed: null, fired: {}, failures: 0, reorgs: 0, done: false };
      save();
      emit({ kind: "started", txids: state.txids });
      if (run) schedule(0);
    },
    // After a restart: continue a watch that was in progress. Returns true if there was one.
    resume({ run = true } = {}) {
      try {
        const s = storage && JSON.parse(storage.getItem(storageKey) || "null");
        if (!s || s.v !== 1 || s.done || !s.txids || !TXID_RE.test(String(s.txids.standard))) return false;
        validate({ txids: s.txids, outpoints: s.outpoints });
        state = { ...s, fired: s.fired || {}, failures: 0 };
      } catch { return false; }
      emit({ kind: "started", txids: state.txids });
      if (run) schedule(0);
      return true;
    },
    stop() { if (timer) clearTimer(timer); timer = null; },
    pollOnce,
    snapshot: () => (state ? JSON.parse(JSON.stringify(state)) : null),
  };
};
