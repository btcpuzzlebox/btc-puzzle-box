// Independent verification of the claim transaction. It does NOT trust the signing library that produced the bytes: it
// parses the raw transaction itself, recomputes every input's legacy sighash from the Bitcoin rules, validates the DER
// signature strictly, and checks the ECDSA signature with the repo's own reference curve code (app/src/reference).
// Scope: transactions that spend legacy P2PKH inputs (like the puzzle's) into any standard output type.
import { createHash } from "node:crypto";
import { N, P, Gx, Gy, mod, modInv, pointAdd, scalarMul } from "../app/src/reference/secp.js";
import { ripemd160 } from "../app/src/reference/ripemd160.js";

export const sha256 = (b) => createHash("sha256").update(b).digest();
export const sha256d = (b) => sha256(sha256(b));
export const hash160 = (b) => Buffer.from(ripemd160(sha256(b)));
const toHex = (b) => Buffer.from(b).toString("hex");

// ---------------------------------------------------------------- serialization helpers
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const varint = (n) => {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
};

class Reader {
  constructor(buf) { this.b = buf; this.o = 0; }
  need(n) { if (this.o + n > this.b.length) throw new Error("transaction is truncated"); }
  u8() { this.need(1); return this.b[this.o++]; }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
  u64() { this.need(8); const v = this.b.readBigUInt64LE(this.o); this.o += 8; return v; }
  bytes(n) { this.need(n); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
  varint() {
    const f = this.u8();
    if (f < 0xfd) return f;
    if (f === 0xfd) { this.need(2); const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
    if (f === 0xfe) return this.u32();
    throw new Error("varint too large");
  }
  done() { return this.o === this.b.length; }
}

// Legacy serialization only (a spend of P2PKH inputs has no witness data). Rejects trailing bytes.
export function parseTx(hex) {
  if (typeof hex !== "string" || hex.length % 2 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("not valid hex");
  const raw = Buffer.from(hex, "hex");
  const r = new Reader(raw);
  const version = r.u32();
  if (raw[4] === 0x00 && raw[5] === 0x01) throw new Error("segwit marker present (a spend of legacy inputs should have no witness data)");
  const nIn = r.varint(); const inputs = [];
  for (let i = 0; i < nIn; i++) {
    const txid = toHex(Buffer.from(r.bytes(32)).reverse());
    const vout = r.u32(); const scriptSig = Buffer.from(r.bytes(r.varint())); const sequence = r.u32();
    inputs.push({ txid, vout, scriptSig, sequence });
  }
  const nOut = r.varint(); const outputs = [];
  for (let i = 0; i < nOut; i++) { const value = r.u64(); outputs.push({ value, script: Buffer.from(r.bytes(r.varint())) }); }
  const locktime = r.u32();
  if (!r.done()) throw new Error("trailing bytes after the transaction");
  return { version, inputs, outputs, locktime, raw, txid: toHex(Buffer.from(sha256d(raw)).reverse()) };
}

// ---------------------------------------------------------------- addresses -> output scripts
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function base58checkDecode(a) {
  let n = 0n;
  for (const ch of a) { const i = B58.indexOf(ch); if (i < 0) throw new Error("bad base58 character"); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const lead = a.length - a.replace(/^1+/, "").length;
  const bytes = Buffer.concat([Buffer.alloc(lead), n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex")]);
  if (bytes.length < 5) throw new Error("base58 payload too short");
  const body = bytes.subarray(0, -4), sum = bytes.subarray(-4);
  if (!sha256d(body).subarray(0, 4).equals(sum)) throw new Error("bad base58 checksum");
  return body;
}

const polymod = (values) => {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i]; }
  return chk >>> 0;
};
function fromWords(words) {
  let acc = 0, bits = 0; const out = [];
  for (const w of words) { acc = (acc << 5) | w; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); } acc &= (1 << bits) - 1; }
  if (bits >= 5 || acc !== 0) throw new Error("bad bech32 padding");
  return out;
}

// P2PKH, P2SH, P2WPKH, P2WSH, P2TR (mainnet) -> scriptPubKey bytes
export function addressToScript(addr) {
  if (/^[13]/.test(addr)) {
    const body = base58checkDecode(addr);
    if (body.length !== 21) throw new Error("bad base58 address length");
    if (body[0] === 0x00) return Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), body.subarray(1), Buffer.from([0x88, 0xac])]);
    if (body[0] === 0x05) return Buffer.concat([Buffer.from([0xa9, 0x14]), body.subarray(1), Buffer.from([0x87])]);
    throw new Error("unsupported base58 version byte");
  }
  const s = addr.toLowerCase();
  if (addr !== s && addr !== addr.toUpperCase()) throw new Error("mixed-case bech32");
  if (!s.startsWith("bc1")) throw new Error("not a mainnet address");
  const data = [...s.slice(3)].map((c) => { const i = CS.indexOf(c); if (i < 0) throw new Error("bad bech32 character"); return i; });
  const c = polymod([3, 3, 0, 2, 3, ...data]), ver = data[0];
  if (c !== (ver === 0 ? 1 : 0x2bc830a3)) throw new Error("bad bech32 checksum");
  const prog = Buffer.from(fromWords(data.slice(1, -6)));
  if (ver === 0 && prog.length !== 20 && prog.length !== 32) throw new Error("bad witness v0 program length");
  if (prog.length < 2 || prog.length > 40) throw new Error("bad witness program length");
  return Buffer.concat([Buffer.from([ver === 0 ? 0x00 : 0x50 + ver, prog.length]), prog]);
}

// ---------------------------------------------------------------- signature checks
const modPow = (b, e, m) => { let r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };

export function decompressPubkey(pub) {
  if (pub.length !== 33 || (pub[0] !== 2 && pub[0] !== 3)) throw new Error("not a compressed public key");
  const x = BigInt("0x" + toHex(pub.subarray(1)));
  if (x >= P) throw new Error("public key x out of range");
  const y2 = mod(x * x * x + 7n, P); let y = modPow(y2, (P + 1n) / 4n, P);
  if (mod(y * y, P) !== y2) throw new Error("public key is not on the curve");
  if ((Number(y & 1n)) !== (pub[0] & 1)) y = P - y;
  return [x, y];
}

// Strict DER (BIP66) ECDSA signature; `der` excludes the trailing hashtype byte.
export function parseDerSignature(der) {
  const fail = (m) => { throw new Error("DER: " + m); };
  if (der.length < 8 || der.length > 72) fail("bad length");
  if (der[0] !== 0x30) fail("no sequence tag");
  if (der[1] !== der.length - 2) fail("bad total length");
  let o = 2; const ints = [];
  for (let k = 0; k < 2; k++) {
    if (der[o] !== 0x02) fail("no integer tag");
    const len = der[o + 1]; o += 2;
    if (len === 0 || o + len > der.length) fail("bad integer length");
    const v = der.subarray(o, o + len);
    if (v[0] & 0x80) fail("negative integer");
    if (len > 1 && v[0] === 0x00 && !(v[1] & 0x80)) fail("non-minimal integer");
    ints.push(BigInt("0x" + toHex(v))); o += len;
  }
  if (o !== der.length) fail("trailing bytes");
  return { r: ints[0], s: ints[1] };
}

export function ecdsaVerify(z, r, s, Q) {
  if (r < 1n || r >= N || s < 1n || s >= N) return false;
  const w = modInv(s, N);
  const X = pointAdd(scalarMul(mod(z * w, N), [Gx, Gy]), scalarMul(mod(r * w, N), Q));
  return X !== null && mod(X[0], N) === r;
}

// Legacy (pre-segwit) signature hash for SIGHASH_ALL: every other input's script emptied, this one set to the spent script.
export function sighashAll(tx, index, prevScript) {
  const parts = [u32le(tx.version), varint(tx.inputs.length)];
  tx.inputs.forEach((inp, j) => {
    parts.push(Buffer.from(inp.txid, "hex").reverse(), u32le(inp.vout));
    if (j === index) parts.push(varint(prevScript.length), prevScript); else parts.push(varint(0));
    parts.push(u32le(inp.sequence));
  });
  parts.push(varint(tx.outputs.length));
  for (const o of tx.outputs) parts.push(u64le(o.value), varint(o.script.length), o.script);
  parts.push(u32le(tx.locktime), u32le(1));
  return BigInt("0x" + toHex(sha256d(Buffer.concat(parts))));
}

// <push sig+hashtype><push 33-byte pubkey>, nothing else
export function parseP2pkhScriptSig(script) {
  let o = 0;
  const push = () => { const n = script[o++]; if (!n || n > 75 || o + n > script.length) throw new Error("scriptSig: bad push"); const d = script.subarray(o, o + n); o += n; return d; };
  const sigWithType = push(); const pubkey = push();
  if (o !== script.length) throw new Error("scriptSig: extra bytes");
  if (pubkey.length !== 33) throw new Error("scriptSig: public key is not 33 bytes (compressed)");
  return { sig: sigWithType.subarray(0, -1), hashType: sigWithType[sigWithType.length - 1], pubkey };
}

const HALF_N = N >> 1n;
const isP2pkh = (s) => s.length === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[2] === 0x14 && s[23] === 0x88 && s[24] === 0xac;

// ---------------------------------------------------------------- the full check
// utxos: [{ txid, vout, value, prevTxHex }]    expectOutputs: [{ script: Buffer|hex, value?: BigInt }] (value omitted = any)
// Returns { ok, checks: [{ name, ok, detail }], fee, vsize, feeRate, tx }.
export function verifySpend({ rawHex, reportedTxid, utxos, expectOutputs, minFeeRate = 0, maxFeeRate = Infinity }) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail });
  const finish = (extra = {}) => ({ ok: checks.every((c) => c.ok), checks, ...extra });

  let tx;
  try { tx = parseTx(rawHex); add("transaction parses (legacy serialization, no trailing bytes)", true); }
  catch (e) { add("transaction parses (legacy serialization, no trailing bytes)", false, e.message); return finish(); }
  add("txid recomputed from the raw bytes equals the txid the library reported", tx.txid === reportedTxid, `${tx.txid.slice(0, 12)}... vs ${String(reportedTxid).slice(0, 12)}...`);
  add("version >= 1 and locktime 0", tx.version >= 1 && tx.locktime === 0, `version ${tx.version}, locktime ${tx.locktime}`);

  const byOutpoint = new Map(utxos.map((u) => [`${u.txid}:${u.vout}`, u]));
  const spent = tx.inputs.map((i) => `${i.txid}:${i.vout}`);
  add("spends exactly the supplied UTXOs, each once", tx.inputs.length === utxos.length && new Set(spent).size === utxos.length && spent.every((k) => byOutpoint.has(k)), `${tx.inputs.length} inputs for ${utxos.length} UTXOs`);

  let inTotal = 0n; const bad = { prev: [], script: [], pkh: [], der: [], ecdsa: [] };
  tx.inputs.forEach((inp, i) => {
    const u = byOutpoint.get(`${inp.txid}:${inp.vout}`);
    if (!u) { bad.prev.push(i); return; }
    let prev, out;
    try { prev = parseTx(u.prevTxHex); out = prev.outputs[u.vout]; } catch { bad.prev.push(i); return; }
    if (!out || prev.txid !== u.txid || out.value !== BigInt(u.value) || !isP2pkh(out.script)) { bad.prev.push(i); return; }
    inTotal += out.value;
    let ss; try { ss = parseP2pkhScriptSig(inp.scriptSig); } catch { bad.script.push(i); return; }
    if (!hash160(ss.pubkey).equals(out.script.subarray(3, 23))) bad.pkh.push(i);
    let rs, Q;
    try { rs = parseDerSignature(ss.sig); Q = decompressPubkey(ss.pubkey); } catch { bad.der.push(i); return; }
    if (ss.hashType !== 0x01 || rs.s > HALF_N) bad.der.push(i);
    if (!ecdsaVerify(sighashAll(tx, i, out.script), rs.r, rs.s, Q)) bad.ecdsa.push(i);
  });
  const n = tx.inputs.length, list = (a) => (a.length ? `failed: input(s) ${a.join(",")}` : `all ${n} inputs`);
  add("every input's previous transaction is valid, hashes to its txid and pays a P2PKH script of the stated value", bad.prev.length === 0, list(bad.prev));
  add("every scriptSig is exactly <signature><33-byte public key>", bad.script.length === 0, list(bad.script));
  add("every public key hashes to the hash160 of the output it spends", bad.pkh.length === 0, list(bad.pkh));
  add("every signature is strict DER, SIGHASH_ALL, and low-S", bad.der.length === 0, list(bad.der));
  add("every ECDSA signature VERIFIES against an independently computed sighash", bad.ecdsa.length === 0, list(bad.ecdsa));

  const outTotal = tx.outputs.reduce((a, o) => a + o.value, 0n);
  const fee = inTotal - outTotal, vsize = tx.raw.length, feeRate = Number(fee) / vsize;
  add("inputs = outputs + fee, with fee >= 0", fee >= 0n, `fee ${fee} sats`);
  if (expectOutputs) {
    const want = expectOutputs.map((e) => ({ script: toHex(e.script), value: e.value }));
    const got = tx.outputs.map((o) => ({ script: toHex(o.script), value: o.value }));
    let ok = got.length === want.length; const used = new Set(); const detail = [];
    for (const w of want) {
      const j = got.findIndex((g, k) => !used.has(k) && g.script === w.script && (w.value === undefined || g.value === BigInt(w.value)));
      if (j < 0) { ok = false; detail.push(`missing ${w.script.slice(0, 12)}...${w.value !== undefined ? ` for ${w.value}` : ""}`); } else used.add(j);
    }
    add("the outputs are exactly the expected set (script, and amount where fixed)", ok, ok ? `${got.length} outputs` : detail.join("; "));
  }
  add(`fee rate ${feeRate.toFixed(2)} sat/vB is within [${minFeeRate}, ${maxFeeRate === Infinity ? "no cap" : maxFeeRate}]`, feeRate >= minFeeRate && feeRate <= maxFeeRate, `${fee} sats / ${vsize} vB`);
  return finish({ tx, fee, vsize, feeRate });
}
