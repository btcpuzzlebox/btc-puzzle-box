// The backup copy's payload with higher-fee versions (app/src/claim-relay.js).
import test from "node:test";
import assert from "node:assert";
import { buildClaimPayload, PAYLOAD_VERSION, LADDER_PAYLOAD_MAX_CHARS } from "../app/src/claim-relay.js";

const std = { txid: "a".repeat(64), hex: "aa", fee: 1 };
const v = { txid: "b".repeat(64), hex: "bb", fee: 2, feeRateSatPerVb: 200, userAmount: 5 };

test("an optional ladder field, payload version still 1; without versions there is no field", () => {
  const p = buildClaimPayload({ standard: std, ladder: [v], tier1: { attempted: false } });
  assert.equal(PAYLOAD_VERSION, 1); assert.equal(p.v, 1);
  assert.deepEqual(p.variants.ladder, [{ txid: v.txid, hex: "bb", feeSats: 2, feeRateSatPerVb: 200 }]);
  assert.ok(!("ladder" in buildClaimPayload({ standard: std }).variants));
  assert.ok(!("ladder" in buildClaimPayload({ standard: std, ladder: [] }).variants));
});

test("a claim too large to carry the versions still gets its backup copy, without them", () => {
  const p = buildClaimPayload({ standard: std, ladder: [{ ...v, hex: "bb".repeat(LADDER_PAYLOAD_MAX_CHARS) }] });
  assert.ok(!("ladder" in p.variants));
  assert.equal(p.variants.standard.hex, "aa");
});
