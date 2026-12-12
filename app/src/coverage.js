// Per-puzzle search record: how many keys this computer has checked on a puzzle (all sessions) and where in the range
// the searched chunks landed, kept in localStorage.
//
// What it is for, honestly: the search samples chunks at random, and the ranges are so large (#71: ~10^11 chunks) that
// the chance of ever searching a chunk twice is negligible, so this does not change how the search picks chunks. It is
// a record: since the key is uniformly placed in the range, (keys checked) / (range size) is also the chance that it
// would have turned up by now. The map shows where chunks landed (it should look evenly spread).
//
// Chunks are counted when first seen in a progress report (a worker reports about once a second while a chunk lasts
// tens of seconds, so recently seen chunk starts are remembered and not counted again). Keys come from the session's
// running total, which restarts at 0 on Start and after a worker restart (handled like lifetime.js).

export const COVERAGE_BUCKETS = 2000;
const LEGACY_BUCKETS = 400;   // slot count of records saved before 4.20
export const coverageKey = (n) => `puzzlebox.coverage.${n}`;

export const createCoverage = ({ storage = null, puzzle, address, rangeStart, rangeEnd, buckets = COVERAGE_BUCKETS, now = () => Date.now(), saveEveryMs = 5000 } = {}) => {
  const size = rangeEnd - rangeStart + 1n;
  if (size <= 0n) throw new Error("coverage: empty range");
  let rec = null;
  try { rec = JSON.parse((storage && storage.getItem(coverageKey(puzzle))) || "null"); } catch { rec = null; }
  // A record saved with fewer slots (400 before 4.20) is kept: each old slot's count moves to the middle of the slots it
  // now covers, so keys checked and chunks are never lost when the map gets finer.
  const oldLen = rec && Array.isArray(rec.buckets) ? rec.buckets.length : 0;
  const valid = rec && rec.v === 1 && rec.address === address && (oldLen === buckets || (oldLen === LEGACY_BUCKETS && buckets % oldLen === 0)) &&
    rec.buckets.every((x) => Number.isInteger(x) && x >= 0) && /^\d{1,60}$/.test(String(rec.keys)) && Number.isInteger(rec.chunks) && rec.chunks >= 0;
  let keys = valid ? BigInt(rec.keys) : 0n, chunks = valid ? rec.chunks : 0;
  const counts = new Array(buckets).fill(0);
  if (valid) { const f = buckets / oldLen; rec.buckets.forEach((n, i) => { counts[i * f + Math.floor(f / 2)] += n; }); }
  const since = valid && Number.isFinite(rec.since) ? rec.since : now();
  let last = 0n, dirty = false, savedAt = now();
  const recent = [];   // recently seen chunk starts (across GPUs), so a chunk is counted once

  const flush = () => {
    if (!dirty) return;
    try { if (storage) storage.setItem(coverageKey(puzzle), JSON.stringify({ v: 1, address, keys: keys.toString(), chunks, buckets: counts, since })); }
    catch { /* not remembered; the search goes on */ }
    dirty = false; savedAt = now();
  };
  const bucketOf = (start) => {
    let off = start - rangeStart;
    if (off < 0n) off = 0n; else if (off >= size) off = size - 1n;
    return Number((off * BigInt(buckets)) / size);
  };

  return {
    startSession() { last = 0n; },
    // one progress report: the session's running total, and the start of the chunk being searched (BigInt or hex string)
    observe({ sessionTotal, chunkStart } = {}) {
      if (sessionTotal !== undefined) {
        const t = BigInt(sessionTotal);
        if (t >= 0n) { const d = t >= last ? t - last : t; last = t; if (d > 0n) { keys += d; dirty = true; } }
      }
      if (chunkStart !== undefined && chunkStart !== null) {
        const c = typeof chunkStart === "bigint" ? chunkStart : BigInt(String(chunkStart).startsWith("0x") ? chunkStart : "0x" + chunkStart);
        if (!recent.includes(c)) {
          recent.push(c); if (recent.length > 64) recent.shift();
          counts[bucketOf(c)]++; chunks++; dirty = true;
        }
      }
      if (dirty && now() - savedAt >= saveEveryMs) flush();
    },
    flush,
    stats() {
      // fraction of the range checked = chance the key would have turned up by now (keys << range, so overlap is nil)
      const fraction = Number(keys) / Number(size);
      return { puzzle, keys, chunks, size, fraction, since, buckets: counts.slice(), bucketKeys: size / BigInt(buckets) };
    },
    reset() { keys = 0n; chunks = 0; counts.fill(0); recent.length = 0; dirty = true; flush(); },
  };
};

// On a range small enough to be searched about as many keys as it holds (the practice puzzle), random chunks overlap, so
// keys / size overstates what was covered: it can pass 100% with parts never looked at. The share really covered, which
// is also the chance the key would have turned up, is 1 - e^-(keys / size). Returns the stats with that share.
export const coveredShare = (stats) => {
  const fraction = -Math.expm1(-stats.fraction);
  let keys = BigInt(Math.round(fraction * Number(stats.size)));
  if (keys > stats.size) keys = stats.size;
  return { ...stats, fraction, keys };
};

// The chance of finding the key within `seconds` at `rate` keys/s, searching a range of `size` keys. The search samples
// with replacement (every chunk starts at a fresh random point), so hits are a Poisson process:
// P = 1 - exp(-rate * seconds / size), computed with expm1 so a tiny chance does not round to 0.
export const chanceWithin = (rate, seconds, size) => {
  const n = Number(size);
  if (!(rate > 0) || !(seconds > 0) || !(n > 0)) return 0;
  return -Math.expm1(-(rate * seconds) / n);
};
export const DAY_S = 86400, YEAR_S = 365.25 * 86400;

// 136389755553118 -> "136.4 trillion"; below a thousand the plain number. With digits set, always that many decimals
// (85966200000000, cap 1e12, digits 3 -> "85.966 trillion").
export const wordCount = (n, cap = Infinity, digits) => {
  const x = Number(n);
  for (const [v, w] of [[1e30, "nonillion"], [1e27, "octillion"], [1e24, "septillion"], [1e21, "sextillion"], [1e18, "quintillion"], [1e15, "quadrillion"], [1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]]) {
    if (x >= v && v <= cap) {
      const q = x / v;
      if (digits !== undefined) return `${(Math.floor(q * 10 ** digits) / 10 ** digits).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${w}`;
      return `${(q < 99.95 || q >= 1000 ? Math.round(q * 10) / 10 : Math.round(q)).toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: q < 99.95 ? 1 : 0 })} ${w}`;
    }
  }
  return Math.round(x).toLocaleString();
};

// "0.000000012%" / "1 in 8.3 billion": readable forms of a tiny probability (one decimal below 100 of a unit, so "12.1 million")
export const describeChance = (p) => {
  if (!(p > 0)) return { percent: "0%", oneIn: "none yet" };
  const pct = p * 100;
  // plain decimals with three significant digits ("0.000000401%"); scientific only when that would be absurdly long
  const digits = Math.max(2, -Math.floor(Math.log10(pct)) + 2);
  const percent = `${digits > 20 ? pct.toExponential(2) : pct.toFixed(digits)}%`;
  const inv = 1 / p;
  const oneIn = wordCount(inv);
  return { percent, oneIn: `1 in ${oneIn}` };
};
