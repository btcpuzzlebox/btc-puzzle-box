#!/usr/bin/env node
// Your own claim key: the Nostr key the app encrypts its backup copy of a claim to (CLAIM_NPUB in app/src/config.js).
// A copy never contains the private key of the puzzle; it holds the signed claim transactions, so that if this computer
// dies right after a hit, the claim can still be submitted. Only the holder of the claim key's PRIVATE part (nsec) can
// read it. Keep that part offline; the app only ever needs the public part (npub).
//
//   node scripts/claim-key.mjs new      make a dedicated key pair (once), stored 0600 in ~/.config/Krackpot/claim-key/;
//                                       proves it works (encrypts a test copy to the npub, decrypts it with the nsec),
//                                       prints the npub only
//   node scripts/claim-key.mjs check    is CLAIM_NPUB in app/src/config.js the stored key?
//   node scripts/claim-key.mjs read     fetch the copies sent to your key from the claim relays and decrypt them
//                                       (network: connects to CLAIM_RELAYS)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadNostrTools } from "../app/src/claim-libs.js";
import { giftWrapClaim, buildClaimPayload } from "../app/src/claim-relay.js";
import { CLAIM_NPUB, CLAIM_RELAYS } from "../app/src/config.js";

const DIR = process.env.CLAIM_KEY_DIR || path.join(os.homedir(), ".config", "Krackpot", "claim-key");
const FILE = path.join(DIR, "claim-key.json");


const load = () => {
  const k = JSON.parse(fs.readFileSync(FILE, "utf8"));
  if (!/^npub1/.test(k.npub) || !/^nsec1/.test(k.nsec)) throw new Error(`${FILE} is damaged`);
  return k;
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

export async function cmdNew(out = console.log) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(FILE)) { const k = load(); out(`A claim key already exists (${FILE}). Its public key:\n\n    ${k.npub}\n`); return k; }
  const { generateSecretKey, getPublicKey, nip19 } = await loadNostrTools();
  const sk = generateSecretKey();
  const k = { npub: nip19.npubEncode(getPublicKey(sk)), nsec: nip19.nsecEncode(sk), pubkeyHex: getPublicKey(sk), created: new Date().toISOString(),
              note: "BTC Puzzle Box claim key. The nsec decrypts the backup copy of a claim. Keep a copy offline; never paste it anywhere." };
  fs.writeFileSync(FILE, JSON.stringify(k, null, 1) + "\n", { mode: 0o600, flag: "wx" });
  if (!(await selfTest(k.npub, k.nsec))) throw new Error("the new key failed its own test; nothing should use it");
  out(`New claim key written to ${FILE} (0600). Test copy encrypted to it and decrypted: OK.\n\nIts PUBLIC key (this goes into the app):\n\n    ${k.npub}\n`);
  out(`The private key (nsec) is in that file only. Copy the file to an offline place (a USB stick, a password manager);`);
  out(`anyone with the nsec can read your claim copies, and without it nobody can, including you.`);
  return k;
}

export async function cmdCheck(out = console.log) {
  const k = load();
  const same = CLAIM_NPUB === k.npub;
  out(same ? `CLAIM_NPUB is your claim key (${k.npub}).` : `CLAIM_NPUB is NOT your stored key.\n  config: ${CLAIM_NPUB}\n  yours:  ${k.npub}`);
  out((await selfTest(k.npub, k.nsec)) ? "Your key pair works (test copy encrypted and decrypted)." : "Your key pair FAILED its test.");
  return same;
}

export async function cmdRead(out = console.log, { relays = CLAIM_RELAYS, timeoutMs = 10000 } = {}) {
  const k = load();
  const { nip19, nip59 } = await loadNostrTools();
  const sk = nip19.decode(k.nsec).data, seen = new Set();
  for (const url of relays) {
    await new Promise((resolve) => {
      let ws; const t = setTimeout(() => { try { ws.close(); } catch {} resolve(); }, timeoutMs);
      try { ws = new WebSocket(url); } catch (e) { out(`${url}: ${e.message}`); clearTimeout(t); return resolve(); }
      ws.onopen = () => ws.send(JSON.stringify(["REQ", "claims", { kinds: [1059], "#p": [k.pubkeyHex], limit: 100 }]));
      ws.onerror = () => { out(`${url}: connection failed`); clearTimeout(t); resolve(); };
      ws.onmessage = (m) => {
        let msg; try { msg = JSON.parse(String(m.data)); } catch { return; }
        if (msg[0] === "EOSE") { clearTimeout(t); try { ws.close(); } catch {} return resolve(); }
        if (msg[0] !== "EVENT" || seen.has(msg[2].id)) return;
        seen.add(msg[2].id);
        try {
          const p = JSON.parse(nip59.unwrapEvent(msg[2], sk).content);
          out(`\n== copy ${msg[2].id.slice(0, 12)}... from ${url}${p.rehearsal ? "  (REHEARSAL, not a prize claim)" : ""}`);
          out(`   puzzle ${p.puzzle}, target ${p.target}, pays ${p.userAddress}, sent ${p.ts ? new Date(p.ts).toISOString() : "?"}`);
          out(`   ${p.note || ""}`);
          for (const [name, v] of Object.entries(p.variants || {})) if (v) out(`   ${name}: txid ${v.txid}\n     ${v.hex}`);
        } catch { out(`\n== ${msg[2].id.slice(0, 12)}... from ${url}: not readable with this key`); }
      };
    });
  }
  out(seen.size ? `\n${seen.size} copy/copies found.` : "No copies found on the claim relays.");
  out("Submit a claim transaction only PRIVATELY (Slipstream, Shield, a miner): never to a public explorer or node.");
  return seen.size;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const run = cmd === "new" ? cmdNew : cmd === "check" ? cmdCheck : cmd === "read" ? cmdRead : null;
  if (!run) { console.error("usage: claim-key.mjs new | check | read"); process.exit(2); }
  run().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
}

