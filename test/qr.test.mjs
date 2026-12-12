// app/src/qr.js: the QR encoder, checked against the standard's own vectors and by reading the code back with a small
// decoder written here (format bits, unmasking, the zigzag, de-interleaving) that shares nothing with the encoder.
import test from "node:test";
import assert from "node:assert";
import { encodeQr, qrSvg, rsEncode, formatBits, versionFor } from "../app/src/qr.js";

test("Reed-Solomon: the ISO/IEC 18004 Annex I example", () => {
  assert.deepEqual(rsEncode([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("format bits: level L, mask 0 is 111011111000100", () => {
  assert.equal(formatBits("L", 0), 0b111011111000100);
  assert.equal(formatBits("M", 0), 0b101010000010010);
  assert.equal(formatBits("H", 7), 0b000100000111011);
});

test("versions: the data capacity of the standard's table", () => {
  // bytes that fit in byte mode: version 1-L 17, 10-L 271, 40-L 2953, 40-H 1273, 40-M 2331
  assert.equal(versionFor(17), 1); assert.equal(versionFor(18), 2); assert.equal(versionFor(271), 10); assert.equal(versionFor(272), 11);
  assert.equal(versionFor(2953), 40); assert.equal(versionFor(2954), null);
  assert.equal(versionFor(1273, "H"), 40); assert.equal(versionFor(1274, "H"), null); assert.equal(versionFor(2331, "M"), 40); assert.equal(versionFor(2332, "M"), null);
  assert.equal(versionFor(100, "L", 3), null);
});

// ---- a decoder
const FMT = { 1: "L", 0: "M", 3: "Q", 2: "H" };
const ECC_PER_BLOCK = { L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30] };
const NUM_BLOCKS = { L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25] };
const bit = (n, i) => (n >>> i) & 1;
const functionMap = (v) => {
  const n = v * 4 + 17, f = Array.from({ length: n }, () => new Array(n).fill(false));
  const rect = (x0, y0, x1, y1) => { for (let y = Math.max(0, y0); y <= Math.min(n - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(n - 1, x1); x++) f[y][x] = true; };
  rect(0, 0, 8, 8); rect(n - 8, 0, n - 1, 8); rect(0, n - 8, 8, n - 1);   // finders with separators and format info
  for (let i = 0; i < n; i++) { f[6][i] = true; f[i][6] = true; }
  if (v >= 2) {
    const c = Math.floor(v / 7) + 2, step = v === 32 ? 26 : Math.ceil((v * 4 + 4) / (c * 2 - 2)) * 2;
    const pos = [6]; for (let p = n - 7; pos.length < c; p -= step) pos.splice(1, 0, p);
    for (const a of pos) for (const b of pos) { if ((a === 6 && b === 6) || (a === 6 && b === n - 7) || (a === n - 7 && b === 6)) continue; rect(a - 2, b - 2, a + 2, b + 2); }
  }
  if (v >= 7) { rect(n - 11, 0, n - 9, 5); rect(0, n - 11, 5, n - 9); }
  return f;
};
const decode = (m) => {
  const n = m.length, v = (n - 17) / 4;
  let fb = 0; const pos1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];   // [x, y] of bits 0..14
  pos1.forEach(([x, y], i) => { if (m[y][x]) fb |= 1 << i; });
  const data = (fb ^ 0x5412) >> 10, ecc = FMT[data >> 3], mask = data & 7;
  const MASK = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x, y) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => (((x + y) % 2) + (x * y) % 3) % 2 === 0];
  const fn = functionMap(v), bits = [];
  let up = true;
  for (let x = n - 1; x >= 1; x -= 2) {
    if (x === 6) x = 5;
    for (let i = 0; i < n; i++) {
      const y = up ? n - 1 - i : i;
      for (const xx of [x, x - 1]) if (!fn[y][xx]) bits.push((m[y][xx] !== MASK[mask](xx, y)) ? 1 : 0);
    }
    up = !up;
  }
  const words = []; for (let i = 0; i + 8 <= bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  // de-interleave: blocks of data codewords, the first (nb - raw % nb) short ones, then the longer ones
  const nb = NUM_BLOCKS[ecc][v], el = ECC_PER_BLOCK[ecc][v], raw = words.length, shortN = nb - (raw % nb), shortLen = Math.floor(raw / nb);
  const lens = Array.from({ length: nb }, (_, i) => shortLen - el + (i < shortN ? 0 : 1));
  const blocks = lens.map(() => []);
  let k = 0;
  for (let i = 0; i < Math.max(...lens); i++) for (let b = 0; b < nb; b++) if (i < lens[b]) blocks[b].push(words[k++]);
  const dataWords = blocks.flat();
  // and the error correction: every block's codewords must be the Reed-Solomon of its data
  for (let b = 0; b < nb; b++) { const e = []; for (let i = 0; i < el; i++) e.push(words[k + i * nb + b]); assert.deepEqual(rsEncode(blocks[b], el), e, `block ${b}`); }
  const bs = dataWords.map((w) => w.toString(2).padStart(8, "0")).join("");
  const mode = parseInt(bs.slice(0, 4), 2), cb = v <= 9 ? 8 : 16, count = parseInt(bs.slice(4, 4 + cb), 2);
  const out = []; for (let i = 0; i < count; i++) out.push(parseInt(bs.slice(4 + cb + 8 * i, 12 + cb + 8 * i), 2));
  return { ecc, mask, mode, count, bytes: Buffer.from(out), v };
};

test("the matrix: size 17 + 4v, finder, timing and format patterns, and the data read back", () => {
  for (const len of [1, 100, 382]) {
    const s = Array.from({ length: len }, (_, i) => "0123456789abcdef"[(i * 5 + len) % 16]).join("");
    const m = encodeQr(s);
    const v = versionFor(len);
    assert.equal(m.length, 17 + 4 * v); assert.ok(m.every((r) => r.length === m.length));
    const n = m.length;
    for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {   // 1:1:3:1:1 rings, and a light separator
      for (let d = -3; d <= 3; d++) for (let e = -3; e <= 3; e++) assert.equal(m[cy + e][cx + d], Math.max(Math.abs(d), Math.abs(e)) !== 2, `finder ${cx},${cy}`);
    }
    for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }
    assert.equal(m[n - 8][8], true, "the dark module");
    const d = decode(m);
    assert.equal(d.ecc, "L"); assert.ok(d.mask >= 0 && d.mask < 8); assert.equal(d.mode, 4); assert.equal(d.count, len);
    assert.equal(d.bytes.toString("latin1"), s);
  }
});

test("a long text (version 40, several block sizes) and UTF-8 read back", () => {
  const s = Array.from({ length: 2953 }, (_, i) => "0123456789abcdef"[(i * 11) % 16]).join("");
  const d = decode(encodeQr(s));
  assert.equal(d.v, 40); assert.equal(d.bytes.toString("latin1"), s);
  const u = "zażółć ₿ " + "x".repeat(300);
  assert.equal(decode(encodeQr(u)).bytes.toString("utf8"), u);
  // another error correction level and a version cap
  assert.equal(encodeQr("abc", { ecc: "H" }).length, 21);
});

test("too large returns null", () => {
  assert.equal(encodeQr("0".repeat(2954)), null);
  assert.equal(encodeQr("0".repeat(100), { maxVersion: 3 }), null);
  assert.throws(() => encodeQr("a", { ecc: "X" }), /ecc/);
});

test("qrSvg: one path, the SVG namespace, no https", () => {
  const svg = qrSvg(encodeQr("hello"));
  assert.equal((svg.match(/<path /g) || []).length, 1);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 29 29"/);
  assert.ok(!/https/.test(svg));
  assert.match(qrSvg(encodeQr("hello"), { quiet: 0 }), /viewBox="0 0 21 21"/);
});
