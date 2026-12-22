// Dynamic fee rate for the standard claim variant.
//
// The standard (Slipstream) transaction used to pay a fixed 69 sat/vB. This module chooses the rate at hit time from
// live network quotes: the highest healthy quote wins (a claim races other finders, a cheap overpay beats a loss), with
// headroom, never below the old 69 floor, never above a cap, and never more than the prize can afford.
// Nothing here throws on bad network: decideClaimFee always returns a usable rate (falling back to the floor).

export const FEE_POLICY = Object.freeze({ floor: 69, cap: 2000, headroom: 1.5, sane: 100000, deadlineMs: 3500 });
export const MAX_FEE_RATE_SAT_PER_VB = 5000n;   // absolute ceiling enforced by the transaction builder

export const DEFAULT_FEE_SOURCES = Object.freeze([
  { name: "mempool.space", url: "https://mempool.space/api/v1/fees/recommended",
    pick: (j) => j && j.fastestFee },
  { name: "blockstream.info", url: "https://blockstream.info/api/fee-estimates",
    pick: (j) => j && (j["1"] ?? j["2"]) },
]);

// number|bigint -> BigInt, rounded up, within [1, MAX]; anything else throws.
export const normalizeFeeRate = (r) => {
  let n;
  if (typeof r === "bigint") n = r;
  else if (typeof r === "number" && Number.isFinite(r)) n = BigInt(Math.ceil(r));
  else throw new Error(`fee rate must be a finite number, got ${String(r)}`);
  if (n < 1n || n > MAX_FEE_RATE_SAT_PER_VB) throw new Error(`fee rate ${n} sat/vB outside 1..${MAX_FEE_RATE_SAT_PER_VB}`);
  return n;
};

// Highest fee rate (sat/vB) the prize can pay for a one-output claim and still leave `userPayout` for the user.
export const affordableFeeRate = ({ totalInput, userPayout, numInputs, vbytes }) => {
  const v = BigInt(typeof vbytes === "function" ? vbytes(numInputs, 1) : vbytes);
  return Number((BigInt(totalInput) - BigInt(userPayout)) / v);
};

// The higher-fee versions of the standard variant, signed with it in case the claim stalls: 2x and 4x the rate it
// actually used, never above the builder's ceiling or what the prize can pay. A rate that is not higher than the one
// below it is left out. affordableMax is optional (unknown: no bound of ours; the builder still refuses dust).
export const ladderRates = ({ rate, affordableMax, ceiling = Number(MAX_FEE_RATE_SAT_PER_VB), steps = [2, 4] } = {}) => {
  const num = (x, what) => {
    if (typeof x !== "number" || !Number.isFinite(x)) throw new Error(`${what} must be a finite number, got ${String(x)}`);
    return x;
  };
  const base = num(rate, "rate");
  const max = Math.floor(Math.min(num(ceiling, "ceiling"), affordableMax === undefined ? Infinity : num(affordableMax, "affordableMax")));
  const out = [];
  let below = base;
  for (const step of steps) {
    const r = Math.min(Math.ceil(base * step), max);
    if (r > below) { out.push(r); below = r; }
  }
  return out;
};

export const validQuote = (q, sane = FEE_POLICY.sane) =>
  typeof q === "number" && Number.isFinite(q) && q > 0 && q <= sane;

// quotes: [{source, rate}]. affordableMax: highest rate the prize can pay (optional).
export const chooseFeeRate = ({ quotes = [], floor = FEE_POLICY.floor, cap = FEE_POLICY.cap,
                                headroom = FEE_POLICY.headroom, affordableMax } = {}) => {
  const used = [], dropped = [];
  for (const q of quotes) (q && validQuote(q.rate) ? used : dropped).push(q);
  let rate = floor, basis = "floor";
  if (used.length) {
    const want = Math.ceil(Math.max(...used.map((q) => q.rate)) * headroom);
    if (want > floor) { rate = want; basis = "network"; }
  }
  if (rate > cap) { rate = cap; basis = "cap"; }
  if (affordableMax !== undefined && Number.isFinite(affordableMax) && rate > affordableMax) {
    rate = Math.max(1, Math.floor(affordableMax)); basis = "affordability";
  }
  const reason = `fee ${rate} sat/vB (${basis}; ${used.length} quote${used.length === 1 ? "" : "s"} used` +
    `${dropped.length ? `, ${dropped.length} dropped` : ""})`;
  return { rate, basis, used, dropped, reason };
};

export const fetchFeeQuotes = async ({ fetchFn = globalThis.fetch, sources = DEFAULT_FEE_SOURCES,
                                       timeoutMs = FEE_POLICY.deadlineMs } = {}) => {
  const one = async (s) => {
    let timer;
    const guard = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), timeoutMs + 250); });
    try {
      const run = (async () => {
        const res = await fetchFn(s.url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
        return s.pick(await res.json());
      })();
      return { source: s.name, rate: await Promise.race([run, guard]) };
    } catch (e) {
      return { source: s.name, rate: NaN, error: String(e && e.message || e).slice(0, 100) };
    } finally { clearTimeout(timer); }
  };
  return Promise.all(sources.map(one));
};

// Background tracker: keeps the latest quotes warm so the hit path does not wait on the network.
export const createFeeTracker = ({ fetchFn, sources, timeoutMs, intervalMs = 600000, maxAgeMs = 1800000,
                                   now = Date.now, setTimer = setInterval, clearTimer = clearInterval,
                                   onUpdate } = {}) => {
  let last = null, timer = null;
  const refresh = async () => {
    const quotes = await fetchFeeQuotes({ fetchFn, sources, timeoutMs });
    if (quotes.some((q) => validQuote(q.rate))) {
      last = { quotes, at: now() };
      if (onUpdate) { try { onUpdate(last); } catch { /* listener errors never matter */ } }
    }
    return last;
  };
  return {
    start() { if (timer === null) { refresh().catch(() => {}); timer = setTimer(() => refresh().catch(() => {}), intervalMs); } },
    stop() { if (timer !== null) { clearTimer(timer); timer = null; } },
    latest() { return last && now() - last.at <= maxAgeMs ? last : null; },
    refresh,
  };
};

// Pure-ish decision for a claim: tracker cache first, one live fetch if the cache is cold. Never throws.
export const decideClaimFee = async ({ tracker, fetchFn, sources, totalInput, numInputs, userPayout, dust = 546n,
                                       vbytes, policy = FEE_POLICY } = {}) => {
  try {
    let snap = tracker && tracker.latest();
    if (!snap) {
      const quotes = await fetchFeeQuotes({ fetchFn, sources, timeoutMs: policy.deadlineMs });
      snap = { quotes };
    }
    let affordableMax;
    if (totalInput !== undefined && userPayout !== undefined && vbytes !== undefined) {
      // fee for a one-output tx must still leave the user's payout
      affordableMax = affordableFeeRate({ totalInput, userPayout, numInputs, vbytes });
    }
    return { ...chooseFeeRate({ quotes: snap.quotes, floor: policy.floor, cap: policy.cap,
                                headroom: policy.headroom, affordableMax }), affordableMax };
  } catch (e) {
    return { rate: policy.floor, basis: "floor", used: [], dropped: [],
             reason: `fee ${policy.floor} sat/vB (floor; fee lookup failed: ${String(e && e.message || e).slice(0, 80)})` };
  }
};
