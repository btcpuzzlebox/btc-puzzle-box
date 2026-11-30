// Watches the address of the puzzle being searched and says when someone else solves it. Spending from a puzzle
// address needs its private key, so any NEW spend means somebody has the key:
//   spending  a transaction spending the prize is in the mempool: someone is claiming it right now
//   solved    a spend confirmed: the puzzle is solved (balance shown; it may be empty)
// Spends that already happened when watching started (puzzles whose public key was revealed by a small spend, e.g.
// #140) are the baseline, not news. Our own claim spends the address too: isOurs() silences the watch then.
// Public explorer GETs of the puzzle address only (everyone watches these addresses). Each kind is reported once.

export const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];

export const createSolvedWatch = ({
  address, fetchFn = (...a) => fetch(...a), explorers = EXPLORERS, intervalMs = 5 * 60 * 1000, timeoutMs = 15000,
  isOurs = () => false, onEvent = () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) => {
  if (!/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(String(address))) throw new Error("solved watch needs a puzzle address");
  let baseline = null, timer = null, stopped = false;
  const fired = new Set();
  let turn = 0;

  const read = async () => {
    let last;
    for (let k = 0; k < explorers.length; k++) {
      const base = explorers[(turn + k) % explorers.length];
      try {
        const r = await fetchFn(`${base}/address/${address}`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) { last = new Error(`HTTP ${r.status}`); continue; }
        const j = await r.json(), c = j && j.chain_stats, m = j && j.mempool_stats;
        if (!c || !m || ![c.funded_txo_sum, c.spent_txo_sum, c.spent_txo_count, m.spent_txo_count].every(Number.isFinite)) { last = new Error("unexpected answer"); continue; }
        turn = (turn + k + 1) % explorers.length;   // spread the polling over the explorers
        return { spent: c.spent_txo_count, mempoolSpends: m.spent_txo_count, balance: BigInt(c.funded_txo_sum) - BigInt(c.spent_txo_sum) };
      } catch (e) { last = e; }
    }
    throw last || new Error("no explorer answered");
  };

  const emit = (kind, ev) => { if (fired.has(kind)) return null; fired.add(kind); const e = { kind, address, ...ev }; try { onEvent(e); } catch { /* UI only */ } return e; };

  // one check; returns the event it raised (or null). Safe to call directly (tests do).
  const pollOnce = async () => {
    let s;
    try { s = await read(); } catch (e) { return { error: e.message }; }
    if (baseline === null) { baseline = s.spent; return null; }
    if (isOurs()) return null;
    if (s.spent > baseline) return emit("solved", { balance: s.balance, empty: s.balance === 0n });
    if (s.mempoolSpends > 0) return emit("spending", { balance: s.balance });
    return null;
  };

  const loop = async () => {
    timer = null;
    if (stopped) return;
    await pollOnce();
    if (!stopped && !fired.has("solved")) { timer = setTimer(loop, intervalMs); timer && timer.unref && timer.unref(); }
  };

  return {
    start() { stopped = false; if (!timer) { timer = setTimer(loop, 0); timer && timer.unref && timer.unref(); } },
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
    pollOnce,
    baseline: () => baseline,
  };
};
