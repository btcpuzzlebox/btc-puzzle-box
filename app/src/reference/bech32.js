// BIP173 bech32 encoder for segwit v0 addresses, written from the specification. It shares no code with
// app/src/vanity-pattern.js (which turns patterns into search rows): this one only checks finished keys.

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

const polymod = (values) => {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) * 32) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
    chk >>>= 0;
  }
  return chk;
};

const hrpExpand = (hrp) => {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
};

const toWords = (bytes) => {
  const out = []; let acc = 0, bits = 0;
  for (const byte of bytes) {
    acc = ((acc << 8) | byte) & 0xfff; bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
};

export const encodeSegwit = (hrp, version, program) => {
  const data = [version, ...toWords(program)];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  let out = hrp + "1";
  for (const d of data) out += CHARSET[d];
  for (let p = 0; p < 6; p++) out += CHARSET[(mod >>> (5 * (5 - p))) & 31];
  return out;
};

export const encodeP2WPKH = (pkh) => encodeSegwit("bc", 0, pkh);

// BIP173/BIP350 decode with the checksum: v0 uses bech32 (constant 1), v1+ bech32m (0x2bc830a3). Returns
// { version, program } or null. Lowercase or uppercase, never mixed (BIP173).
const fromWords = (words) => {
  const out = []; let acc = 0, bits = 0;
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff; bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff)) return null;   // leftover padding must be zero and under 5 bits
  return out;
};
export const decodeSegwit = (addr, hrp = "bc") => {
  if (typeof addr !== "string" || addr.length > 90) return null;
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return null;
  const s = addr.toLowerCase(), sep = s.lastIndexOf("1");
  if (s.slice(0, sep) !== hrp || s.length - sep - 1 < 7) return null;
  const data = [];
  for (const c of s.slice(sep + 1)) { const v = CHARSET.indexOf(c); if (v < 0) return null; data.push(v); }
  const check = polymod([...hrpExpand(hrp), ...data]);
  const version = data[0];
  if (check !== (version === 0 ? 1 : 0x2bc830a3)) return null;
  const program = fromWords(data.slice(1, -6));
  if (!program || version > 16 || program.length < 2 || program.length > 40) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) return null;
  return { version, program: Uint8Array.from(program) };
};
