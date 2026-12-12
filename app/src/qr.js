// A QR code encoder (ISO/IEC 18004), byte mode, versions 1-40, error correction L/M/Q/H. Pure: text in, a matrix of
// modules out (true = dark), or null when the text does not fit. No network and no DOM; qrSvg() turns a matrix into one
// SVG path. It is used for one thing: the signed standard claim transaction, shown by the claim file panel, so a phone can
// carry it to slipstream.mara.com's web page without the hex ever being typed or pasted into anything public.

const ECC_INDEX = { L: 0, M: 1, Q: 2, H: 3 };
const ECC_FORMAT = { L: 1, M: 0, Q: 3, H: 2 };   // the two format bits of each level

// error correction codewords per block, and number of blocks, by version (index 0 unused)
const ECC_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
const NUM_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

// ---- Reed-Solomon over GF(256), polynomial 0x11D
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
{ let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; }
const gmul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

// the `degree` error correction codewords of `data` (an array of bytes)
export const rsEncode = (data, degree) => {
  const gen = new Array(degree).fill(0);   // the generator polynomial without its leading 1, highest power first
  gen[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) gen[j] = gmul(gen[j], root) ^ (j + 1 < degree ? gen[j + 1] : 0);
    root = gmul(root, 2);
  }
  const rem = new Array(degree).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gmul(gen[i], factor);
  }
  return rem;
};

// ---- sizes
const rawModules = (v) => {
  let r = (16 * v + 128) * v + 64;
  if (v >= 2) { const a = Math.floor(v / 7) + 2; r -= (25 * a - 10) * a - 55; if (v >= 7) r -= 36; }
  return r;
};
const dataCodewords = (v, ecc) => Math.floor(rawModules(v) / 8) - ECC_PER_BLOCK[ECC_INDEX[ecc]][v] * NUM_BLOCKS[ECC_INDEX[ecc]][v];
const countBits = (v) => (v <= 9 ? 8 : 16);   // byte mode's character count indicator

// the smallest version that holds `byteLength` bytes, or null
export const versionFor = (byteLength, ecc = "L", maxVersion = 40) => {
  for (let v = 1; v <= Math.min(40, maxVersion); v++) if (4 + countBits(v) + 8 * byteLength <= dataCodewords(v, ecc) * 8) return v;
  return null;
};

// ---- format information: 5 data bits (level, mask) + 10 BCH bits, masked with 0x5412
export const formatBits = (ecc, mask) => {
  const data = (ECC_FORMAT[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
};

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0,
];

const alignmentPositions = (v) => {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2;
  const step = v === 32 ? 26 : Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let pos = v * 4 + 17 - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
};

// the data and error correction codewords of a version, blocks interleaved
const interleave = (data, v, ecc) => {
  const nb = NUM_BLOCKS[ECC_INDEX[ecc]][v], eccLen = ECC_PER_BLOCK[ECC_INDEX[ecc]][v];
  const raw = Math.floor(rawModules(v) / 8), shortBlocks = nb - (raw % nb), shortLen = Math.floor(raw / nb);
  const blocks = [];
  for (let i = 0, k = 0; i < nb; i++) {
    const d = data.slice(k, k + shortLen - eccLen + (i < shortBlocks ? 0 : 1));
    k += d.length;
    const e = rsEncode(d, eccLen);
    if (i < shortBlocks) d.push(0);   // a placeholder so every block has the same length while interleaving
    blocks.push(d.concat(e));
  }
  const out = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((b, j) => { if (i !== shortLen - eccLen || j >= shortBlocks) out.push(b[i]); });
  }
  return out;
};

const penalty = (m) => {
  const n = m.length;
  let p = 0, dark = 0;
  const lines = [];
  for (let i = 0; i < n; i++) { lines.push(m[i]); lines.push(m.map((row) => row[i])); }
  for (const line of lines) {
    // rule 1: five or more in a row of one colour; rule 3: dark-light-dark-dark-dark-light-dark with four light on a side
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run++;
      else { if (run >= 5) p += 3 + (run - 5); run = 1; }
    }
    for (let i = 0; i + 11 <= n; i++) {
      const s = line.slice(i, i + 11).map((b) => (b ? 1 : 0)).join("");
      if (s === "10111010000" || s === "00001011101") p += 40;
    }
  }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (m[y][x]) dark++;
    // rule 2: a 2x2 block of one colour
    if (x + 1 < n && y + 1 < n && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;
  }
  // rule 4: how far the share of dark modules is from half, in steps of 5%
  p += 10 * Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n));
  return p;
};

// text (as UTF-8 bytes) to a matrix of modules, or null if it does not fit in maxVersion
export const encodeQr = (text, { ecc = "L", maxVersion = 40 } = {}) => {
  if (!(ecc in ECC_INDEX)) throw new Error("encodeQr: ecc must be L, M, Q or H");
  const bytes = Array.from(new TextEncoder().encode(String(text)));
  const v = versionFor(bytes.length, ecc, maxVersion);
  if (v === null) return null;
  const cap = dataCodewords(v, ecc) * 8;
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(0b0100, 4); put(bytes.length, countBits(v));
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xEC; bits.length < cap; pad ^= 0xEC ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  const words = interleave(data, v, ecc);

  const size = v * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { if (x >= 0 && x < size && y >= 0 && y < size) { m[y][x] = !!dark; fn[y][x] = true; } };
  const bit = (n, i) => ((n >>> i) & 1) !== 0;
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => { for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4); } };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const al = alignmentPositions(v);
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const drawFormat = (mask) => {
    const f = formatBits(ecc, mask);
    for (let i = 0; i <= 5; i++) set(8, i, bit(f, i));
    set(8, 7, bit(f, 6)); set(8, 8, bit(f, 7)); set(7, 8, bit(f, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(f, i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(f, i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(f, i));
    set(8, size - 8, true);   // the one module that is always dark
  };
  drawFormat(0);   // reserves the format areas before the data is placed
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const f = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, bit(f, i)); set(b, a, bit(f, i)); }
  }
  // data, two columns at a time, bottom to top and top to bottom in turn, the vertical timing column skipped
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fn[y][x] && k < words.length * 8) { m[y][x] = bit(words[k >>> 3], 7 - (k & 7)); k++; }
    }
  }
  const masked = (mask) => m.map((row, y) => row.map((d, x) => (fn[y][x] ? d : d !== MASKS[mask](x, y))));
  let best = null, bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const c = masked(mask);
    const saved = m.map((r) => r.slice());
    // the format bits depend on the mask and take part in the score
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) m[y][x] = c[y][x];
    drawFormat(mask);
    const score = penalty(m);
    if (score < bestScore) { bestScore = score; best = m.map((r) => r.slice()); }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) m[y][x] = saved[y][x];
  }
  return best;
};

// One SVG, one <path> of runs of dark modules, a quiet zone of `quiet` modules around it (the standard asks for 4).
export const qrSvg = (matrix, { quiet = 4 } = {}) => {
  const n = matrix.length, total = n + 2 * quiet;
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!matrix[y][x]) continue;
      let e = x;
      while (e + 1 < n && matrix[y][e + 1]) e++;
      d += `M${x + quiet} ${y + quiet}h${e - x + 1}v1h-${e - x + 1}z`;
      x = e;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
};
