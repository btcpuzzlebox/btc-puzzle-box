// The claim key's private part sealed at rest (Windows: DPAPI through Electron's safeStorage). Here a fake sealer
// stands in for DPAPI; scripts/claim-key.mjs and electron/claim-key-backup.js do the rest exactly as in the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import * as ck from "../scripts/claim-key.mjs";
const { saveKeyCopy, restoreKey, backupState } = createRequire(import.meta.url)("../electron/claim-key-backup.js");

const fake = { seal: (t) => "SEALED:" + Buffer.from(t).toString("base64"), open: (b) => { if (!b.startsWith("SEALED:")) throw new Error("not mine"); return Buffer.from(b.slice(7), "base64").toString(); } };
const io = { parse: ck.parseKey, text: ck.keyText };
const posix = process.platform !== "win32";   // Windows has no 0600 (the mode bits read back as 0666)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kp-seal-"));

test("with a sealer, a new key is written sealed: no nsec in the file, and it opens again", async () => {
  ck.setKeySealer(fake);
  try {
    const d = tmp(); const r = await ck.ensureKey(d);
    const text = fs.readFileSync(r.file, "utf8"), j = JSON.parse(text);
    assert.equal(j.nsec, undefined); assert.match(j.nsecSealed, /^SEALED:/); assert.doesNotMatch(text, /nsec1/);
    const k = ck.parseKey(text); assert.match(k.nsec, /^nsec1/); assert.equal(k.npub, r.npub);
    assert.equal(await ck.selfTest(k.npub, k.nsec), true);
    assert.equal((await ck.ensureKey(d)).npub, r.npub, "the same key on the next start");
  } finally { ck.setKeySealer(null); }
});

test("a plain key from before sealing is sealed in place, same key", async () => {
  const d = tmp(); const r = await ck.ensureKey(d);   // no sealer: plain
  assert.match(fs.readFileSync(r.file, "utf8"), /"nsec": "nsec1/);
  ck.setKeySealer(fake);
  try {
    const again = await ck.ensureKey(d);
    assert.equal(again.npub, r.npub); assert.equal(again.created, false);
    assert.ok(ck.isSealed(fs.readFileSync(r.file, "utf8")));
  } finally { ck.setKeySealer(null); }
});

test("a sealed key that does not open here is left alone, never set aside or replaced", async () => {
  const d = tmp(); ck.setKeySealer(fake);
  let file; try { file = (await ck.ensureKey(d)).file; } finally { ck.setKeySealer(null); }
  const before = fs.readFileSync(file, "utf8");
  await assert.rejects(ck.ensureKey(d), /could not be opened/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(fs.readdirSync(d).filter((n) => /damaged/.test(n)), []);
});

test("the saved copy is plain (opens on another computer); a restored copy is sealed again", async () => {
  ck.setKeySealer(fake);
  try {
    const d = tmp(), out = tmp(); const r = await ck.ensureKey(d);
    const rec = saveKeyCopy({ keyFile: r.file, dest: path.join(out, "copy.json"), ...io });
    const copy = fs.readFileSync(rec.savedTo, "utf8");
    assert.match(JSON.parse(copy).nsec, /^nsec1/); assert.equal(JSON.parse(copy).nsecSealed, undefined);
    assert.equal(backupState(r.file, io).npub, r.npub);
    // a second install restores that copy: its file is sealed, and holds the same key
    const d2 = tmp(); const r2 = await ck.ensureKey(d2);
    const res = await restoreKey({ keyFile: r2.file, source: rec.savedTo, verify: ck.selfTest, ...io });
    assert.equal(res.npub, r.npub);
    const restored = fs.readFileSync(r2.file, "utf8");
    assert.ok(ck.isSealed(restored)); assert.equal(ck.parseKey(restored).npub, r.npub);
  } finally { ck.setKeySealer(null); }
});

// ---- Linux: the keyring sealer (electron/key-sealer.js) is checked by opening the seal again before it replaces the plain key
const { makeSealer } = createRequire(import.meta.url)("../electron/key-sealer.js");
const keyring = () => makeSealer({ platform: "linux", safeStorage: {
  isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (t) => Buffer.from("K:" + t), decryptString: (b) => b.toString().slice(2) } });

test("a Linux keyring sealer seals an existing plain key in place, same key", async () => {
  const d = tmp(); const r = await ck.ensureKey(d);   // plain
  assert.match(fs.readFileSync(r.file, "utf8"), /"nsec": "nsec1/);
  ck.setKeySealer(keyring());
  try {
    const again = await ck.ensureKey(d);
    assert.equal(again.npub, r.npub); assert.equal(again.created, false);
    const text = fs.readFileSync(r.file, "utf8");
    assert.ok(ck.isSealed(text)); assert.doesNotMatch(text, /nsec1/); assert.equal(ck.parseKey(text).npub, r.npub);
    if (posix) assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  } finally { ck.setKeySealer(null); }
});

test("a seal that does not open again leaves the key plain", async () => {
  const d = tmp(); const r = await ck.ensureKey(d);
  const bad = { seal: (t) => "X" + t, open: () => "something else" };
  ck.setKeySealer(bad);
  const err = console.error; console.error = () => {};
  try {
    const again = await ck.ensureKey(d);
    assert.equal(again.npub, r.npub);
    const text = fs.readFileSync(r.file, "utf8");
    assert.equal(ck.isSealed(text), false); assert.match(JSON.parse(text).nsec, /^nsec1/);
    assert.match(ck.keyText({ npub: "npub1x", nsec: "nsec1x" }), /nsec1x/, "keyText falls back to plain too");
  } finally { console.error = err; ck.setKeySealer(null); }
});

test("with a keyring sealer a new key ends sealed, and a saved copy is still unsealed", async () => {
  ck.setKeySealer(keyring());
  try {
    const d = tmp(), out = tmp(); const r = await ck.ensureKey(d);
    assert.ok(ck.isSealed(fs.readFileSync(r.file, "utf8")));
    const rec = saveKeyCopy({ keyFile: r.file, dest: path.join(out, "copy.json"), ...io });
    const copy = JSON.parse(fs.readFileSync(rec.savedTo, "utf8"));
    assert.match(copy.nsec, /^nsec1/); assert.equal(copy.nsecSealed, undefined);
  } finally { ck.setKeySealer(null); }
});

test("from a terminal a sealed key does not open, the error points to the saved copy, and check opens that copy", async () => {
  const d = tmp(); ck.setKeySealer(fake);
  let file, copy;
  try {
    file = (await ck.ensureKey(d)).file;
    copy = path.join(tmp(), "copy.json");
    fs.writeFileSync(copy, ck.keyText(ck.parseKey(fs.readFileSync(file, "utf8")), { seal: false }), { mode: 0o600 });
  } finally { ck.setKeySealer(null); }
  assert.throws(() => ck.parseKey(fs.readFileSync(file, "utf8")), /saved copy/);
  const out = [];
  assert.equal(await ck.cmdCheck((l) => out.push(l), { file: copy }), true);
  assert.match(out.join("\n"), /works/);
});

// ---- Windows: the claim key moved from main.js's inline DPAPI sealer to the shared one (electron/key-sealer.js). The
// sealed format is the same, so a key sealed by the old inline sealer opens with the new one, same key.
const winSafeStorage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => { throw new Error("Linux only"); },
  encryptString: (t) => Buffer.from("DPAPI:" + t), decryptString: (b) => { const t = b.toString(); if (!t.startsWith("DPAPI:")) throw new Error("not this account"); return t.slice(6); } };
const oldInline = { seal: (t) => winSafeStorage.encryptString(t).toString("base64"), open: (b) => winSafeStorage.decryptString(Buffer.from(b, "base64")) };

test("Windows: a claim key sealed by the old inline sealer opens with the shared DPAPI sealer, same key", async () => {
  const d = tmp();
  ck.setKeySealer(oldInline);
  let r; try { r = await ck.ensureKey(d); } finally { ck.setKeySealer(null); }
  const before = fs.readFileSync(r.file, "utf8");
  assert.ok(ck.isSealed(before)); assert.doesNotMatch(before, /nsec1/);
  const sealer = makeSealer({ platform: "win32", safeStorage: winSafeStorage });
  assert.equal(sealer.backend, "dpapi");
  ck.setKeySealer(sealer);
  try {
    const again = await ck.ensureKey(d);
    assert.equal(again.npub, r.npub); assert.equal(again.created, false);
    assert.equal(fs.readFileSync(r.file, "utf8"), before, "nothing rewritten");
    assert.equal(await ck.selfTest(again.npub, ck.parseKey(before).nsec), true);
  } finally { ck.setKeySealer(null); }
});
