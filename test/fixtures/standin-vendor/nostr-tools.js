// TEST STAND-IN for nostr-tools: the calls the claim makes, with a fake but round-trippable "encryption".
import { createHash, randomBytes } from "node:crypto";
export const generateSecretKey = () => new Uint8Array(randomBytes(32));
export const getPublicKey = (sk) => createHash("sha256").update(Buffer.from(sk)).digest("hex");

const CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const polymod = (v) => { const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1; for (const x of v) { const b = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >> i) & 1) c ^= G[i]; } return c >>> 0; };
export const nip19 = {
  decode(s) {
    const i = s.lastIndexOf("1"), hrp = s.slice(0, i), data = [...s.slice(i + 1)].map((c) => CS.indexOf(c));
    if (data.some((x) => x < 0)) throw new Error("bad bech32");
    const exp = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
    if (polymod([...exp, ...data]) !== 1) throw new Error("bad checksum");
    let acc = 0, bits = 0; const out = [];
    for (const w of data.slice(0, -6)) { acc = (acc << 5) | w; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); } acc &= (1 << bits) - 1; }
    return { type: hrp, data: Buffer.from(out).toString("hex") };
  },
};
export const nip59 = {
  wrapEvent(rumor, senderSK, recipientHex) {
    const content = Buffer.from(JSON.stringify({ rumor })).toString("base64");
    const created_at = rumor.created_at - Math.floor(Math.random() * 2 * 86400);
    const id = createHash("sha256").update(content + recipientHex + created_at).digest("hex");
    return { id, pubkey: randomBytes(32).toString("hex"), created_at, kind: 1059, tags: [["p", recipientHex]], content, sig: randomBytes(64).toString("hex") };
  },
  unwrapEvent(wrap, recipientSK) {
    if (wrap.tags[0][1] !== getPublicKey(recipientSK)) throw new Error("not addressed to this key");
    return JSON.parse(Buffer.from(wrap.content, "base64").toString()).rumor;
  },
};
