// app/src/closest-call.js: the page's own check of a closest call the worker reported, and what it keeps per puzzle.
import test from "node:test";
import assert from "node:assert";
import { createClosestCall, expectedBits, leadingBits } from "../app/src/closest-call.js";
import { privToPkh, privToAddress, privToAddressFast } from "../app/src/reference/address.js";
import { scalarMul, scalarMulFast, N } from "../app/src/reference/secp.js";

const memStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, v); }, raw: m };
};
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// A target and keys with a known number of leading bits in common: the target is the hash160 of KEY with some bits
// flipped, so KEY matches exactly that many leading bits (bits flipped at the tail).
const KEY = 0x6ff95d5675a4be277en, KEY2 = KEY + 1n;   // (KEY2: an unrelated key)
const flipFrom = (pkh, bit) => { const t = Uint8Array.from(pkh); t[bit >> 3] ^= 0x80 >> (bit & 7); return t; };   // bit index `bit` differs: `bit` leading bits match
const rig = async ({ bits = 40, storage = memStorage(), puzzle = 71, now = () => 1234 } = {}) => {
  const pkh = await privToPkh(KEY);
  const target = flipFrom(pkh, bits);
  return { cc: createClosestCall({ storage, puzzle, targetAddress: "x", targetHash160: hex(target), now }), storage, pkh, target };
};

test("leadingBits counts from the first byte's top bit", async () => {
  const z = new Uint8Array(20);
  assert.equal(leadingBits(z, z), 160);
  for (const bit of [0, 1, 7, 8, 9, 23, 24, 100, 152, 159]) assert.equal(leadingBits(z, flipFrom(z, bit)), bit);
});

test("expectedBits is floor(log2 keys)", () => {
  assert.equal(expectedBits(0), 0); assert.equal(expectedBits(1), 0); assert.equal(expectedBits(2), 1); assert.equal(expectedBits(1023), 9);
  assert.equal(expectedBits(1024n), 10); assert.equal(expectedBits("1000000000000"), 39); assert.equal(expectedBits(10n ** 15n), 49);
  assert.equal(expectedBits("junk"), 0); assert.equal(expectedBits(-5), 0);
});

test("a correct improvement is accepted, stored under closestCall:v2:<puzzle> and read back", async () => {
  const { cc, storage } = await rig({ bits: 40 });
  assert.equal(cc.get(), null);
  const r = await cc.offer({ priv: KEY, bits: 40 });
  assert.equal(r.improved, true);
  assert.deepEqual(r.record, { bits: 40, key: KEY.toString(16).padStart(64, "0"), address: await privToAddress(KEY), at: 1234 });
  assert.deepEqual(JSON.parse(storage.raw.get("closestCall:v2:71")), [r.record]);
  // survives a restart: a new instance on the same storage
  const again = createClosestCall({ storage, puzzle: 71, targetAddress: "x", targetHash160: hex(flipFrom(await privToPkh(KEY), 40)) });
  assert.deepEqual(again.get(), r.record);
});

test("a wrong bits claim, a key that does not match, and an equal or lower count are all refused", async () => {
  const { cc } = await rig({ bits: 40 });
  assert.equal((await cc.offer({ priv: KEY, bits: 41 })).improved, false, "claims more than it has");
  assert.equal((await cc.offer({ priv: KEY, bits: 39 })).improved, false, "claims less than it has");
  assert.equal((await cc.offer({ priv: 12345n, bits: 40 })).improved, false, "this key's address is not near the target");
  assert.equal((await cc.offer({ priv: KEY, bits: 40, address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" })).improved, false, "an address that is not the key's");
  assert.equal(cc.get(), null, "nothing was kept");
  for (const bad of [{ priv: 0n, bits: 40 }, { priv: N, bits: 40 }, { priv: "5", bits: 40 }, { priv: KEY, bits: "40" }, { priv: KEY, bits: 161 }, {}, undefined]) {
    assert.equal((await cc.offer(bad)).improved, false);
  }
  assert.equal((await cc.offer({ priv: KEY, bits: 40 })).improved, true);
  assert.equal((await cc.offer({ priv: KEY, bits: 40 })).improved, false, "the same count again is not an improvement");
  assert.equal(cc.get().bits, 40);
});

const fake = (bits, n) => ({ bits, key: n.toString(16).padStart(64, "0"), address: "1" + "A".repeat(30), at: 100 + n });

test("the best five are kept, best first; a lower count enters only if it beats the fifth", async () => {
  const pkh = await privToPkh(KEY);
  const seeded = [fake(30, 1), fake(34, 2), fake(28, 3), fake(37, 4), fake(26, 5)];
  const storage = memStorage({ "closestCall:v2:71": JSON.stringify(seeded) });
  const cc = createClosestCall({ storage, puzzle: 71, targetAddress: "x", targetHash160: hex(flipFrom(pkh, 32)) });
  assert.deepEqual(cc.list().map((r) => r.bits), [37, 34, 30, 28, 26]);
  assert.equal(cc.get().bits, 37);
  const r = await cc.offer({ priv: KEY, bits: 32 });
  assert.equal(r.kept, true); assert.equal(r.improved, false, "not a new best");
  assert.deepEqual(r.list.map((x) => x.bits), [37, 34, 32, 30, 28], "the 26 fell off");
  assert.deepEqual(JSON.parse(storage.raw.get("closestCall:v2:71")).map((x) => x.bits), [37, 34, 32, 30, 28]);
  const again = await cc.offer({ priv: KEY, bits: 32 });
  assert.equal(again.kept, false, "the same key is not listed twice");
  const low = createClosestCall({ storage, puzzle: 71, targetAddress: "x", targetHash160: hex(flipFrom(pkh, 27)) });
  assert.equal((await low.offer({ priv: KEY2, bits: 27 })).kept, false, "27 does not beat the fifth (28)");
});

test("a new best is reported as improved, and the old single record is read as a list of one", async () => {
  const pkh = await privToPkh(KEY);
  const storage = memStorage({ "closestCall:v1:71": JSON.stringify(fake(30, 9)) });
  const cc = createClosestCall({ storage, puzzle: 71, targetAddress: "x", targetHash160: hex(flipFrom(pkh, 44)) });
  assert.deepEqual(cc.list().map((r) => r.bits), [30]);
  const r = await cc.offer({ priv: KEY, bits: 44 });
  assert.equal(r.improved, true); assert.equal(r.kept, true);
  assert.deepEqual(r.list.map((x) => x.bits), [44, 30]);
});

test("each puzzle keeps its own closest call", async () => {
  const storage = memStorage();
  const a = (await rig({ bits: 38, storage, puzzle: 71 })).cc, b = (await rig({ bits: 50, storage, puzzle: 72 })).cc;
  await a.offer({ priv: KEY, bits: 38 }); await b.offer({ priv: KEY, bits: 50 });
  assert.equal(a.get().bits, 38); assert.equal(b.get().bits, 50);
  assert.ok(storage.raw.has("closestCall:v2:71") && storage.raw.has("closestCall:v2:72"));
});

test("corrupt or missing storage: no closest call, and an offer still works; a full or broken store never throws", async () => {
  for (const bad of ["{not json", "null", "42", '"x"', JSON.stringify({ bits: 999, key: "00", address: "a", at: 1 }), JSON.stringify({ bits: 40 })]) {
    const { cc } = await rig({ storage: memStorage({ "closestCall:v2:71": bad }) });
    assert.equal(cc.get(), null);
    assert.equal((await cc.offer({ priv: KEY, bits: 40 })).improved, true);
  }
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); } };
  const { cc } = await rig({ storage: broken });
  assert.equal(cc.get(), null);
  const r = await cc.offer({ priv: KEY, bits: 40 });
  assert.equal(r.improved, true, "kept for this session");
  assert.equal(cc.get().bits, 40);
  const none = createClosestCall({ storage: null, puzzle: 71, targetAddress: "x", targetHash160: "00".repeat(20) });
  assert.equal(none.get(), null);
});

test("a target that cannot be read refuses everything", async () => {
  const cc = createClosestCall({ storage: memStorage(), puzzle: 71, targetAddress: "not an address" });
  assert.equal((await cc.offer({ priv: KEY, bits: 40 })).improved, false);
});

test("the target can come from its address", async () => {
  const addr = await privToAddress(KEY2);
  const cc = createClosestCall({ storage: memStorage(), puzzle: 71, targetAddress: addr });
  assert.equal((await cc.offer({ priv: KEY2, bits: 160 })).improved, true, "a key that is the target matches every bit");
});

test("the faster multiplication agrees with the reference", async () => {
  const keys = [1n, 2n, 3n, 7n, N - 1n, KEY, (1n << 119n) + 12345n, 0xdeadbeefn];
  for (let i = 0; i < 40; i++) keys.push(BigInt("0x" + Array.from({ length: 1 + (i % 60) }, (_, j) => ((i * 7 + j * 13) % 16).toString(16)).join("")) + 1n);
  for (const k of keys) {
    assert.deepEqual(scalarMulFast(k), scalarMul(k), `k=${k.toString(16)}`);
    assert.equal(await privToAddressFast(k), await privToAddress(k));
  }
});
