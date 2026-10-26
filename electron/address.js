'use strict';
// Bitcoin mainnet address validation (checksum included). A mistyped payout
// address could lose a prize, so the launcher refuses anything that fails.
const crypto = require('node:crypto');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function base58check(a) {
  if (!/^[13]/.test(a) || a.length < 26 || a.length > 35) return false;
  let n = 0n;
  for (const ch of a) {
    const i = B58.indexOf(ch);
    if (i < 0) return false;
    n = n * 58n + BigInt(i);
  }
  const hex = n.toString(16);
  if (hex.length > 50) return false;
  const raw = Buffer.from(hex.padStart(50, '0'), 'hex'); // 25 bytes
  if (raw[0] !== (a[0] === '1' ? 0x00 : 0x05)) return false;
  return sha256(sha256(raw.subarray(0, 21))).subarray(0, 4).equals(raw.subarray(21));
}

function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}

function fromWords(words) { // 5-bit -> 8-bit, strict padding
  let acc = 0, bits = 0;
  const out = [];
  for (const w of words) {
    acc = (acc << 5) | w; bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
    acc &= (1 << bits) - 1;
  }
  if (bits >= 5 || acc !== 0) return null;
  return out;
}

function bech32(a) {
  if (a.length < 14 || a.length > 90) return false;
  if (a !== a.toLowerCase() && a !== a.toUpperCase()) return false;
  const s = a.toLowerCase();
  if (!s.startsWith('bc1')) return false;
  const data = [];
  for (const ch of s.slice(3)) {
    const i = CS.indexOf(ch);
    if (i < 0) return false;
    data.push(i);
  }
  if (data.length < 7) return false;
  const c = polymod([3, 3, 0, 2, 3, ...data]);
  const ver = data[0];
  if (ver > 16) return false;
  if (c !== (ver === 0 ? 1 : 0x2bc830a3)) return false;
  const prog = fromWords(data.slice(1, -6));
  if (!prog) return false;
  if (ver === 0) return prog.length === 20 || prog.length === 32;
  if (ver === 1) return prog.length === 32;
  return prog.length >= 2 && prog.length <= 40;
}

const isValidBitcoinAddress = (a) =>
  typeof a === 'string' && a === a.trim() && (base58check(a) || bech32(a));

module.exports = { isValidBitcoinAddress };
