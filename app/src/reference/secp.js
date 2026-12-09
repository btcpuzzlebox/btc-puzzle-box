// CPU-side secp256k1 reference. Used to:
//   - Compute the per-chunk base public key
//   - Provide known-good values for test comparison
//   - Decode/encode helpers

export const P  = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
export const N  = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
export const Gx = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
export const Gy = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

export const mod = (a, m = P) => {
  const r = a % m;
  return r < 0n ? r + m : r;
};

export const modInv = (a, m = P) => {
  // Extended Euclidean
  let [g, x] = [m, 0n];
  let [g1, x1] = [mod(a, m), 1n];
  while (g1 !== 0n) {
    const q = g / g1;
    [g, g1] = [g1, g - q * g1];
    [x, x1] = [x1, x - q * x1];
  }
  if (g !== 1n) throw new Error("not invertible");
  return mod(x, m);
};

export const pointAdd = (P1, P2) => {
  if (P1 === null) return P2;
  if (P2 === null) return P1;
  const [x1, y1] = P1;
  const [x2, y2] = P2;
  if (x1 === x2 && y1 !== y2) return null;
  let m;
  if (P1 === P2 || (x1 === x2 && y1 === y2)) {
    m = mod(3n * x1 * x1 * modInv(2n * y1));
  } else {
    m = mod((y2 - y1) * modInv(mod(x2 - x1)));
  }
  const x3 = mod(m * m - x1 - x2);
  const y3 = mod(m * (x1 - x3) - y1);
  return [x3, y3];
};

// The search kernel's kG table: k*G for k = 1..half, then (2*half + 1)*G as the last entry (the
// step between consecutive batch centres). Built by repeated addition, about 50 us per entry in
// BigInt, so a 65-entry table is a few milliseconds; scalarMul would be ~4 ms per entry.
export const kgTablePoints = (half) => {
  const pts = [];
  let cur = [Gx, Gy];
  for (let k = 1; k <= half; k++) {
    pts.push(cur);
    cur = pointAdd(cur, [Gx, Gy]);
  }
  pts.push(scalarMul(BigInt(2 * half + 1)));
  return pts;
};

export const scalarMul = (k, point = [Gx, Gy]) => {
  let R = null;
  let Q = point;
  let kk = mod(k, N);
  while (kk > 0n) {
    if (kk & 1n) R = pointAdd(R, Q);
    Q = pointAdd(Q, Q);
    kk >>= 1n;
  }
  return R;
};

// The same k*G as scalarMul, in Jacobian coordinates: one field inversion at the end instead of one per step. About
// five times faster, which is what lets the page derive a sampled key's address a couple of times a second without
// noticing (key-stream.js). scalarMul stays the plain reference; test/closest-call.test.mjs checks the two agree.
export const scalarMulFast = (k) => {
  const kk = mod(k, N);
  if (kk === 0n) return null;
  let X = Gx, Y = Gy, Z = 1n;
  for (let i = kk.toString(2).length - 2; i >= 0; i--) {
    // double (a = 0)
    const A = X * X % P, B = Y * Y % P, C = B * B % P;
    const D = 2n * (((X + B) * (X + B) - A - C) % P) % P, E = 3n * A % P, F = E * E % P;
    const X3 = mod(F - 2n * D), Y3 = mod(E * (D - X3) - 8n * C), Z3 = 2n * Y * Z % P;
    X = X3; Y = Y3; Z = Z3;
    if ((kk >> BigInt(i)) & 1n) {
      // add the affine point G (mixed addition)
      const Z1Z1 = Z * Z % P, U2 = Gx * Z1Z1 % P, S2 = Gy * Z % P * Z1Z1 % P, H = mod(U2 - X);
      if (H === 0n) {
        if (mod(S2 - Y) === 0n) throw new Error("scalarMulFast: doubling case"); // never for k < N
        return null;
      }
      const HH = H * H % P, I = 4n * HH % P, J = H * I % P, r = 2n * mod(S2 - Y) % P, V = X * I % P;
      const X4 = mod(r * r - J - 2n * V), Y4 = mod(r * (V - X4) - 2n * Y * J), Z4 = mod((Z + H) * (Z + H) - Z1Z1 - HH);
      X = X4; Y = Y4; Z = Z4;
    }
  }
  const zi = modInv(Z);
  const zi2 = zi * zi % P;
  return [X * zi2 % P, Y * zi2 % P * zi % P];
};

export const compressPubkey = (point) => {
  if (point === null) throw new Error("point at infinity");
  const [x, y] = point;
  const prefix = (y & 1n) === 0n ? 0x02 : 0x03;
  const xBytes = bigIntToBytesBE(x, 32);
  return new Uint8Array([prefix, ...xBytes]);
};

export const uncompressedPubkey = (point) => {
  if (point === null) throw new Error("point at infinity");
  const [x, y] = point;
  return new Uint8Array([0x04, ...bigIntToBytesBE(x, 32), ...bigIntToBytesBE(y, 32)]);
};

export const bigIntToBytesBE = (n, len) => {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xFFn);
    n >>= 8n;
  }
  return out;
};

export const bytesToBigIntBE = (bytes) => {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
};

// Convert a u256 BigInt to 8 u32 limbs in little-endian order — matches WGSL buffer layout.
export const bigIntToLimbsLE = (n) => {
  const limbs = new Uint32Array(8);
  for (let i = 0; i < 8; i++) {
    limbs[i] = Number(n & 0xFFFFFFFFn);
    n >>= 32n;
  }
  return limbs;
};

export const limbsLEToBigInt = (limbs) => {
  let n = 0n;
  for (let i = 7; i >= 0; i--) n = (n << 32n) | BigInt(limbs[i]);
  return n;
};
