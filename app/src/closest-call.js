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

const KEY = (puzzle) => `closestCall:v2:${puzzle}`;      // the best few, best first
const KEY_V1 = (puzzle) => `closestCall:v1:${puzzle}`;   // the single best kept before the list: read once, then superseded
export const KEEP = 5;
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
  let list = [];   // up to KEEP records, most matching bits first (ties: the older one stays ahead)
  const clean = (r) => ({ bits: r.bits, key: r.key, address: r.address, at: r.at });
  try {
    const raw = storage.getItem(KEY(puzzle));
    const v2 = raw ? JSON.parse(raw) : null;
    if (Array.isArray(v2)) list = v2.filter(shapeOk).map(clean);
    else {
      const r = JSON.parse(storage.getItem(KEY_V1(puzzle)) || "null");
      if (shapeOk(r)) list = [clean(r)];
    }
  } catch { /* storage off or corrupt: no closest call yet */ }
  list = list.filter((r, i, a) => a.findIndex((x) => x.key === r.key) === i).sort((a, b) => b.bits - a.bits || a.at - b.at).slice(0, KEEP);

  return {
    get: () => list[0] || null,   // the best
    list: () => list.slice(),
    expectedBits,
    // { priv: bigint, bits } from the worker: recompute the address and the bit count here; keep it only if both agree
    // with the claim and it makes the top KEEP. improved: a new best. kept: it entered the list. Never throws.
    async offer({ priv, bits, address } = {}) {
      const no = () => ({ improved: false, kept: false, record: list[0] || null, list: list.slice() });
      try {
        await ready;
        if (!target || typeof priv !== "bigint" || priv < 1n || priv >= N || !Number.isInteger(bits) || bits < 0 || bits > 160) return no();
        if (list.length >= KEEP && bits <= list[list.length - 1].bits) return no();   // the cheap test first: the worker restarts from 30 bits every session
        const key = priv.toString(16).padStart(64, "0");
        if (list.some((r) => r.key === key)) return no();
        const pkh = await privToPkh(priv);
        const addr = await encodeP2PKH(pkh);
        if (address !== undefined && address !== addr) return no();
        const n = leadingBits(await decodeP2PKH(addr), target);   // counted from the address, as anyone checking it would
        if (n !== bits || n !== leadingBits(pkh, target)) return no();
        if (list.length >= KEEP && n <= list[list.length - 1].bits) return no();
        const rec = { bits: n, key, address: addr, at: now() };
        const improved = !list.length || n > list[0].bits;
        const at = list.findIndex((r) => r.bits < n);
        list.splice(at < 0 ? list.length : at, 0, rec);
        list = list.slice(0, KEEP);
        try { storage.setItem(KEY(puzzle), JSON.stringify(list)); } catch { /* storage off or full: kept for this session */ }
        return { improved, kept: true, record: list[0], list: list.slice() };
      } catch { return no(); }
    },
    // Draw into `el` (textContent only: nothing here is ever parsed as HTML). state: "ok" | "webgpu" (no native engine) |
    // "off" (a build without it). keys: this puzzle's keys checked, for the honest note.
    render(el, { state = "ok", keys = 0n } = {}) { renderPanel(el, { list, state, keys, targetAddress }); },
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

export function renderPanel(el, { list = [], state, keys, targetAddress }) {
  const record = list[0];
  if (!el) return;
  const fmt = (n) => { try { return BigInt(n).toLocaleString(); } catch { return "0"; } };
  const note = (text) => el.replaceChildren(mk("p", "cc-note", text));
  if (state === "webgpu") return note("Closest call needs the native engine");
  if (state === "off") return note("Closest call is switched off in this build of the engine.");
  const eb = expectedBits(keys);
  const luck = mk("p", "cc-note", `After ${fmt(keys)} keys, about ${eb} bits is expected.`);
  if (!record) {
    const head = mk("p", "cc-head", "No closest call yet");
    const none = mk("p", "cc-note", "Keep searching. A key shows up here once its address matches the puzzle's in 30 leading bits or more.");
    el.replaceChildren(head, none, luck);
    return;
  }
  const head = mk("p", "cc-head", `${record.bits} of 160 bits`);
  const when = mk("span", "cc-when", `Found ${ago(record.at)}`); when.title = new Date(record.at).toLocaleString();
  const top = mk("div", "cc-top"); top.append(head, when);
  const pace = mk("p", "cc-pace", verdict(record.bits, eb));
  const rows = mk("div", "cc-rows");
  const line = (name, nodes, action) => {
    const r = mk("div", "cc-line"); const a = mk("span", "cc-addr"); a.append(...nodes);
    r.append(mk("span", "cc-name", name), a, action || mk("span")); rows.append(r);
  };
  line("Puzzle", addressNodes(targetAddress, record.address));
  list.forEach((rec, i) => {
    const copy = mk("button", "cc-copy", "Copy"); copy.type = "button";
    copy.title = "Copy the private key"; copy.setAttribute("aria-label", `Copy the private key of closest call ${i + 1}, ${rec.bits} bits`);
    copy.addEventListener("click", async () => {   // takes all 64 hex digits; the key itself is never drawn
      try { await navigator.clipboard.writeText(rec.key); copy.textContent = "Copied"; } catch { copy.textContent = "Failed"; }
      setTimeout(() => { copy.textContent = "Copy"; }, 2000);
    });
    const l = mk("div", "cc-line" + (i === 0 ? " cc-best" : ""));
    const when = ago(rec.at); const bits = mk("span", "cc-name", `${rec.bits} bits`); bits.title = `Found ${when}`;
    const a = mk("span", "cc-addr"); a.append(...addressNodes(rec.address, targetAddress)); a.title = rec.address;
    l.append(bits, a, copy); rows.append(l);
  });
  const empty = mk("p", "cc-note", "This key's address is empty: it proves the match, it is worth nothing.");
  for (const n of [empty, luck]) n.title = n.textContent;   // the full line on hover when a narrow panel cuts it
  el.replaceChildren(top, pace, rows, empty, luck);
}
