// Closest call: of every key the native engine checked, the one whose address came nearest the puzzle's, measured in
// matching leading bits of the 20-byte hash160 (0..160). Each puzzle keeps its own, in this browser's storage, across
// sessions and GPUs. The worker reports a key (native/src/worker.cu, after its own CPU check); this module checks it
// once more with the independent JS reference before keeping it, and anyone can: the key, its address and the bit count
// are all on show. A key that fails is dropped without a word: it is never a closest call and never a rejected hit.
// Nothing here touches the search.
import { privToPkh } from "./reference/address.js";
import { encodeP2PKH, decodeP2PKH } from "./reference/base58.js";
import { N } from "./reference/secp.js";
import { matchChars } from "./key-stream.js";

const KEY = (puzzle) => `closestCall:v1:${puzzle}`;
const HEX_KEY = /^[0-9a-f]{64}$/;

const toBytes = (h) => {
  if (h instanceof Uint8Array) return h;
  const s = String(h);
  if (!/^[0-9a-fA-F]{40}$/.test(s)) throw new Error("hash160 must be 20 bytes");
  return Uint8Array.from(s.match(/../g), (b) => parseInt(b, 16));
};

// how many leading bits of two 20-byte hashes agree, most significant bit of the first byte first
export const leadingBits = (a, b) => {
  let n = 0;
  for (let i = 0; i < 20; i++) {
    const d = a[i] ^ b[i];
    if (d === 0) { n += 8; continue; }
    return n + Math.clz32(d) - 24;
  }
  return n;
};

// floor(log2 keys): the bits a search of that many keys reaches by luck, give or take
export const expectedBits = (keys) => {
  let k; try { k = BigInt(keys); } catch { return 0; }
  return k < 1n ? 0 : k.toString(2).length - 1;
};

const shapeOk = (r) => r && typeof r === "object" && Number.isInteger(r.bits) && r.bits >= 0 && r.bits <= 160 &&
  typeof r.key === "string" && HEX_KEY.test(r.key) && typeof r.address === "string" && r.address.length >= 26 && r.address.length <= 35 &&
  typeof r.at === "number" && Number.isFinite(r.at);

export function createClosestCall({ storage = globalThis.localStorage, puzzle, targetAddress, targetHash160, now = () => Date.now() } = {}) {
  let target = null;           // the target's 20 bytes, from the hash160 given or decoded from the address
  const ready = (async () => {
    try { target = targetHash160 ? toBytes(targetHash160) : await decodeP2PKH(targetAddress); } catch { target = null; }
  })();
  let rec = null;
  try {
    const r = JSON.parse(storage.getItem(KEY(puzzle)) || "null");
    if (shapeOk(r)) rec = { bits: r.bits, key: r.key, address: r.address, at: r.at };
  } catch { /* storage off or corrupt: no closest call yet */ }

  return {
    get: () => rec,
    expectedBits,
    // { priv: bigint, bits } from the worker: recompute the address and the bit count here; keep it only if both agree
    // with the claim and the count is strictly larger than the stored one. Never throws.
    async offer({ priv, bits, address } = {}) {
      try {
        await ready;
        if (!target || typeof priv !== "bigint" || priv < 1n || priv >= N || !Number.isInteger(bits) || bits < 0 || bits > 160) return { improved: false, record: rec };
        if (rec && bits <= rec.bits) return { improved: false, record: rec };   // the cheap test first: the worker restarts from 24 bits every session
        const pkh = await privToPkh(priv);
        const addr = await encodeP2PKH(pkh);
        if (address !== undefined && address !== addr) return { improved: false, record: rec };
        const n = leadingBits(await decodeP2PKH(addr), target);   // counted from the address, as anyone checking it would
        if (n !== bits || n !== leadingBits(pkh, target)) return { improved: false, record: rec };
        if (rec && n <= rec.bits) return { improved: false, record: rec };
        const next = { bits: n, key: priv.toString(16).padStart(64, "0"), address: addr, at: now() };
        try { storage.setItem(KEY(puzzle), JSON.stringify(next)); } catch { /* storage off or full: kept for this session */ }
        rec = next;
        return { improved: true, record: rec };
      } catch { return { improved: false, record: rec }; }
    },
    // Draw into `el` (textContent only: nothing here is ever parsed as HTML). state: "ok" | "webgpu" (no native engine) |
    // "off" (a build without it). keys: this puzzle's keys checked, for the honest note.
    render(el, { state = "ok", keys = 0n } = {}) { renderPanel(el, { record: rec, state, keys, targetAddress }); },
  };
}

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// the address with the characters it shares with the target set apart, built as text nodes and one <mark>
export function addressNodes(address, target) {
  const n = matchChars(address, target);
  const out = [];
  if (n > 0) out.push(mk("mark", "cc-match", address.slice(0, n)));
  out.push(document.createTextNode(address.slice(n)));
  return out;
}

// plain words for how the closest call compares with luck
const verdict = (bits, expected) => {
  const d = bits - expected;
  if (d >= 6) return "Well ahead of luck.";
  if (d >= 2) return "A little ahead of luck.";
  if (d >= -1) return "About what luck gives.";
  return "Luck has done better so far.";
};

const ago = (at, nowMs = Date.now()) => {
  const s = Math.max(0, Math.round((nowMs - at) / 1000));
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
};

export function renderPanel(el, { record, state, keys, targetAddress }) {
  if (!el) return;
  const fmt = (n) => { try { return BigInt(n).toLocaleString(); } catch { return "0"; } };
  const note = (text) => el.replaceChildren(mk("p", "cc-note", text));
  if (state === "webgpu") return note("Closest call needs the native engine");
  if (state === "off") return note("Closest call is switched off in this build of the engine.");
  const eb = expectedBits(keys);
  const luck = mk("p", "cc-note", `After ${fmt(keys)} keys, about ${eb} bits is expected.`);
  if (!record) {
    const head = mk("p", "cc-head", "No closest call yet");
    const none = mk("p", "cc-note", "Keep searching. A key shows up here once its address matches the puzzle's in 24 leading bits or more.");
    el.replaceChildren(head, none, luck);
    return;
  }
  const head = mk("p", "cc-head", `${record.bits} of 160 bits`);
  const when = mk("span", "cc-when", `Found ${ago(record.at)}`); when.title = new Date(record.at).toLocaleString();
  const top = mk("div", "cc-top"); top.append(head, when);
  const pace = mk("p", "cc-pace", verdict(record.bits, eb));
  const rows = mk("dl", "cc-rows");
  const row = (name, ...nodes) => { const d = mk("dd", "cc-addr"); d.append(...nodes); rows.append(mk("dt", "cc-name", name), d); };
  row("Puzzle", ...addressNodes(targetAddress, record.address));
  row("Yours", ...addressNodes(record.address, targetAddress));
  const keyRow = mk("div", "cc-keyrow");
  const key = mk("code", "cc-key");   // the leading zeros dimmed: the 64 digits are mostly zeros on a small range
  const lead = record.key.match(/^0*/)[0].length;
  // the leading zeros are folded to a dim "0…" (the title says how many), so the key fits on one line; Copy takes all 64 digits
  if (lead > 2) { const z = mk("span", "cc-zeros", "0…"); z.title = `${lead} leading zeros`; key.append(z, document.createTextNode(record.key.slice(lead))); }
  else key.append(document.createTextNode(record.key));
  const copy = mk("button", "cc-copy", "Copy key"); copy.type = "button";
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(record.key); copy.textContent = "Copied"; } catch { copy.textContent = "Copy failed"; }
    setTimeout(() => { copy.textContent = "Copy key"; }, 2000);
  });
  keyRow.append(key, copy);
  const empty = mk("p", "cc-note", "This key's address is empty: it proves the match, it is worth nothing.");
  for (const n of [empty, luck]) n.title = n.textContent;   // the full line on hover when a narrow panel cuts it
  el.replaceChildren(top, pace, rows, keyRow, empty, luck);
}
