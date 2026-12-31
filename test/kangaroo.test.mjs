// app/src/kangaroo.js: the reference kangaroo (exact BigInt maths) and the rules the CUDA worker shares with it.
import test from "node:test";
import assert from "node:assert";
import { randomBytes } from "node:crypto";
import { decompressPubkey, kangarooParams, jumpIndex, isDistinguished, resolveCollision, DpStore, solveReference, bigSqrt, K_JUMPS, VERSION,
         centredPoint, kangarooPoint, startDistance, walkStep, jumpTable, initialState, parseDistance, packState, unpackState } from "../app/src/kangaroo.js";
import { scalarMul, compressPubkey, N, P, mod } from "../app/src/reference/secp.js";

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

test("parameters: three jump tables, DP bits, the centre and an id that pins them", () => {
  const p = kangarooParams({ start: 1n << 74n, end: (1n << 75n) - 1n, kangaroos: 1 << 17 });
  assert.equal(VERSION, 2); assert.equal(p.version, 2);
  assert.equal(p.sqrtW, 1n << 37n); assert.equal(p.mean, 4n * (1n << 37n)); assert.equal(p.centre, (1n << 74n) + (1n << 73n));
  assert.equal(p.jumps.length, 3);
  p.jumps.forEach((t, i) => {
    const top = 2n * p.mean * (1n << BigInt(i));   // tables 2 and 3: means 2x and 4x
    assert.equal(t.length, K_JUMPS); assert.ok(t.every((j) => j >= 1n && j <= top && j < 1n << 128n), `table ${i + 1} inside [1, ${top}]`);
    const avg = t.reduce((a, j) => a + j, 0n) / BigInt(K_JUMPS);
    assert.ok(avg > (top * 4n) / 10n && avg < (top * 6n) / 10n, `table ${i + 1}: mean close to the target`);
  });
  assert.notDeepEqual(p.jumps[0], p.jumps[1]);
  assert.deepEqual(kangarooParams({ start: 1n << 74n, end: (1n << 75n) - 1n, kangaroos: 1 << 17 }).jumps, p.jumps, "the same tables every time");
  assert.equal(p.dpBits, 37 - 17 - 3);
  assert.equal(p.expectedJumps, (14n * p.sqrtW) / 10n);
  assert.match(p.paramsId, /^v2-k512-m[0-9a-f]+-dp17-n131072$/);
  const big = kangarooParams({ start: 1n << 159n, end: (1n << 160n) - 1n, kangaroos: 1 << 20 });
  assert.ok(big.jumps.flat().every((j) => j < 1n << 128n), "#160: every jump still fits the workers' 128 bits");
  assert.equal(bigSqrt(1n << 138n), 1n << 69n);
  const s = bigSqrt((1n << 139n)); assert.ok(s * s <= 1n << 139n && (s + 1n) * (s + 1n) > 1n << 139n);
  assert.throws(() => kangarooParams({ start: 10n, end: 12n }), /too small/);
});

test("bigSqrt is the exact floor of the square root, and quick at #160", () => {
  for (let n = 0n, r = 0n; n <= 2000n; n++) {
    if ((r + 1n) * (r + 1n) <= n) r++;
    assert.equal(bigSqrt(n), r, `n=${n}`);
  }
  assert.equal(bigSqrt(-5n), -5n);
  const near = [-3n, -2n, -1n, 0n, 1n, 2n, 3n].map((d) => (1n << 26n) + d);
  for (const k of [...near, 94906265n, 94906266n, 94906267n, 1n << 27n, 1n << 69n, (1n << 80n) - 1n, 0x1234567890abcdef12345n]) {   // 94906265 is about 2^26.5
    assert.equal(bigSqrt(k * k), k, `k^2, k=${k}`);
    assert.equal(bigSqrt(k * k - 1n), k - 1n, `k^2 - 1, k=${k}`);
    assert.equal(bigSqrt(k * k + 2n * k), k, `k^2 + 2k, k=${k}`);
  }
  for (const n of [2n ** 159n, (1n << 160n) - 1n]) {
    const t = performance.now(), s = bigSqrt(n), ms = performance.now() - t;
    assert.ok(s * s <= n && (s + 1n) * (s + 1n) > n);
    assert.ok(ms < 200, `took ${ms} ms`);
  }
});

test("jump choice and the distinguished-point test read the agreed bits of x; distances are signed", () => {
  assert.equal(jumpIndex(0x1234567f5n), 0x1f5);
  assert.equal(isDistinguished(0xabc_00000000_12345678n, 12), true);
  assert.equal(isDistinguished(0xabc_00000100_12345678n, 12), false);   // bit 40 set: inside the 12 tested bits
  assert.equal(isDistinguished(0x1n, 0), true);
  assert.equal(parseDistance("ff".repeat(32)), -1n); assert.equal(parseDistance("7b"), 123n);
  assert.equal(parseDistance("8" + "0".repeat(63)), -(1n << 255n));
  const st = { flag2: true, mode: 2, cnt: 64, mcnt: 17, since: 255, slot: 5n };
  assert.deepEqual(unpackState(packState(st), 5n), st);
});

test("start points: tames in [0, w/8), wilds spread around the centred key", () => {
  const w = 1000n; let lo = 0n, hi = 0n;
  const rng = (a, b) => (lo = a, hi = b, a);
  startDistance(0, w, rng); assert.deepEqual([lo, hi], [0n, 125n]);
  startDistance(1, w, rng); assert.deepEqual([lo, hi], [-500n, 500n]);
  startDistance(1, 1001n, rng); assert.deepEqual([lo, hi], [-500n, 501n]);
  const k = 0x1a2b3c4dn, Q = scalarMul(k), Qc = centredPoint(Q, 0x1a000000n);
  assert.deepEqual(Qc, scalarMul(k - 0x1a000000n));
  assert.deepEqual(kangarooPoint(true, -5n, Qc), scalarMul(k - 0x1a000000n - 5n));
  assert.deepEqual(kangarooPoint(false, -5n, Qc), scalarMul(N - 5n));
  assert.equal(kangarooPoint(false, 0n, Qc), null);
  assert.equal(centredPoint(Q, k), null, "the key is the centre");
});

test("a collision resolves to the key: tame/wild either way round, mirrored or not, and two wild kangaroos on mirrored points", () => {
  const centre = 1n << 40n, k = centre - 0x1a2b3c4dn, Q = scalarMul(k), kc = k - centre;
  const tame = (d) => ({ type: "tame", dist: d }), wild = (d) => ({ type: "wild", dist: d });
  assert.equal(resolveCollision(tame(kc + 7n), wild(7n), Q, centre), k, "T = W");
  assert.equal(resolveCollision(wild(7n), tame(kc + 7n), Q, centre), k, "either order");
  assert.equal(resolveCollision(tame(-(kc + 7n)), wild(7n), Q, centre), k, "T = -W");
  assert.equal(resolveCollision(wild(-5n), wild(-2n * kc + 5n), Q, centre), k, "W1 = -W2: 2k' = -(d1 + d2)");
  assert.equal(resolveCollision(tame(5n), tame(-5n), Q, centre), null, "two tames tell nothing");
  assert.equal(resolveCollision(wild(5n), wild(5n), Q, centre), null, "the same wild point twice tells nothing");
  assert.equal(resolveCollision(tame(123n), wild(5n), Q, centre), null);
  const st = new DpStore({ Q, centre, paramsId: "x" });
  const x = scalarMul(kc + 7n)[0];
  assert.equal(st.add({ x: x.toString(16), type: "tame", dist: kc + 7n }), null);
  assert.deepEqual(st.add({ x: "0x" + x.toString(16).toUpperCase(), type: "tame", dist: 1n }), { same: true }, "a merge that tells nothing");
  assert.deepEqual(st.add({ x, type: "wild", dist: (7n).toString(16) }), { key: k });
});

test("the walk is a function of the pair {P, -P}: a point's mirror walks the mirrored path, with the same state", () => {
  const p = kangarooParams({ start: 1n << 35n, end: (1n << 36n) - 1n, kangaroos: 64 }), J = jumpTable(p);
  const d = 0x123456789n, a = { pt: scalarMul(d), d, st: initialState() }, b = { pt: scalarMul(-d), d: -d, st: initialState() };
  for (let i = 0; i < 300; i++) {
    walkStep(a, p, J); walkStep(b, p, J);
    assert.equal(a.pt[0], b.pt[0]); assert.equal(a.pt[1], mod(-b.pt[1])); assert.equal(a.d, -b.d); assert.deepEqual(a.st, b.st);
  }
});

test("the reference solver finds random keys in small ranges", () => {
  for (const bits of [16, 20, 24]) {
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
  p.jumps.forEach((t, i) => {
    const spacing = (2n * p.mean * (1n << BigInt(i))) / BigInt(K_JUMPS - 1);
    for (const c of [spacing - 1n, spacing, spacing + 1n, spacing * 2n, spacing / 2n]) {
      const small = t.filter((j) => { const r = j % c; return r < c / 1000n || c - r < c / 1000n; }).length;
      assert.ok(small <= 4, `table ${i + 1}, step ${c}: ${small} jumps within 0.1% of a multiple`);
    }
  });
});

test("kangaroo chance: birthday-style, average 1.4 x sqrt(w), additive over time, tiny chances stay non-zero", async () => {
  const { kangarooChance, KANGAROO_MEAN } = await import("../app/src/kangaroo-panel.js");
  const w = 2 ** 40, exp = Math.sqrt(w);
  assert.equal(KANGAROO_MEAN, 1.4);
  // the average of the modelled work is M * 2*sqrt(w): integrate the survival function numerically
  let mean = 0; const step = exp / 2000;
  for (let W = 0; W < 6 * exp; W += step) mean += (1 - kangarooChance(0, W + step / 2, w)) * step;
  assert.ok(Math.abs(mean / exp - KANGAROO_MEAN) < 0.01, `mean ${mean / exp}`);
  // from A jumps, the next B: 1 - (1 - P(A+B)) / (1 - P(A))
  const A = 0.7 * exp, B = 0.4 * exp, cond = 1 - (1 - kangarooChance(0, A + B, w)) / (1 - kangarooChance(0, A, w));
  assert.ok(Math.abs(kangarooChance(A, B, w) - cond) < 1e-12);
  // #140 at 400 M jumps/s: tiny, but not zero, and a year is ~365x a day (the work is small next to sqrt(w))
  const W140 = 2 ** 139, day = kangarooChance(0, 4e8 * 86400, W140), year = kangarooChance(0, 4e8 * 31557600, W140);
  assert.ok(day > 0 && day < 1e-15); assert.ok(year / day > 1e5, "the chance grows with the square of the work");
  for (const [d, m, n] of [[0, 0, w], [0, -1, w], [0, 1, 0], [-1, 1, w], [NaN, 1, w]]) assert.equal(kangarooChance(d, m, n), 0);
});

test("the kangaroo panel shows the chance so far, per day and per year, marked as approximate", async () => {
  const { initKangarooPanel, etaText } = await import("../app/src/kangaroo-panel.js");
  const els = {}; globalThis.document = { getElementById: (id) => (els[id] ??= { textContent: "", hidden: true }) };
  const p = initKangarooPanel({ puzzle: 140, rangeStart: 1n << 139n, rangeEnd: (1n << 140n) - 1n, root: { hidden: true } });
  p.update({ jumpsAll: (10n ** 15n).toString(), jumpsSession: "0", rate: 4e8, dps: 1, dpBits: 30 });
  for (const id of ["kg-chance", "kg-day", "kg-year"]) assert.match(els[id].textContent, /^≈ 1 in [\d.]+ \w+$/, id);
  assert.match(els["kg-note"].textContent, /about 1\.4 × √range ≈ 2⁷⁰ jumps on average[\s\S]*the 1\.4 comes from simulations of this kangaroo/);
  assert.doesNotMatch(els["kg-note"].textContent, /1\.4× the expected work/);
  // expected work is 1.4 x sqrt(range), and percent done and time left follow it
  assert.equal(els["kg-expected"].textContent, "1.17 sextillion jumps (~2⁷⁰)");
  assert.equal(p.expected, (14n * bigSqrt(1n << 139n)) / 10n);
  assert.equal(p.expected, kangarooParams({ start: 1n << 139n, end: (1n << 140n) - 1n }).expectedJumps);
  p.update({ jumpsAll: (p.expected / 4n).toString(), jumpsSession: "0", rate: 2e9, dps: 1, dpBits: 30 });
  assert.match(els["kg-done"].textContent, /· 25\.00%$/);
  assert.equal(els["kg-eta"].textContent, etaText(Number(p.expected - p.expected / 4n) / 2e9));
  assert.equal(els["kg-rate"].textContent, "2000 M jumps/s");
  // held: the speed in a late update is an average with the pause in it, falling to 0. The time left and the day and
  // year chances stay; the next running update moves them again
  const held = () => ["kg-eta", "kg-day", "kg-year"].map((id) => els[id].textContent);
  const before = held(), jumpsAll = (p.expected / 4n).toString();
  for (const rate of [1.2e9, 1e7, 0]) {
    p.update({ jumpsAll, jumpsSession: "0", rate, dps: 1, dpBits: 30 }, { still: true });
    assert.equal(els["kg-rate"].textContent, "—"); assert.deepEqual(held(), before, `rate ${rate}`);
  }
  p.update({ jumpsAll, jumpsSession: "0", rate: 1e7, dps: 1, dpBits: 30 });
  held().forEach((t, i) => assert.notEqual(t, before[i]));
  const html = (await import("node:fs")).readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  for (const id of ["kg-chance", "kg-day", "kg-year"]) assert.ok(html.includes(`id="${id}"`), id);
  delete globalThis.document;
});
