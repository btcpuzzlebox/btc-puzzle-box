// Keys checked across ALL sessions, kept in localStorage so the count survives restarts.
//
// The search reports a running total for the current session (it starts at 0 on every Start, and the native worker's
// count also starts again at 0 if the worker is restarted mid-search). This turns those running totals into increments
// and adds them to a stored lifetime total. Saves are throttled; flush() saves now (on Stop and when the page closes).
// Storage that is missing, full or blocked only means the total is not remembered: it never breaks the search.

export const LIFETIME_KEY = "puzzlecrack.totalCheckedAllSessions";

const parse = (v) => {
  if (typeof v !== "string" || !/^\d{1,60}$/.test(v)) return 0n;   // anything odd counts as zero, never as NaN
  return BigInt(v);
};

export const createLifetimeCounter = ({ storage = null, key = LIFETIME_KEY, now = () => Date.now(), saveEveryMs = 5000 } = {}) => {
  let total = 0n;
  try { total = parse(storage && storage.getItem(key)); } catch { total = 0n; }
  let last = 0n;          // the last running total seen in this session
  let dirty = false, savedAt = now();

  const flush = () => {
    if (!dirty) return;
    try { if (storage) storage.setItem(key, total.toString()); } catch { /* not remembered; the search goes on */ }
    dirty = false; savedAt = now();
  };

  return {
    // a new search started: its running total begins at 0
    startSession() { last = 0n; },
    // a progress report: the session's running total so far. Returns the lifetime total.
    observe(sessionTotal) {
      const t = BigInt(sessionTotal);
      if (t < 0n) return total;
      const delta = t >= last ? t - last : t;   // lower than before: the count restarted (worker restart), so all of t is new
      last = t;
      if (delta > 0n) { total += delta; dirty = true; }
      if (dirty && now() - savedAt >= saveEveryMs) flush();
      return total;
    },
    flush,
    value: () => total,
  };
};
