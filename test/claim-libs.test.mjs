// The loader policy, exercised with fake bundles (the real libraries are not needed to test the POLICY).
import test from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { createClaimLibs, VENDOR_FILES, CDN_SPECIFIERS, claimLibs, defaultSha256Hex } from "../app/src/claim-libs.js";

const FAKE = {
  "btc-signer.js": "export class Transaction {}",
  "scure-base.js": 'export const hex = { encode: () => "", decode: () => new Uint8Array() };',
  "nostr-tools.js": "export const generateSecretKey = () => 1; export const nip19 = { decode() {} }; export const nip59 = { wrapEvent() {} };",
};
const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const manifestFor = (files) => ({ pinned: { "nostr-tools": "2.24.1" }, bundles: Object.fromEntries(Object.entries(files).map(([f, t]) => [f, { sha256: sha(enc(t)) }])) });
const viaDataUrl = (bytes) => import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64"));

function rig({ files = FAKE, manifest, manifestBytes, deadlineMs = 2000, failManifest = false, importModule } = {}) {
  const served = new Map(Object.entries(files).map(([f, t]) => [f, enc(t)]));
  if (manifestBytes !== undefined) served.set("MANIFEST.json", manifestBytes);
  else if (manifest !== undefined) served.set("MANIFEST.json", enc(JSON.stringify(manifest)));
  const r = { cdnCalls: [], imported: [], fetched: [], failManifest };
  r.libs = createClaimLibs({
    vendorUrl: "http://127.0.0.1:1/vendor/", deadlineMs,
    fetchBytes: async (url) => {
      const name = url.split("/").pop(); r.fetched.push(name);
      if (name === "MANIFEST.json" && r.failManifest) throw new Error("socket hang up");
      return served.get(name) ?? null;
    },
    sha256Hex: async (b) => sha(b),
    importModule: importModule || (async (bytes) => { r.imported.push(bytes); return viaDataUrl(bytes); }),
    importCdn: async (spec) => { r.cdnCalls.push(spec); const f = Object.entries(CDN_SPECIFIERS).find(([, v]) => v === spec)[0]; return viaDataUrl(enc(FAKE[VENDOR_FILES[f]])); },
  });
  return r;
}

test("not vendored: the pinned CDN is used exactly as before, and the preflight does not touch it", async () => {
  const r = rig();
  assert.deepEqual(await r.libs.preflight(), { mode: "cdn", ok: true, problems: [] });
  assert.deepEqual(r.cdnCalls, [], "preflight must not contact a CDN");
  const { btc, hex } = await r.libs.loadBtcSigner();
  assert.equal(typeof btc.Transaction, "function"); assert.equal(typeof hex.encode, "function");
  assert.deepEqual(r.cdnCalls.sort(), [CDN_SPECIFIERS.base, CDN_SPECIFIERS.btc].sort());
  assert.equal(CDN_SPECIFIERS.nostr, "https://esm.sh/nostr-tools@2.24.1", "specifier byte-identical to the one the code used before");
});

test("vendored and intact: only the verified bytes are executed, the CDN is never touched", async () => {
  const r = rig({ manifest: manifestFor(FAKE) });
  const pre = await r.libs.preflight();
  assert.equal(pre.mode, "vendored"); assert.equal(pre.ok, true); assert.equal(pre.versions["nostr-tools"], "2.24.1");
  const { btc } = await r.libs.loadBtcSigner(); assert.equal(typeof btc.Transaction, "function");
  assert.equal(typeof (await r.libs.loadNostrTools()).nip59.wrapEvent, "function");
  assert.deepEqual(r.cdnCalls, []);
  for (const bytes of r.imported) assert.ok(Object.values(manifestFor(FAKE).bundles).some((b) => b.sha256 === sha(bytes)), "executed bytes == hashed bytes");
});

test("vendored but a bundle was altered: refused, and NO fallback to the CDN", async () => {
  const tampered = { ...FAKE, "btc-signer.js": FAKE["btc-signer.js"] + "\n/* exfiltrate */" };
  const r = rig({ files: tampered, manifest: manifestFor(FAKE) });
  await assert.rejects(r.libs.loadBtcSigner(), /btc-signer\.js does not match MANIFEST\.json/);
  assert.deepEqual(r.cdnCalls, []); assert.deepEqual(r.imported.map((b) => new TextDecoder().decode(b)).filter((t) => t.includes("exfiltrate")), [], "the altered bytes were never executed");
  const pre = await rig({ files: tampered, manifest: manifestFor(FAKE) }).libs.preflight();
  assert.equal(pre.mode, "broken"); assert.match(pre.problems.join(" "), /btc-signer\.js/);
});

test("vendored but a file is missing: refused, no CDN fallback", async () => {
  const { "nostr-tools.js": _gone, ...files } = FAKE;
  const r = rig({ files, manifest: manifestFor(FAKE) });
  await assert.rejects(r.libs.loadNostrTools(), /missing although MANIFEST\.json exists; refusing to fall back/);
  assert.deepEqual(r.cdnCalls, []);
});

test("a damaged or incomplete manifest is an error, never mistaken for 'not vendored'", async () => {
  for (const mb of [enc("{not json"), enc("{}"), enc(JSON.stringify({ bundles: { "btc-signer.js": { sha256: "zz" } } })),
    enc(JSON.stringify({ bundles: { "btc-signer.js": { sha256: sha(enc("x")) } } }))]) {
    const r = rig({ manifestBytes: mb });
    await assert.rejects(r.libs.loadBtcSigner(), /vendored libraries:/);
    assert.equal((await r.libs.preflight()).mode, "broken"); assert.deepEqual(r.cdnCalls, []);
  }
});

test("a build that lacks something the claim code calls is caught at load time, naming it", async () => {
  const files = { ...FAKE, "nostr-tools.js": "export const generateSecretKey = () => 1; export const nip19 = { decode() {} };" };
  const r = rig({ files, manifest: manifestFor(files) });
  await assert.rejects(r.libs.loadNostrTools(), /nip59\.wrapEvent/);
  const pre = await r.libs.preflight(); assert.equal(pre.mode, "broken"); assert.match(pre.problems.join(), /nip59\.wrapEvent/);
});

test("a hanging load hits the deadline, and the next attempt can still succeed (no permanently cached failure)", async () => {
  let hang = true;
  const r = rig({ manifest: manifestFor(FAKE), deadlineMs: 60, importModule: (bytes) => (hang ? new Promise(() => {}) : viaDataUrl(bytes)) });
  await assert.rejects(r.libs.loadNostrTools(), /no response after/);
  hang = false;
  assert.equal(typeof (await r.libs.loadNostrTools()).nip19.decode, "function");
});

test("a failure to READ the manifest is an error (not 'absent'), and a later retry works", async () => {
  const r = rig({ manifest: manifestFor(FAKE), failManifest: true });
  await assert.rejects(r.libs.loadBtcSigner(), /cannot read the vendored-libraries manifest/);
  assert.equal((await r.libs.preflight()).mode, "broken"); assert.deepEqual(r.cdnCalls, []);
  r.failManifest = false;
  assert.equal(typeof (await r.libs.loadBtcSigner()).btc.Transaction, "function");
});

test("the real default instance, run from Node, reads app/vendor from disk when it exists, else reports 'not vendored'; never the network", async () => {
  const { existsSync } = await import("node:fs");
  const vendored = existsSync(new URL("../app/vendor/MANIFEST.json", import.meta.url));
  const r = await claimLibs.preflight();
  if (vendored) { assert.equal(r.mode, "vendored", JSON.stringify(r)); assert.equal(r.ok, true); }
  else assert.deepEqual(r, { mode: "cdn", ok: true, problems: [] });
});

test("the browser's default hasher (crypto.subtle) agrees with Node's SHA-256, incl. non-ASCII bytes", async () => {
  for (const b of [enc("abc"), enc(""), enc("h\u00e9llo \u2713"), new Uint8Array([0, 255, 128, 1])]) assert.equal(await defaultSha256Hex(b), sha(b));
});
