// Hit-time refresh of the prize UTXO set.
//
// WHY: puzzle-utxos.js is a snapshot (captured 2026-07-05). If the owner spends or
// consolidates any snapshot UTXO before a hit, every claim built from the snapshot is
// an invalid double-spend and none of the pools can mine it. Deposits made after the
// snapshot are simply left behind. This asks a public explorer for the CURRENT set.
//
// PRIVACY: address-only lookups (GET /address/<addr>/utxo, GET /tx/<txid>/hex). Nothing
// secret is sent: no key, no pubkey, no signed transaction. The same requests are made by
// every puzzle watcher on the internet, so they say nothing about a claim in progress.
//
// SAFETY: this must never make a claim worse than the snapshot path. So:
//   * every candidate prev tx must hash to its txid, and its vout must pay the target
//     P2PKH script with exactly the reported value, otherwise that UTXO is dropped;
//   * unconfirmed and sub-dust UTXOs are ignored (same rule as capture-utxos.mjs);
//   * if the verified live total is below a small minimum, or anything throws or times
//     out, the snapshot is returned unchanged. This function never throws.

const API_BASE = "https://mempool.space/api";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const hexToBytes = (h) => {
  if (typeof h !== "string" || h.length % 2 || !/^[0-9a-f]*$/i.test(h)) throw new Error("bad hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const sha256 = async (b) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", b));
const sha256d = async (b) => sha256(await sha256(b));

export const p2pkhScriptHex = (addr) => {
  let n = 0n;
  for (const ch of addr) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error("bad base58");
    n = n * 58n + BigInt(i);
  }
  const raw = hexToBytes(n.toString(16).padStart(50, "0"));
  if (raw.length !== 25 || raw[0] !== 0x00) throw new Error("not a P2PKH address");
  return `76a914${bytesToHex(raw.subarray(1, 21))}88ac`;
};

const readVarint = (b, o) => {
  const f = b[o];
  if (f < 0xfd) return [f, o + 1];
  if (f === 0xfd) return [b[o + 1] | (b[o + 2] << 8), o + 3];
  if (f === 0xfe) return [(b[o + 1] | (b[o + 2] << 8) | (b[o + 3] << 16) | (b[o + 4] << 24)) >>> 0, o + 5];
  throw new Error("varint too large");
};
const readU64 = (b, o) => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
  return v;
};

// Parse a serialized tx (legacy or segwit). Returns its txid and outputs.
export const parseTx = async (hex) => {
  const b = hexToBytes(hex);
  const segwit = b[4] === 0x00 && b[5] === 0x01;
  let o = segwit ? 6 : 4;
  const bodyStart = o;
  let n;
  [n, o] = readVarint(b, o);
  for (let i = 0; i < n; i++) { o += 36; let sl; [sl, o] = readVarint(b, o); o += sl + 4; }
  let m;
  [m, o] = readVarint(b, o);
  const outs = [];
  for (let i = 0; i < m; i++) {
    const value = readU64(b, o); o += 8;
    let sl; [sl, o] = readVarint(b, o);
    outs.push({ value, script: bytesToHex(b.subarray(o, o + sl)) });
    o += sl;
  }
  const bodyEnd = o;
  if (bodyEnd > b.length) throw new Error("truncated tx");
  const stripped = segwit
    ? new Uint8Array([...b.subarray(0, 4), ...b.subarray(bodyStart, bodyEnd), ...b.subarray(b.length - 4)])
    : b;
  const txid = bytesToHex((await sha256d(stripped)).reverse());
  return { txid, outs };
};

export const refreshUtxos = async (addr, snapshot, opts = {}) => {
  const {
    fetchFn = (...a) => fetch(...a),
    base = API_BASE,
    deadlineMs = 8000,
    dustSats = 10212,          // 148 vB * 69 sat/vB: a UTXO below this costs more to spend than it holds
    minTotalSats = 1_000_000n,   // 0.01 BTC: enough to pay the fee and still pay out; the claim sends whatever there is
  } = opts;

  const fallback = (note, seen = {}) => ({ utxos: snapshot, source: "snapshot", added: [], removed: [], note, ...seen });

  const run = async () => {
    const script = p2pkhScriptHex(addr);
    const get = async (path, text) => {
      const res = await fetchFn(`${base}${path}`, { signal: AbortSignal.timeout(deadlineMs) });
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
      return text ? res.text() : res.json();
    };

    const list = await get(`/address/${addr}/utxo`, false);
    if (!Array.isArray(list)) throw new Error("unexpected UTXO list shape");
    const candidates = list.filter((u) =>
      u && u.status && u.status.confirmed === true && /^[0-9a-f]{64}$/i.test(u.txid)
      && Number.isInteger(u.vout) && Number.isInteger(u.value) && u.value > dustSats);

    const known = new Map(snapshot.map((u) => [`${u.txid}:${u.vout}`, u]));
    const prevCache = new Map(snapshot.map((u) => [u.txid, u.prevTxHex]));

    const verified = [];
    const dropped = [];
    for (const u of candidates) {
      try {
        let prevHex = prevCache.get(u.txid);
        if (!prevHex) { prevHex = (await get(`/tx/${u.txid}/hex`, true)).trim(); prevCache.set(u.txid, prevHex); }
        const tx = await parseTx(prevHex);
        const out = tx.outs[u.vout];
        if (tx.txid !== u.txid.toLowerCase()) throw new Error("prev tx does not hash to txid");
        if (!out || out.script !== script || out.value !== BigInt(u.value)) throw new Error("output does not match target/value");
        verified.push({ txid: u.txid.toLowerCase(), vout: u.vout, value: u.value, prevTxHex: prevHex });
      } catch (e) { dropped.push(`${u.txid}:${u.vout} (${e.message})`); }
    }

    const total = verified.reduce((a, u) => a + BigInt(u.value), 0n);
    if (verified.length === 0 || total < minTotalSats) {
      // answered / liveCount / dropped: the explorer did answer, with this much (the Ready check tells spent from unreachable)
      return fallback(`live set unusable (${verified.length} verified, ${total} sats); using snapshot`, { answered: true, liveCount: verified.length, dropped });
    }
    const liveKeys = new Set(verified.map((u) => `${u.txid}:${u.vout}`));
    const added = verified.filter((u) => !known.has(`${u.txid}:${u.vout}`)).map((u) => `${u.txid}:${u.vout}`);
    const removed = [...known.keys()].filter((k) => !liveKeys.has(k));
    return { utxos: verified, source: "live", added, removed, dropped, totalSats: total.toString(), note: "refreshed from explorer" };
  };

  let timer;
  try {
    return await Promise.race([
      run(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer after ${deadlineMs / 1000}s`)), deadlineMs * 2); }),
    ]);
  } catch (e) {
    return fallback(`refresh failed (${e && e.message ? e.message : e}); using snapshot`);
  } finally {
    clearTimeout(timer);
  }
};
