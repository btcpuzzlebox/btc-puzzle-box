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
export const BALANCE_TTL_MS = 10 * 60 * 1000;

const readJson = (storage, k) => { try { return JSON.parse((storage && storage.getItem(k)) || "null"); } catch { return null; } };
const writeJson = (storage, k, v) => { try { storage && storage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

// Confirmed balance of one address in sats (BigInt), from the first explorer that answers. Throws if none does.
export const fetchBalance = async (address, { fetchFn = (...a) => fetch(...a), timeoutMs = 10000, first = 0 } = {}) => {
  let last;
  for (const base of [...EXPLORERS.slice(first), ...EXPLORERS.slice(0, first)]) {
    try {
      const r = await fetchFn(`${base}/address/${address}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) { last = new Error(`HTTP ${r.status}`); continue; }
      const j = await r.json(), c = j && j.chain_stats;
      if (!c || !Number.isFinite(c.funded_txo_sum) || !Number.isFinite(c.spent_txo_sum)) { last = new Error("unexpected answer"); continue; }
      return BigInt(c.funded_txo_sum) - BigInt(c.spent_txo_sum);
    } catch (e) { last = e; }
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
        const sats = await fetchBalance(a, { fetchFn, first: n % EXPLORERS.length });
        out.set(n, sats); cache[n] = { address: a, sats: sats.toString(), at: now() }; onEach(n, sats);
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
export const captureUtxos = async (address, { storage, fetchFn, now = () => Date.now() } = {}) => {
  let r;
  for (const base of EXPLORERS) {   // the second explorer if the first is down or rate-limiting
    r = await refreshUtxos(address, [], { ...(fetchFn ? { fetchFn } : {}), base, deadlineMs: 20000 });
    if (r.source === "live" && r.utxos.length) break;
  }
  if (r.source !== "live" || !r.utxos.length) return { ok: false, utxos: [], note: r.note || "no spendable UTXOs found" };
  const utxos = r.utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, prevTxHex: u.prevTxHex }));
  const saved = writeJson(storage, UTXO_KEY(address), { address, at: now(), utxos });
  return { ok: saved, utxos, note: saved ? `${utxos.length} UTXO(s) verified and saved` : "verified, but this browser's storage refused to keep them" };
};

// Switch the target. Refuses a puzzle that is not listed or has nothing to claim, and one whose UTXOs cannot be fetched
// and verified now (otherwise a hit could not be claimed). #71 needs no fetch: its UTXOs ship with the app.
export const choosePuzzle = async (n, { storage, fetchFn, bundled = () => [] } = {}) => {
  const address = PUZZLES.has(n) ? PUZZLES.get(n).address : undefined;
  if (!address) return { ok: false, why: `Puzzle #${n} is not in the list.` };
  if (!bundled(address).length) {
    const cap = await captureUtxos(address, { storage, fetchFn });
    if (!cap.ok) return { ok: false, why: `Could not fetch and verify the prize outputs of puzzle #${n} (${cap.note}). It needs a connection to switch; nothing was changed.` };
  }
  try { storage.setItem(SELECTED_PUZZLE_KEY, String(n)); } catch { return { ok: false, why: "This browser's storage is not available, so the choice cannot be kept." }; }
  return { ok: true, address };
};
