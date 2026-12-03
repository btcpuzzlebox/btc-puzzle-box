// Puzzle picker support: live balances, the per-puzzle UTXO cache a claim is built from, and switching the target.
// Public explorer GETs of the puzzle addresses only (everyone watches them); nothing about the user is sent.
//
// Why a UTXO cache: a claim needs each prize UTXO with its full previous transaction. For #71 those ship with the app
// (puzzle-utxos.js); for any other puzzle they are fetched, verified (utxo-refresh.js: each previous transaction must hash
// to its txid and pay the target script with exactly that value) and kept here when the puzzle is chosen, so a claim can
// still be built if the explorer is unreachable at the moment of a hit. At hit time the live set is fetched again anyway.
import { PUZZLES } from "./puzzle-table.js";
import { SELECTED_PUZZLE_KEY } from "./config.js";
import { refreshUtxos } from "./utxo-refresh.js";

export const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];
const BAL_KEY = "puzzlebox.balances", UTXO_KEY = (a) => `puzzlebox.utxos.${a}`;
export const BALANCE_TTL_MS = 60 * 60 * 1000;   // balances change only when a puzzle is spent (solved-watch.js watches the searched one)

// Explorer health. A connection to an explorer can stall for minutes (seen with mempool.space after the burst of balance
// lookups at start: every request then hung until its timeout), so one that just failed or timed out is asked last for
// EXPLORER_PENALTY_MS, by balances and by a puzzle switch alike, instead of first again every time.
// In the desktop app the stalled connection itself is dropped too (explorer-fetch.js), so the explorer recovers.
export const EXPLORER_PENALTY_MS = 5 * 60 * 1000;
const badUntil = new Map();   // explorer base URL -> time until which it is asked last
export const explorerOrder = (first = 0, now = Date.now()) => {
  const rot = [...EXPLORERS.slice(first), ...EXPLORERS.slice(0, first)];
  const bad = (b) => (badUntil.get(b) || 0) > now;
  return [...rot.filter((b) => !bad(b)), ...rot.filter(bad)];
};
export const markExplorer = (base, ok, now = Date.now()) => { if (ok) badUntil.delete(base); else badUntil.set(base, now + EXPLORER_PENALTY_MS); };
export const resetExplorerHealth = () => badUntil.clear();
export const explorerName = (base) => { try { return new URL(base).host; } catch { return String(base); } };

const readJson = (storage, k) => { try { return JSON.parse((storage && storage.getItem(k)) || "null"); } catch { return null; } };
const writeJson = (storage, k, v) => { try { storage && storage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

// Confirmed balance of one address in sats (BigInt), from the first explorer that answers. Throws if none does.
export const fetchBalance = async (address, { fetchFn = (...a) => fetch(...a), timeoutMs = 10000, first = 0, now = () => Date.now() } = {}) => {
  let last;
  for (const base of explorerOrder(first, now())) {
    try {
      const r = await fetchFn(`${base}/address/${address}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) { last = new Error(`HTTP ${r.status}`); markExplorer(base, false, now()); continue; }
      const j = await r.json(), c = j && j.chain_stats;
      if (!c || !Number.isFinite(c.funded_txo_sum) || !Number.isFinite(c.spent_txo_sum)) { last = new Error("unexpected answer"); markExplorer(base, false, now()); continue; }
      markExplorer(base, true);
      return BigInt(c.funded_txo_sum) - BigInt(c.spent_txo_sum);
    } catch (e) { last = e; markExplorer(base, false, now()); }
  }
  throw last || new Error("no explorer answered");
};

// Balances of every listed puzzle, a few at a time, cached for BALANCE_TTL_MS. onEach(n, sats|null) as they arrive.
// Lookups alternate between the explorers and run two at a time, so neither one rate-limits us.
export const loadBalances = async ({ storage, fetchFn, now = () => Date.now(), onEach = () => {}, concurrency = 2 } = {}) => {
  const cache = readJson(storage, BAL_KEY) || {};
  const out = new Map();
  const todo = [];
  for (const [n, { address: a }] of PUZZLES) {
    const c = cache[n];
    if (c && c.address === a && now() - c.at < BALANCE_TTL_MS && /^\d+$/.test(c.sats)) { out.set(n, BigInt(c.sats)); onEach(n, BigInt(c.sats)); }
    else todo.push([n, a]);
  }
  const worker = async () => {
    for (let job; (job = todo.shift());) {
      const [n, a] = job;
      try {
        const sats = await fetchBalance(a, { fetchFn, first: n % EXPLORERS.length, now });
        out.set(n, sats); cache[n] = { address: a, sats: sats.toString(), at: now() };
        writeJson(storage, BAL_KEY, cache);   // as each arrives: a reload mid-way (a puzzle switch) keeps what was fetched
        onEach(n, sats);
      } catch { onEach(n, null); }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  writeJson(storage, BAL_KEY, cache);
  return out;
};

// The cached, verified UTXO set of a puzzle address ([] if none).
export const cachedUtxos = (address, storage) => {
  const c = readJson(storage, UTXO_KEY(address));
  return c && c.address === address && Array.isArray(c.utxos) ? c.utxos : [];
};

// Fetch and verify the live UTXO set and keep it. Returns { ok, utxos, note }. Never throws.
// The healthy explorer first, at most ~8 s each (4 s per request), then the other: a stalled one costs seconds, not a
// minute. onTry(explorer name) says which one is being asked, for the page.
export const captureUtxos = async (address, { storage, fetchFn, now = () => Date.now(), onTry = () => {}, deadlineMs = 4000 } = {}) => {
  let r;
  for (const base of explorerOrder(0, now())) {
    onTry(explorerName(base));
    r = await refreshUtxos(address, [], { ...(fetchFn ? { fetchFn } : {}), base, deadlineMs });
    if (r.source === "live" && r.utxos.length) { markExplorer(base, true); break; }
    if (/refresh failed/.test(r.note || "")) markExplorer(base, false, now());   // did not answer; an empty address is not its fault
  }
  if (r.source !== "live" || !r.utxos.length) return { ok: false, utxos: [], note: r.note || "no spendable UTXOs found" };
  const utxos = r.utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, prevTxHex: u.prevTxHex }));
  const saved = writeJson(storage, UTXO_KEY(address), { address, at: now(), utxos });
  return { ok: saved, utxos, note: saved ? `${utxos.length} UTXO(s) verified and saved` : "verified, but this browser's storage refused to keep them" };
};

// Switch the target. Refuses a puzzle that is not listed or has nothing to claim, and one whose UTXOs cannot be fetched
// and verified now (otherwise a hit could not be claimed). #71 needs no fetch: its UTXOs ship with the app.
export const choosePuzzle = async (n, { storage, fetchFn, bundled = () => [], onTry } = {}) => {
  const address = PUZZLES.has(n) ? PUZZLES.get(n).address : undefined;
  if (!address) return { ok: false, why: `Puzzle #${n} is not in the list.` };
  if (!PUZZLES.get(n).practice && !bundled(address).length) {   // a practice puzzle is never claimed: no outputs needed
    const cap = await captureUtxos(address, { storage, fetchFn, onTry });
    if (!cap.ok) return { ok: false, why: `Could not fetch and verify the prize outputs of puzzle #${n} (${cap.note}). It needs a connection to switch; nothing was changed.` };
  }
  try { storage.setItem(SELECTED_PUZZLE_KEY, String(n)); } catch { return { ok: false, why: "This browser's storage is not available, so the choice cannot be kept." }; }
  return { ok: true, address };
};
