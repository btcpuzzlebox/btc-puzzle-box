// The independent verifier, tested against a separately written signer (Python) and known-answer vectors.
import test from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addressToScript, decompressPubkey, parseDerSignature, parseTx, verifySpend } from "../scripts/tx-verify.mjs";
import { Gx, Gy } from "../app/src/reference/secp.js";
import { PUZZLE_UTXOS } from "../app/src/puzzle-utxos.js";
import { TARGET_ADDRESS } from "../app/src/config.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const hex = (b) => Buffer.from(b).toString("hex");

test("addressToScript: published BIP173/BIP350 vectors for every output type, and rejections", () => {
  const v = {
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4": "0014751e76e8199196d454941c45d1b3a323f1433bd6",
    "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4": "0014751e76e8199196d454941c45d1b3a323f1433bd6",
    "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3": "00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262",
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0": "512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2": "76a91477bff20c60e522dfaa3350c39b030a5d004e839a88ac",
    "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy": "a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87",
    [TARGET_ADDRESS]: "76a914" + "f6f5431d25bbf7b12e8add9af5e3475c44a0a5b8" + "88ac",
  };
  for (const [a, s] of Object.entries(v)) assert.equal(hex(addressToScript(a)), s, a);
  for (const bad of ["bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5", "Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3",
    "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kvmsz3q", "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", "bc1pw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx", "", "bc1"])
    assert.throws(() => addressToScript(bad), undefined, bad);
});

test("public key decompression: the generator, and rejection of off-curve / malformed keys", () => {
  const [x, y] = decompressPubkey(Buffer.from("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "hex"));
  assert.equal(x, Gx); assert.equal(y, Gy);
  assert.equal(decompressPubkey(Buffer.from("0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "hex"))[1], (1n << 256n) - (1n << 32n) - 977n - Gy);
  assert.throws(() => decompressPubkey(Buffer.from("0200" + "00".repeat(30) + "05", "hex")), /not on the curve/);
  assert.throws(() => decompressPubkey(Buffer.from("04" + "11".repeat(32), "hex")), /compressed/);
  for (const x of [5, 7, 9, 10]) assert.throws(() => decompressPubkey(Buffer.from("02" + x.toString(16).padStart(64, "0"), "hex")), /not on the curve/, `x=${x} has no y (checked with the Legendre symbol)`);
  assert.throws(() => decompressPubkey(Buffer.from("02" + "ff".repeat(32), "hex")), /out of range/);
});

test("strict DER (BIP66): accepts a canonical signature, rejects each malformation", () => {
  const ok = Buffer.from("3006020101020102", "hex"); assert.deepEqual(parseDerSignature(ok), { r: 1n, s: 2n });
  const bad = { "no sequence tag": "3106020101020102", "bad total length": "3005020101020102", "trailing byte": "300702010102010200",
    "negative r": "3006020180020102", "non-minimal r": "300702020001020102", "zero-length s": "3005020101020100", "wrong int tag": "3006030101020102" };
  for (const [why, h] of Object.entries(bad)) assert.throws(() => parseDerSignature(Buffer.from(h, "hex")), /DER/, why);
});

// ---- cross-implementation: transactions built and signed by an independent Python implementation
const values = PUZZLE_UTXOS.addresses[TARGET_ADDRESS].map((u) => u.value).join(",");
const fixture = JSON.parse(execFileSync("python3", [path.join(here, "fixtures", "make_signed_tx.py"), values], { maxBuffer: 1 << 26 }).toString());
const run = (name, extra = {}) => {
  const c = fixture.cases[name];
  return verifySpend({ rawHex: c.raw, reportedTxid: c.txid, utxos: fixture.utxos,
    expectOutputs: c.outputs.map((o) => ({ script: Buffer.from(o.script, "hex"), value: BigInt(o.value) })), minFeeRate: 69, maxFeeRate: 75, ...extra });
};
const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.name);
const has = (names, part) => names.some((n) => n.includes(part));
const ECDSA = "ECDSA signature VERIFIES", DER = "strict DER, SIGHASH_ALL, and low-S", PKH = "public key hashes to the hash160", OUTS = "outputs are exactly the expected", RATE = "fee rate", SPENDS = "spends exactly the supplied UTXOs";

test("a valid transaction signed by an independent implementation passes EVERY check", () => {
  const r = run("good");
  assert.deepEqual(failed(r), []); assert.equal(r.ok, true);
  assert.equal(r.tx.inputs.length, 6); assert.ok(r.feeRate >= 69 && r.feeRate < 70.6, `fee rate ${r.feeRate}`);
});

test("each way of getting it wrong is caught by exactly the check that should catch it", () => {
  const only = (name, part) => { const f = failed(run(name)); assert.deepEqual(f.map((n) => n.slice(0, 60)), [f.find((n) => n.includes(part)).slice(0, 60)], `${name}: failed ${JSON.stringify(f)}`); };
  only("high_s", DER);                 // a valid signature, but non-standard (relay policy would refuse it)
  only("wrong_key_input0", PKH);       // signed by a key that does not own the output
  only("tampered_amount", ECDSA);      // an amount changed after signing invalidates the signatures
  only("sig_bitflip", ECDSA);          // one flipped bit in one signature
  only("low_fee", RATE);               // would be refused by the pools
  only("huge_fee", RATE);              // a bug that burns the prize in fees
  // validly signed but pays an extra output nobody expected: the output-set check fires, every signature check stays green
  // (the bigger transaction at the same fee also lowers the fee rate, which is flagged too)
  const e = failed(run("extra_output")); assert.ok(has(e, OUTS)); assert.ok(!has(e, ECDSA) && !has(e, DER) && !has(e, PKH));
  const m = failed(run("missing_input")); assert.ok(has(m, SPENDS), "spending fewer UTXOs than supplied is flagged");
  const h = failed(run("hashtype_none")); assert.ok(has(h, DER) && has(h, ECDSA), "a non-ALL sighash type is flagged");
});

test("the failing input is named, not just 'something failed'", () => {
  const r = run("sig_bitflip"); const c = r.checks.find((x) => x.name.includes(ECDSA));
  assert.match(c.detail, /input\(s\) 2/);
});

test("garbage input never throws: it reports a failed check", () => {
  for (const raw of ["", "zz", "0200", "02000000" + "ff".repeat(20), "0200000001" + "00".repeat(40)]) {
    const r = verifySpend({ rawHex: raw, reportedTxid: "x", utxos: [] });
    assert.equal(r.ok, false); assert.equal(r.checks[0].ok, false);
  }
  const good = fixture.cases.good.raw;
  assert.throws(() => parseTx(good + "00"), /trailing/);
  assert.throws(() => parseTx(good.slice(0, 40)), /truncated/);
  assert.throws(() => parseTx("02000000" + "0001" + good.slice(8)), /segwit|truncated|trailing/);
});
