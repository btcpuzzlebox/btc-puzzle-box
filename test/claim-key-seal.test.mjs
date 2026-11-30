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
