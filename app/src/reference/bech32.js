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
