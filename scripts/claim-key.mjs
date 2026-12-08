#!/usr/bin/env node
// This install's claim key: the Nostr key the app encrypts its backup copy of a claim to. Every install has its own,
// made on first start (electron/main.js calls ensureKey) or with `new` below; the app only ever reads its public part.
// A copy never contains the private key of the puzzle; it holds the signed claim transactions, so that if this computer
// dies right after a hit, the claim can still be submitted. Only the holder of the claim key's PRIVATE part (nsec) can
// read it. Keep that part offline; the app only ever needs the public part (npub).
//
//   node scripts/claim-key.mjs new      make a dedicated key pair (once), stored 0600 in ~/.config/BTC Puzzle Box/claim-key/;
//                                       proves it works (encrypts a test copy to the npub, decrypts it with the nsec),
//                                       prints the npub only
//   node scripts/claim-key.mjs check [key file]   does the stored key pair work (and print its npub)?
//   node scripts/claim-key.mjs read [key file]    fetch the copies sent to your key from the claim relays and decrypt them
//                                       (network: connects to CLAIM_RELAYS)
//   A key the app sealed (Windows, Linux with a login keyring) does not open here: give the path of your saved copy.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadNostrTools } from "../app/src/claim-libs.js";
import { giftWrapClaim, buildClaimPayload } from "../app/src/claim-relay.js";
import { CLAIM_RELAYS } from "../app/src/config.js";

// the app's data folder; before its first start after the rename the key is still in the old one (~/.config/Krackpot)
const NEW_DIR = path.join(os.homedir(), ".config", "BTC Puzzle Box", "claim-key");
const OLD_DIR = path.join(os.homedir(), ".config", "Krackpot", "claim-key");
const DIR = process.env.CLAIM_KEY_DIR || (!fs.existsSync(NEW_DIR) && fs.existsSync(OLD_DIR) ? OLD_DIR : NEW_DIR);
const FILE = path.join(DIR, "claim-key.json");
export const DEFAULT_KEY_FILE = path.join(DIR, "claim-key.json");
export const keyFile = (dir = DIR) => path.join(dir, "claim-key.json");


// Sealing the private part at rest. On Windows, and on Linux with a login keyring (libsecret or KWallet), the app sets a
// sealer (electron/main.js: Electron's safeStorage), so the file holds nsecSealed, which only this user on this computer
// can open, instead of nsec. Without a keyring (Linux: the 0600 file), and in this script run from a terminal, there is
// none and the file holds nsec. A sealed value is opened again and compared before it replaces the plain one; if that
// fails the key stays plain. A copy the user saves is always written unsealed (keyText(k, { seal: false })): it must
// open on another computer.
let sealer = null;
export const setKeySealer = (s) => { sealer = s && typeof s.seal === "function" && typeof s.open === "function" ? s : null; };
export const isSealed = (text) => { try { return typeof JSON.parse(text).nsecSealed === "string"; } catch { return false; } };
export const parseKey = (text) => {
  const k = JSON.parse(text);
  if (typeof k.nsecSealed === "string") {
    if (!sealer) throw new Error("the claim key is sealed to a Windows account or a Linux login keyring; it opens only in the app, for the user who made it. " +
      "From a terminal, give the path of your saved copy (Save a copy…): claim-key.mjs check <copy> or claim-key.mjs read <copy>");
    k.nsec = sealer.open(k.nsecSealed); delete k.nsecSealed;
  }
  if (!/^npub1/.test(k.npub) || !/^nsec1/.test(k.nsec)) throw new Error("not a claim key file");
  return k;
};
// the sealed form of text, only if it opens again to exactly text; otherwise null
const sealChecked = (text) => {
  try { const s = sealer.seal(text); return typeof s === "string" && s && sealer.open(s) === text ? s : null; } catch { return null; }
};
export const keyText = (k, { seal = true } = {}) => {
  const o = { ...k }; delete o.nsecSealed;
  if (seal && sealer) {
    const s = sealChecked(o.nsec);
    if (s) { o.nsecSealed = s; delete o.nsec; } else console.error("[claim key] the keyring seal did not check out; the key stays in its plain 0600 file");
  }
  return JSON.stringify(o, null, 1) + "\n";
};
const load = (file = FILE) => parseKey(fs.readFileSync(file, "utf8"));
// write a key file in one step (temp file, flushed, renamed): never a torn or half-sealed file
const writeAtomic = (file, text) => {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
};

// encrypt a test copy to the public key and open it with the private key: the pair works end to end
export const selfTest = async (npub, nsec) => {
  const { nip19, nip59 } = await loadNostrTools();
  const pub = nip19.decode(npub), sec = nip19.decode(nsec);
  if (pub.type !== "npub" || sec.type !== "nsec") throw new Error("not an npub / nsec");
  const wrap = await giftWrapClaim(buildClaimPayload({ context: { puzzle: 0, ts: 1 }, tier1: { attempted: false } }), { recipientHex: pub.data });
  const rumor = nip59.unwrapEvent(wrap, sec.data);
  return wrap.kind === 1059 && JSON.parse(rumor.content).puzzle === 0;
};

// The install's claim key: the existing one, or a new one (tested end to end before it is kept). Never overwrites.
// Written to a temp file, flushed, then linked into place: a power cut can never leave a torn key file, and an existing
// key is never replaced (link fails if the name is taken). A key file that cannot be read (torn by an older version,
// damaged on disk) is set aside as claim-key.json.damaged-<time>, never deleted, and a new key is made.
// Returns { npub, file, created, damaged } (the private part stays in the file).
export async function ensureKey(dir = DIR) {
  const file = keyFile(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let damaged = null;
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, "utf8");
    try {
      const k = parseKey(text);
      if (sealer && !isSealed(text)) writeAtomic(file, keyText(k));   // a key from before sealing: sealed now, in place
      return { npub: k.npub, file, created: false, damaged: null };
    } catch (e) {
      // a sealed key that does not open here (another Windows user or computer, a locked or reset keyring) is not damaged: never set it aside
      if (isSealed(text)) throw new Error(`the claim key could not be opened (${e.message}); it was left as it is`);
      damaged = `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      fs.renameSync(file, damaged);
    }
  }
  const { generateSecretKey, getPublicKey, nip19 } = await loadNostrTools();
  const sk = generateSecretKey();
  const k = { npub: nip19.npubEncode(getPublicKey(sk)), nsec: nip19.nsecEncode(sk), pubkeyHex: getPublicKey(sk), created: new Date().toISOString(),
              note: "BTC Puzzle Box claim key. The nsec decrypts the backup copy of a claim. Keep a copy offline; never paste it anywhere." };
  if (!(await selfTest(k.npub, k.nsec))) throw new Error("a new claim key failed its own test; it was not kept");
  // plain first, so the key is on disk before anything else can fail; then sealed in place (checked) where there is a sealer
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeSync(fd, keyText(k, { seal: false })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.linkSync(tmp, file); } finally { fs.unlinkSync(tmp); }   // EEXIST if another start made one meanwhile: kept
  if (sealer) writeAtomic(file, keyText(k));
  return { npub: k.npub, file, created: true, damaged };
}

export async function cmdNew(out = console.log) {
  const r = await ensureKey();
  if (!r.created) { out(`A claim key already exists (${r.file}). Its public key:\n\n    ${r.npub}\n`); return r; }
  const k = load(r.file);
  out(`New claim key written to ${FILE} (0600). Test copy encrypted to it and decrypted: OK.\n\nIts PUBLIC key (this goes into the app):\n\n    ${k.npub}\n`);
  out(`The private key (nsec) is in that file only. Copy the file to an offline place (a USB stick, a password manager);`);
  out(`anyone with the nsec can read your claim copies, and without it nobody can, including you.`);
  return k;
}

export async function cmdCheck(out = console.log, { file = FILE } = {}) {
  const k = load(file);
  const ok = await selfTest(k.npub, k.nsec);
  out(`This install's claim key: ${k.npub} (${file})`);
  out(ok ? "The key pair works (test copy encrypted and decrypted)." : "The key pair FAILED its test.");
  return ok;
}

// The backup copies of claims sent to a claim key: fetched from the claim relays (network: CLAIM_RELAYS only, asking
// for gift wraps addressed to the key) and opened with its private part, here. Used by `read` below and by the app.
// -> [{ id, relay, readable, rehearsal, puzzle, target, userAddress, ts, note, variants: { name: { txid, hex } } }]
export async function readCopies({ file = FILE, relays = CLAIM_RELAYS, timeoutMs = 10000, WebSocketImpl = globalThis.WebSocket, onRelay = () => {} } = {}) {
  if (typeof WebSocketImpl !== "function") throw new Error("no WebSocket in this runtime");
  const k = load(file);
  const { nip19, nip59 } = await loadNostrTools();
  const sk = nip19.decode(k.nsec).data, seen = new Map();
  for (const url of relays) {
    await new Promise((resolve) => {
      let ws; const t = setTimeout(() => { try { ws.close(); } catch {} onRelay(url, "timeout"); resolve(); }, timeoutMs);
      try { ws = new WebSocketImpl(url); } catch (e) { onRelay(url, e.message); clearTimeout(t); return resolve(); }
      ws.onopen = () => ws.send(JSON.stringify(["REQ", "claims", { kinds: [1059], "#p": [k.pubkeyHex], limit: 100 }]));
      ws.onerror = () => { onRelay(url, "connection failed"); clearTimeout(t); resolve(); };
      ws.onmessage = (m) => {
        let msg; try { msg = JSON.parse(String(m.data)); } catch { return; }
        if (msg[0] === "EOSE") { clearTimeout(t); try { ws.close(); } catch {} onRelay(url, "ok"); return resolve(); }
        if (msg[0] !== "EVENT" || !msg[2] || typeof msg[2].id !== "string" || seen.has(msg[2].id)) return;
        let c;
        try {
          const p = JSON.parse(nip59.unwrapEvent(msg[2], sk).content);
          const variants = {};
          for (const [name, v] of Object.entries(p.variants || {})) if (v && typeof v.txid === "string" && typeof v.hex === "string") variants[name] = { txid: v.txid, hex: v.hex };
          c = { id: msg[2].id, relay: url, readable: true, rehearsal: !!p.rehearsal, puzzle: p.puzzle, target: p.target, userAddress: p.userAddress, ts: p.ts || null, note: p.note || "", variants };
        } catch { c = { id: msg[2].id, relay: url, readable: false }; }
        seen.set(c.id, c);
      };
    });
  }
  return [...seen.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

// plain text of what readCopies found (the CLI prints it; the app saves it as a private report)
export const copiesReport = (copies, { npub = "", relays = [] } = {}) => {
  const L = [`Claim copies for ${npub}`, `Relays asked: ${relays.join(", ")}`, ""];
  for (const c of copies) {
    if (!c.readable) { L.push(`== ${c.id.slice(0, 12)}... from ${c.relay}: not readable with this key`, ""); continue; }
    L.push(`== copy ${c.id.slice(0, 12)}... from ${c.relay}${c.rehearsal ? "  (REHEARSAL, not a prize claim)" : ""}`);
    L.push(`   puzzle ${c.puzzle}, target ${c.target}, pays ${c.userAddress}, sent ${c.ts ? new Date(c.ts * 1000).toISOString() : "?"}`);
    if (c.note) L.push(`   ${c.note}`);
    for (const [name, v] of Object.entries(c.variants)) L.push(`   ${name}: txid ${v.txid}`, `     ${v.hex}`);
    L.push("");
  }
  L.push(copies.length ? `${copies.length} copy/copies found.` : "No copies found on the claim relays.");
  L.push("Submit a claim transaction only PRIVATELY (Slipstream, Shield, a miner): never to a public explorer or node.");
  return L.join("\n");
};

export async function cmdRead(out = console.log, { file = FILE, relays = CLAIM_RELAYS, timeoutMs = 10000 } = {}) {
  const copies = await readCopies({ file, relays, timeoutMs, onRelay: (url, r) => { if (r !== "ok") out(`${url}: ${r}`); } });
  out(copiesReport(copies, { npub: load(file).npub, relays }));
  return copies.length;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const run = cmd === "new" ? cmdNew : cmd === "check" ? cmdCheck : cmd === "read" ? cmdRead : null;
  if (!run) { console.error("usage: claim-key.mjs new | check [key file] | read [key file]"); process.exit(2); }
  // check and read take an optional key file: a saved copy, when the app sealed this install's key (Windows, Linux keyring)
  const file = process.argv[3] ? path.resolve(process.argv[3]) : FILE;
  (cmd === "new" ? run() : run(console.log, { file })).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
}

