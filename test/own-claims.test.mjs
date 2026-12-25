// app/src/own-claims.js: the puzzles this app has a claim of, so that the solved watch keeps quiet about them.
import test from "node:test";
import assert from "node:assert";
import { createOwnClaims } from "../app/src/own-claims.js";

test("add and has", () => {
  const own = createOwnClaims({});
  assert.equal(own.has(71), false);
  own.add(71); own.add(71);
  assert.equal(own.has(71), true);
  assert.equal(own.has(66), false);
  for (const bad of [undefined, null, "66", 6.5]) own.add(bad);
  assert.equal(own.has("66"), false);
});

test("load() adds the main process's puzzles to those the page added", async () => {
  const own = createOwnClaims({ api: { claimOurs: async () => [66, 135, "7", null] } });
  own.add(71);
  await own.load();
  assert.deepEqual([66, 71, 135, 7].map(own.has), [true, true, true, false]);
});

test("load() survives a failing or missing api, and says so", async () => {
  for (const api of [{ claimOurs: async () => { throw new Error("no handler"); } }, {}, null, undefined]) {
    const logs = [], own = createOwnClaims({ api, log: (l) => logs.push(l) });
    own.add(71);
    await assert.doesNotReject(own.load());
    assert.equal(own.has(71), true);
    assert.equal(logs.length, 1);
  }
});
