// The higher-fee versions, built by the production code with the real vendored libraries and checked independently.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { addressToScript, parseTx, verifySpend } from "../scripts/tx-verify.mjs";
import { randomScalar, syntheticUtxos } from "../scripts/rehearsal-lib.mjs";

const vendored = fs.existsSync(new URL("../app/vendor/MANIFEST.json", import.meta.url));
const skip = !vendored && "run npm run vendor:claim first";
const DEST = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

test("standard and ladder versions are replaceable, spend the same outpoints and pay the same address; Shield is not replaceable", { skip }, async () => {
  const { buildSignedTx, buildShieldTx, buildLadder, estimateClaimVbytes, RBF_SEQUENCE } = await import("../app/src/prize-claim.js");
  const priv = randomScalar(), utxos = syntheticUtxos([600_000_000, 100_000_000], priv);
  const std = buildSignedTx({ privBigInt: priv, userAddress: DEST, utxos, feeRateSatPerVb: 100, sequence: RBF_SEQUENCE });
  const ladder = buildLadder({ privBigInt: priv, userAddress: DEST, utxos, rates: [200, 400] });
  assert.equal(ladder.length, 2);
  const outpoints = (h) => parseTx(h).inputs.map((i) => `${i.txid}:${i.vout}`);
  for (const [v, rate] of [[std, 100], [ladder[0], 200], [ladder[1], 400]]) {
    assert.ok(parseTx(v.hex).inputs.every((i) => i.sequence === 0xfffffffd));
    assert.deepEqual(outpoints(v.hex), outpoints(std.hex));
    assert.equal(v.fee, rate * Number(estimateClaimVbytes(2, 1)));
    const r = verifySpend({ rawHex: v.hex, reportedTxid: v.txid, utxos, expectOutputs: [{ script: addressToScript(DEST), value: BigInt(700_000_000 - v.fee) }], minFeeRate: rate - 1, maxFeeRate: rate * 1.05 + 3 });
    assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
  }
  const shield = buildShieldTx({ privBigInt: priv, userAddress: DEST, utxos, shieldAddress: DEST, shieldFeerateSatPerVb: 10 });
  assert.ok(parseTx(shield.hex).inputs.every((i) => i.sequence === 0xffffffff));
});

test("a rate that cannot be built is dropped, not thrown; with no sequence the standard builder is unchanged", { skip }, async () => {
  const { buildSignedTx, buildLadder } = await import("../app/src/prize-claim.js");
  const priv = randomScalar(), utxos = syntheticUtxos([100_000_000], priv), logged = [];
  const ladder = buildLadder({ privBigInt: priv, userAddress: DEST, utxos, rates: [200, 9000], log: (l) => logged.push(l) });
  assert.deepEqual(ladder.map((v) => v.feeRateSatPerVb), [200]);
  assert.equal(logged.length, 1);
  const plain = buildSignedTx({ privBigInt: priv, userAddress: DEST, utxos, feeRateSatPerVb: 100 });
  assert.ok(parseTx(plain.hex).inputs.every((i) => i.sequence === 0xffffffff));
  assert.equal(plain.hex, buildSignedTx({ privBigInt: priv, userAddress: DEST, utxos, feeRateSatPerVb: 100, sequence: undefined }).hex);
});
