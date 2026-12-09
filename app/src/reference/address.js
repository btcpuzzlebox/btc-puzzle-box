// CPU end-to-end: privkey -> compressed P2PKH ("1...") or P2WPKH ("bc1q...") address.

import { scalarMul, scalarMulFast, compressPubkey } from "./secp.js";
import { ripemd160 } from "./ripemd160.js";
import { encodeP2PKH } from "./base58.js";
import { encodeP2WPKH } from "./bech32.js";

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

export const privToPkh = async (privBigInt) => {
  const pub = scalarMul(privBigInt);
  const compressed = compressPubkey(pub);
  const sha = await sha256(compressed);
  const pkh = ripemd160(sha);
  return pkh;
};

export const privToAddress = async (privBigInt) => {
  const pkh = await privToPkh(privBigInt);
  return encodeP2PKH(pkh);
};

export const privToP2wpkhAddress = async (privBigInt) => encodeP2WPKH(await privToPkh(privBigInt));

// The same address, by the Jacobian multiplication: for the live key stream, which derives a couple of addresses a second.
export const privToAddressFast = async (privBigInt) => {
  const sha = await sha256(compressPubkey(scalarMulFast(privBigInt)));
  return encodeP2PKH(ripemd160(sha));
};
