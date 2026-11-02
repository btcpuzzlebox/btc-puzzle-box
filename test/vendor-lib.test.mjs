import test from "node:test";
import assert from "node:assert";
import { PINNED, BUNDLES, ESBUILD_VERSION, listLockedPackages, checkInstalled, buildManifest, sameBundles, isBuildTool, sha256Hex } from "../scripts/vendor-lib.mjs";
import { VENDOR_FILES, CDN_SPECIFIERS } from "../app/src/claim-libs.js";

const lock = { lockfileVersion: 3, packages: {
  "": { name: "x" },
  "node_modules/@scure/btc-signer": { version: "1.3.0", integrity: "sha512-AAA" },
  "node_modules/@scure/base": { version: "1.1.5", integrity: "sha512-BBB" },
  "node_modules/nostr-tools": { version: "2.24.1", integrity: "sha512-CCC" },
  "node_modules/nostr-tools/node_modules/@noble/hashes": { version: "1.3.0", integrity: "sha512-DDD" },
  "node_modules/esbuild": { version: "0.25.0", integrity: "sha512-EEE" },
  "node_modules/@esbuild/linux-x64": { version: "0.25.0", integrity: "sha512-FFF" },
} };

test("lockfile parsing: names from nested paths, sorted, root ignored", () => {
  const p = listLockedPackages(lock);
  assert.equal(p.length, 6); assert.ok(p.some((x) => x.name === "@noble/hashes" && x.version === "1.3.0"));
  assert.deepEqual(p.map((x) => x.path), [...p.map((x) => x.path)].sort());
});

test("checkInstalled demands the EXACT pinned versions and an integrity hash for everything shipped", () => {
  assert.deepEqual(checkInstalled(listLockedPackages(lock)), []);
  const wrong = structuredClone(lock); wrong.packages["node_modules/nostr-tools"].version = "2.24.2";
  assert.match(checkInstalled(listLockedPackages(wrong)).join(), /nostr-tools resolved to 2\.24\.2, expected exactly 2\.24\.1/);
  const missing = structuredClone(lock); delete missing.packages["node_modules/@scure/base"];
  assert.match(checkInstalled(listLockedPackages(missing)).join(), /@scure\/base is not installed/);
  const noIntegrity = structuredClone(lock); delete noIntegrity.packages["node_modules/nostr-tools/node_modules/@noble/hashes"].integrity;
  assert.match(checkInstalled(listLockedPackages(noIntegrity)).join(), /@noble\/hashes@1\.3\.0 has no integrity hash/);
});

test("manifest: build tooling excluded, bundles sorted, same inputs -> identical bytes", () => {
  const bundles = { "nostr-tools.js": { sha256: "b".repeat(64), bytes: 2 }, "btc-signer.js": { sha256: "a".repeat(64), bytes: 1 } };
  const args = { packages: listLockedPackages(lock), bundles, esbuildVersion: ESBUILD_VERSION, node: "v24", now: "2026-01-01T00:00:00Z" };
  const m = buildManifest(args);
  assert.ok(!m.packages.some((p) => isBuildTool(p.name)), "esbuild is not part of any bundle");
  assert.deepEqual(Object.keys(m.bundles), ["btc-signer.js", "nostr-tools.js"]);
  assert.equal(JSON.stringify(m), JSON.stringify(buildManifest(args)));
  assert.deepEqual(m.pinned, PINNED);
});

test("--check comparison: ignores timestamps, flags any changed byte", () => {
  const a = { bundles: { "x.js": { sha256: "a".repeat(64) } } };
  assert.equal(sameBundles(a, { generated: "later", bundles: { "x.js": { sha256: "a".repeat(64) } } }).ok, true);
  const bad = sameBundles(a, { bundles: { "x.js": { sha256: "b".repeat(64) } } }); assert.equal(bad.ok, false); assert.match(bad.diff[0], /x\.js/);
  assert.equal(sameBundles(a, { bundles: {} }).ok, false);
});

test("the vendoring script and the loader agree: file names, and pinned versions == CDN fallback versions", () => {
  assert.deepEqual(BUNDLES.map((b) => b.file).sort(), Object.values(VENDOR_FILES).sort());
  for (const spec of Object.values(CDN_SPECIFIERS)) {
    const m = /^https:\/\/esm\.sh\/(.+)@([0-9.]+)$/.exec(spec); assert.ok(m, spec);
    assert.equal(PINNED[m[1]], m[2], `${m[1]} pinned for vendoring and for the CDN fallback must be the same version`);
  }
  assert.equal(sha256Hex(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
