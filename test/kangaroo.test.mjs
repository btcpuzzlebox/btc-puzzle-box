// app/src/kangaroo.js: the reference kangaroo (exact BigInt maths) and the rules the CUDA worker shares with it.
import test from "node:test";
import assert from "node:assert";
import { randomBytes } from "node:crypto";
import { decompressPubkey, kangarooParams, jumpIndex, isDistinguished, resolveCollision, DpStore, solveReference, bigSqrt, K_JUMPS } from "../app/src/kangaroo.js";
import { scalarMul, compressPubkey, N, P } from "../app/src/reference/secp.js";

const rng = (lo, hi) => { const span = hi - lo; if (span <= 0n) return lo; const b = BigInt("0x" + randomBytes(32).toString("hex")); return lo + (b % span); };
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

test("decompressing a public key gives back the exact point (both parities); junk is refused", () => {
  for (const k of [1n, 2n, 3n, 0x6ff95d5675a4be277en, N - 1n, (1n << 74n) + 12345n]) {
    const pt = scalarMul(k), c = hex(compressPubkey(pt));
    assert.deepEqual(decompressPubkey(c), pt, `k=${k}`);
  }
  for (const bad of ["", "04" + "00".repeat(32), "02" + "zz".repeat(32), "02" + (P + 1n).toString(16).padStart(64, "0"), "02" + "00".repeat(31) + "05"]) {
    assert.throws(() => decompressPubkey(bad), undefined, bad);
  }
});

test("parameters: mean jump, jump table, DP bits and an id that pins them", () => {
  const p = kangarooParams({ start: 1n << 74n, end: (1n << 75n) - 1n, kangaroos: 1 << 17 });
  assert.equal(p.sqrtW, 1n << 37n); assert.equal(p.mean, (BigInt(1 << 17) * (1n << 37n)) / 4n);
  assert.equal(p.jumps.length, K_JUMPS);
  assert.ok(p.jumps.every((j) => j >= 1n && j <= 2n * p.mean), "inside [1, 2*mean]");
  const avg = p.jumps.reduce((a, j) => a + j, 0n) / BigInt(K_JUMPS);
  assert.ok(avg > (p.mean * 7n) / 10n && avg < (p.mean * 13n) / 10n, "mean jump close to the target");
  assert.deepEqual(kangarooParams({ start: 1n << 74n, end: (1n << 75n) - 1n, kangaroos: 1 << 17 }).jumps, p.jumps, "the same table every time");
  assert.equal(p.dpBits, 37 - 17 - 3, "a kangaroo walks ~2^dp jumps per DP: the herd's overhead stays far below sqrt(w)");
  assert.match(p.paramsId, /^k32-m[0-9a-f]+-dp17-n131072$/);
  assert.equal(bigSqrt(1n << 138n), 1n << 69n);
  const s = bigSqrt((1n << 139n)); assert.ok(s * s <= 1n << 139n && (s + 1n) * (s + 1n) > 1n << 139n);
  assert.throws(() => kangarooParams({ start: 10n, end: 12n }), /too small/);
});

test("jump choice and the distinguished-point test read the agreed bits of x", () => {
  assert.equal(jumpIndex(0x1234567f5n), 0x15);
  assert.equal(isDistinguished(0xabc_00000000_12345678n, 12), true);
  assert.equal(isDistinguished(0xabc_00000100_12345678n, 12), false);   // bit 40 set: inside the 12 tested bits
  assert.equal(isDistinguished(0x1n, 0), true);
});

test("a collision resolves to the key whether the kangaroos met on the same point or its mirror", () => {
  const k = 0x1a2b3c4d5e6fn, Q = scalarMul(k);
  const e = 777n;
  assert.equal(resolveCollision(k + e, e, Q), k, "T = W: s = k + e");
  assert.equal(resolveCollision(N - k - e, e, Q), k, "T = -W: s = -(k + e)");
  assert.equal(resolveCollision(123n, 5n, Q), null);
  const st = new DpStore({ Q, paramsId: "x" });
  assert.equal(st.add({ x: "abcd", type: "tame", dist: (k + e).toString(16) }), null);
  assert.deepEqual(st.add({ x: "0xABCD", type: "tame", dist: 1n }), { same: true }, "same-type merge");
  assert.deepEqual(st.add({ x: 0xabcdn, type: "wild", dist: e }), { key: k });
});

test("the reference solver finds random keys in small ranges", () => {
  for (const bits of [20, 24, 28]) {
    const start = 1n << BigInt(bits - 1), end = (1n << BigInt(bits)) - 1n;
    const k = rng(start, end + 1n), Q = scalarMul(k);
    const r = solveReference({ Q, start, end, herd: 8, rng });
    assert.equal(r.key, k, `${bits}-bit range`);
    assert.ok(r.jumps < 40n * r.params.sqrtW, `about sqrt(w) work: ${r.jumps} jumps, sqrt(w) = ${r.params.sqrtW}`);
  }
});

test("every stored public key hashes to its puzzle's address and is on the curve (offline re-check)", async () => {
  const { PUZZLE_PUBKEYS } = await import("../app/src/puzzle-pubkeys.js");
  const { hash160, addressHash, pubkeyFromTxs } = await import("../scripts/capture-pubkeys.mjs");
  const { PUZZLE_ADDRESSES } = await import("../app/src/puzzles.js");
  assert.deepEqual([...PUZZLE_PUBKEYS.keys()], [75, 135, 140, 145, 150, 155, 160]);
  for (const [n, { address, pubkey }] of PUZZLE_PUBKEYS) {
    assert.ok(hash160(Buffer.from(pubkey, "hex")).equals(addressHash(address)), `#${n}`);
    decompressPubkey(pubkey);
    if (PUZZLE_ADDRESSES.has(n)) assert.equal(PUZZLE_ADDRESSES.get(n), address, `#${n} agrees with the puzzle list`);
  }
  // the extractor takes only a key that hashes to the address, from an input that spends from it
  const a = PUZZLE_PUBKEYS.get(140).address, pk = PUZZLE_PUBKEYS.get(140).pubkey;
  const vin = (addr, key) => ({ vin: [{ prevout: { scriptpubkey_address: addr }, scriptsig_asm: `OP_PUSHBYTES_72 3045 OP_PUSHBYTES_33 ${key}` }] });
  assert.equal(pubkeyFromTxs(a, [vin(a, pk)]), pk);
  assert.equal(pubkeyFromTxs(a, [vin(a, PUZZLE_PUBKEYS.get(145).pubkey)]), null, "a key of another address");
  assert.equal(pubkeyFromTxs(a, [vin("1Other", pk)]), null, "an input that does not spend from the address");
});

test("regression: jump sizes are not (near) multiples of a common step", () => {
  // The first table was evenly spaced (i*c): modulo c every jump moved a kangaroo by at most 1, so kangaroos stayed in
  // their own residue classes and almost never met (puzzle #75: 13.5 million DPs, not one collision). Random sizes do not
  // do that. For every candidate step around the typical spacing, the jumps' residues must be spread, not crowded near 0.
  const p = kangarooParams({ start: 1n << 74n, end: (1n << 75n) - 1n, kangaroos: 327680 });
  const spacing = (2n * p.mean) / BigInt(K_JUMPS - 1);
  for (const c of [spacing - 1n, spacing, spacing + 1n, spacing * 2n, spacing / 2n]) {
    const small = p.jumps.filter((j) => { const r = j % c; return r < c / 1000n || c - r < c / 1000n; }).length;
    assert.ok(small <= 2, `step ${c}: ${small} jumps within 0.1% of a multiple`);
  }
});
