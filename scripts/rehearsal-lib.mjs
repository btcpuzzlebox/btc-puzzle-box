// Helpers for claim-rehearsal.mjs (no network, no third-party libraries, so they are testable on their own).
import { randomBytes } from "node:crypto";
import { N, scalarMul } from "../app/src/reference/secp.js";
import { sha256d, hash160 } from "./tx-verify.mjs";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const varint = (n) => (n < 0xfd ? Buffer.from([n]) : Buffer.concat([Buffer.from([0xfd]), Buffer.from([n & 0xff, n >> 8])]));

export const randomScalar = () => (BigInt("0x" + randomBytes(32).toString("hex")) % (N - 1n)) + 1n;

export const compressedPubkey = (priv) => {
  const [x, y] = scalarMul(priv);
  return Buffer.concat([Buffer.from([2 + Number(y & 1n)]), Buffer.from(x.toString(16).padStart(64, "0"), "hex")]);
};
export const p2pkhScriptFor = (priv) => Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), hash160(compressedPubkey(priv)), Buffer.from([0x88, 0xac])]);

// A synthetic previous transaction paying `script` `value` sats: one dummy input, one output. Legacy serialization.
export function makePrevTx(script, value) {
  const raw = Buffer.concat([
    u32le(1), varint(1), randomBytes(32), u32le(0), varint(0), u32le(0xffffffff),
    varint(1), u64le(value), varint(script.length), script, u32le(0),
  ]);
  return { hex: raw.toString("hex"), txid: Buffer.from(sha256d(raw)).reverse().toString("hex") };
}

// Real-size UTXOs: the snapshot's exact values, but paying the throwaway key, so the production code runs at full size.
export const syntheticUtxos = (values, priv) => {
  const script = p2pkhScriptFor(priv);
  return values.map((v) => { const p = makePrevTx(script, v); return { txid: p.txid, vout: 0, value: Number(v), prevTxHex: p.hex }; });
};

export function toWif(priv) {
  const body = Buffer.concat([Buffer.from([0x80]), Buffer.from(priv.toString(16).padStart(64, "0"), "hex"), Buffer.from([0x01])]);
  const d = Buffer.concat([body, sha256d(body).subarray(0, 4)]);
  let n = BigInt("0x" + d.toString("hex")), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  return s;
}

// Does `text` contain the private key in any form it could plausibly leak in? (hex of any width, 0x prefix, decimal, WIF)
export function containsKey(text, priv) {
  const t = String(text).toLowerCase();
  const full = priv.toString(16).padStart(64, "0");
  const forms = [full, full.replace(/^0+/, ""), priv.toString(10), toWif(priv).toLowerCase()];
  // also the 32-byte big-endian bytes written as separated numbers is not a plausible leak form in JSON text; skip
  return forms.some((f) => f.length >= 12 && t.includes(f.toLowerCase()));
}

export const hexOf = (b) => Buffer.from(b).toString("hex");
