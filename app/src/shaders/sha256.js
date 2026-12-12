// SHA-256 in WGSL. Single-block (≤55-byte) variant — sufficient for the 33-byte
// compressed-pubkey input used in the puzzle search. Multi-block hashing can be
// added later if a use case appears.

// The round constants, for the straight-line variant below, which writes them into the source.
const SHA_K_JS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const lit = (n) => `0x${(n >>> 0).toString(16).padStart(8, "0")}u`;

// sha256_pubkey33 with the 64 rounds written out. The schedule is a rolling window of sixteen
// words (w0..w15, each overwritten in place from round 16 on, never a 64-entry array), and the
// round constants are literals, so nothing is indexed at run time. The padding words are known:
// w9..w14 are zero and w15 is 264, which the compiler folds. The working variables take new names
// each round instead of being shuffled, so the unrolled code needs no copies. Same maths as the
// looped sha256_pubkey33 below, which the SEARCH smoke tests and the variant-equivalence test hold
// it to.
const sha256Pubkey33Unrolled = () => {
  const out = [];
  out.push("fn sha256_pubkey33(w: array<u32, 9>) -> array<u32, 8> {");
  for (let i = 0; i < 8; i++) out.push(`  var w${i} = w[${i}];`);
  out.push("  var w8 = (w[8] & 0xFF000000u) | 0x00800000u;");
  for (let i = 9; i < 15; i++) out.push(`  var w${i} = 0u;`);
  out.push("  var w15 = 264u;");
  let [a, b, c, d, e, f, g, h] = ["a0", "b0", "c0", "d0", "e0", "f0", "g0", "h0"];
  const iv = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  [a, b, c, d, e, f, g, h].forEach((n, i) => out.push(`  let ${n} = ${lit(iv[i])};`));
  for (let r = 0; r < 64; r++) {
    const wr = `w${r % 16}`;
    if (r >= 16) {
      const w15_ = `w${(r + 1) % 16}`, w2_ = `w${(r + 14) % 16}`, w7_ = `w${(r + 9) % 16}`;
      out.push(`  ${wr} = ${wr} + (rotr32(${w15_}, 7u) ^ rotr32(${w15_}, 18u) ^ (${w15_} >> 3u)) + ${w7_} + (rotr32(${w2_}, 17u) ^ rotr32(${w2_}, 19u) ^ (${w2_} >> 10u));`);
    }
    const t1 = `t1_${r}`, na = `a${r + 1}`, ne = `e${r + 1}`;
    out.push(`  let ${t1} = ${h} + (rotr32(${e}, 6u) ^ rotr32(${e}, 11u) ^ rotr32(${e}, 25u)) + ((${e} & ${f}) ^ (~${e} & ${g})) + ${lit(SHA_K_JS[r])} + ${wr};`);
    out.push(`  let ${ne} = ${d} + ${t1};`);
    out.push(`  let ${na} = ${t1} + (rotr32(${a}, 2u) ^ rotr32(${a}, 13u) ^ rotr32(${a}, 22u)) + ((${a} & ${b}) ^ (${a} & ${c}) ^ (${b} & ${c}));`);
    [a, b, c, d, e, f, g, h] = [na, a, b, c, ne, e, f, g];
  }
  const sums = [a, b, c, d, e, f, g, h].map((n, i) => `${lit(iv[i])} + ${n}`);
  out.push(`  return array<u32, 8>(${sums.join(", ")});`);
  out.push("}");
  return out.join("\n");
};

// The looped pieces are the shipped ones; unrolled swaps only sha256_pubkey33.
export const buildSha256WGSL = ({ unrolled = false } = {}) => HEAD + (unrolled ? sha256Pubkey33Unrolled() + "\n\n" : PUBKEY33) + SHORT;

const HEAD = /* wgsl */ `

const SHA_K: array<u32, 64> = array<u32, 64>(
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
);

fn rotr32(x: u32, n: u32) -> u32 {
  return (x >> n) | (x << (32u - n));
}

fn sha256_compress(state: ptr<function, array<u32, 8>>, block: ptr<function, array<u32, 16>>) {
  var W: array<u32, 64>;
  for (var i: u32 = 0u; i < 16u; i = i + 1u) { W[i] = (*block)[i]; }
  for (var i: u32 = 16u; i < 64u; i = i + 1u) {
    let s0 = rotr32(W[i - 15u], 7u) ^ rotr32(W[i - 15u], 18u) ^ (W[i - 15u] >> 3u);
    let s1 = rotr32(W[i - 2u], 17u) ^ rotr32(W[i - 2u], 19u) ^ (W[i - 2u] >> 10u);
    W[i] = W[i - 16u] + s0 + W[i - 7u] + s1;
  }
  var a = (*state)[0]; var b = (*state)[1]; var c = (*state)[2]; var d = (*state)[3];
  var e = (*state)[4]; var f = (*state)[5]; var g = (*state)[6]; var h = (*state)[7];
  for (var i: u32 = 0u; i < 64u; i = i + 1u) {
    let S1 = rotr32(e, 6u) ^ rotr32(e, 11u) ^ rotr32(e, 25u);
    let ch = (e & f) ^ (~e & g);
    let t1 = h + S1 + ch + SHA_K[i] + W[i];
    let S0 = rotr32(a, 2u) ^ rotr32(a, 13u) ^ rotr32(a, 22u);
    let maj = (a & b) ^ (a & c) ^ (b & c);
    let t2 = S0 + maj;
    h = g; g = f; f = e;
    e = d + t1;
    d = c; c = b; b = a;
    a = t1 + t2;
  }
  (*state)[0] = (*state)[0] + a; (*state)[1] = (*state)[1] + b;
  (*state)[2] = (*state)[2] + c; (*state)[3] = (*state)[3] + d;
  (*state)[4] = (*state)[4] + e; (*state)[5] = (*state)[5] + f;
  (*state)[6] = (*state)[6] + g; (*state)[7] = (*state)[7] + h;
}
`;

const PUBKEY33 = /* wgsl */ `
// SHA-256 of exactly 33 bytes: the compressed pubkey, the search kernel's only input. The caller
// packs bytes 0..31 big-endian into w[0..7] and byte 32 into the top byte of w[8]; this function
// supplies the 0x80 marker in w[8], the six zero words and the 264-bit length, so the padding
// costs nothing at run time and the schedule and rounds are the only work. Block words 9..14
// are zero and 15 is the constant 264, which the compiler can fold wherever the schedule
// reads them. Same maths as sha256_short(bytes, 33u), which stays for the tests.
fn sha256_pubkey33(w: array<u32, 9>) -> array<u32, 8> {
  var W: array<u32, 64>;
  for (var i: u32 = 0u; i < 8u; i = i + 1u) { W[i] = w[i]; }
  W[8] = (w[8] & 0xFF000000u) | 0x00800000u;
  for (var i: u32 = 9u; i < 15u; i = i + 1u) { W[i] = 0u; }
  W[15] = 264u;
  for (var i: u32 = 16u; i < 64u; i = i + 1u) {
    let s0 = rotr32(W[i - 15u], 7u) ^ rotr32(W[i - 15u], 18u) ^ (W[i - 15u] >> 3u);
    let s1 = rotr32(W[i - 2u], 17u) ^ rotr32(W[i - 2u], 19u) ^ (W[i - 2u] >> 10u);
    W[i] = W[i - 16u] + s0 + W[i - 7u] + s1;
  }
  var a = 0x6a09e667u; var b = 0xbb67ae85u; var c = 0x3c6ef372u; var d = 0xa54ff53au;
  var e = 0x510e527fu; var f = 0x9b05688cu; var g = 0x1f83d9abu; var h = 0x5be0cd19u;
  for (var i: u32 = 0u; i < 64u; i = i + 1u) {
    let S1 = rotr32(e, 6u) ^ rotr32(e, 11u) ^ rotr32(e, 25u);
    let ch = (e & f) ^ (~e & g);
    let t1 = h + S1 + ch + SHA_K[i] + W[i];
    let S0 = rotr32(a, 2u) ^ rotr32(a, 13u) ^ rotr32(a, 22u);
    let maj = (a & b) ^ (a & c) ^ (b & c);
    let t2 = S0 + maj;
    h = g; g = f; f = e;
    e = d + t1;
    d = c; c = b; b = a;
    a = t1 + t2;
  }
  return array<u32, 8>(0x6a09e667u + a, 0xbb67ae85u + b, 0x3c6ef372u + c, 0xa54ff53au + d,
                       0x510e527fu + e, 0x9b05688cu + f, 0x1f83d9abu + g, 0x5be0cd19u + h);
}
`;

const SHORT = /* wgsl */ `
// SHA-256 of byte_len bytes packed into 14 BE u32 words. byte_len must be ≤ 55.
// Caller: bytes[i] = (b[4i]<<24) | (b[4i+1]<<16) | (b[4i+2]<<8) | b[4i+3]
// Bytes past byte_len are ignored (we mask + apply 0x80 padding ourselves).
fn sha256_short(bytes: array<u32, 14>, byte_len: u32) -> array<u32, 8> {
  var block: array<u32, 16>;
  for (var i: u32 = 0u; i < 16u; i = i + 1u) { block[i] = 0u; }

  // Copy whole words.
  let full_words = byte_len / 4u;
  for (var i: u32 = 0u; i < full_words; i = i + 1u) { block[i] = bytes[i]; }

  // Place 0x80 marker in the partial word at byte position (byte_len % 4),
  // keeping the (byte_len % 4) bytes already there from the input.
  let pad_pos = byte_len % 4u;
  // kept_mask covers the top (pad_pos * 8) bits. Avoid the pad_pos == 0 shift-by-32 UB
  // by formulating the mask via a left-shift of 0xFFFFFF00.
  let kept_mask = 0xFFFFFF00u << ((3u - pad_pos) * 8u);
  let kept = bytes[full_words] & kept_mask;
  let marker = 0x80u << ((3u - pad_pos) * 8u);
  block[full_words] = kept | marker;

  // Length in bits, big-endian, in last 8 bytes of block.
  block[14] = 0u;
  block[15] = byte_len * 8u;

  var state: array<u32, 8> = array<u32, 8>(
    0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
    0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
  );
  sha256_compress(&state, &block);
  return state;
}
`;

export const sha256WGSL = buildSha256WGSL();
