// Restoring a saved claim key (electron/claim-key-backup.js restoreKey) and reading the backup copies of claims sent to
// it (scripts/claim-key.mjs readCopies / copiesReport), with a fake relay: no network.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ensureKey, selfTest, readCopies, copiesReport } from "../scripts/claim-key.mjs";
import { giftWrapClaim, buildClaimPayload } from "../app/src/claim-relay.js";
import { loadNostrTools } from "../app/src/claim-libs.js";

const require = createRequire(import.meta.url);
const { restoreKey, backupState, saveKeyCopy } = require("../electron/claim-key-backup.js");
const posix = process.platform !== "win32";   // Windows has no 0600 (the mode bits read back as 0666)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kp-copies-"));

test("restore: a working saved key replaces the current one, which is kept; the copy counts as saved", async () => {
  const d = tmp();
  const a = await ensureKey(path.join(d, "a")), b = await ensureKey(path.join(d, "install"));   // a: the saved key; b: the new install's own
  const usb = path.join(d, "usb"); fs.mkdirSync(usb);
  const saved = saveKeyCopy({ keyFile: a.file, dest: path.join(usb, "saved.json") }).savedTo;
  const r = await restoreKey({ keyFile: b.file, source: saved, verify: selfTest, now: () => new Date("2026-11-30T12:00:00Z") });
  assert.equal(r.npub, a.npub); assert.equal(r.same, false);
  assert.match(r.replaced, /claim-key\.json\.replaced-2026-11-30T12-00-00-000Z$/);
  assert.equal(JSON.parse(fs.readFileSync(r.replaced, "utf8")).npub, b.npub, "the previous key is kept, not deleted");
  assert.ok(fs.readFileSync(b.file).equals(fs.readFileSync(saved)), "the restored key is the saved file, byte for byte");
  if (posix) assert.equal(fs.statSync(b.file).mode & 0o777, 0o600);
  assert.deepEqual(backupState(b.file), { npub: a.npub, at: "2026-11-30T12:00:00.000Z", savedTo: saved });
  assert.equal((await ensureKey(path.join(d, "install"))).npub, a.npub, "the app's next start uses the restored key");
  // the same key again: nothing changes
  const again = await restoreKey({ keyFile: b.file, source: saved, verify: selfTest });
  assert.equal(again.same, true); assert.equal(again.replaced, null);
  assert.equal(fs.readdirSync(path.dirname(b.file)).filter((f) => f.includes(".replaced-")).length, 1);
});

test("restore refuses what is not a working key pair, and changes nothing", async () => {
  const d = tmp();
  const b = await ensureKey(path.join(d, "install")), before = fs.readFileSync(b.file);
  const write = (name, v) => { const f = path.join(d, name); fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)); return f; };
  const cases = [
    [write("junk.json", "not json"), /not a claim key file/],
    [write("half.json", { npub: b.npub }), /not a claim key file/],
    [write("bad.json", { npub: "npub1" + "q".repeat(58), nsec: "nsec1" + "q".repeat(58) }), /does not work/],
    [path.join(d, "missing.json"), /not a claim key file \(ENOENT\)/],
    [b.file, /already uses/],
    ["", /no file chosen/],
  ];
  for (const [src, re] of cases) await assert.rejects(restoreKey({ keyFile: b.file, source: src, verify: selfTest }), re, src);
  // a mismatched pair (npub of one key, nsec of another) fails the self-test
  const a = JSON.parse(fs.readFileSync((await ensureKey(path.join(d, "a"))).file, "utf8"));
  const mixed = write("mixed.json", { npub: b.npub, nsec: a.nsec });
  await assert.rejects(restoreKey({ keyFile: b.file, source: mixed, verify: selfTest }), /does not work/);
  assert.ok(fs.readFileSync(b.file).equals(before), "the install's key is untouched");
  assert.equal(fs.readdirSync(path.dirname(b.file)).filter((f) => f.includes(".replaced-")).length, 0);
  // restoring an old key from the key's own folder works, but is not counted as a copy elsewhere
  const old = path.join(path.dirname(b.file), "claim-key.json.replaced-x"); fs.copyFileSync(path.join(d, "a", "claim-key.json"), old);
  const r = await restoreKey({ keyFile: b.file, source: old, verify: selfTest });
  assert.equal(r.npub, a.npub); assert.equal(backupState(b.file), null);
});

// a relay that answers a REQ with the given events, then EOSE
const fakeWs = (byUrl, asked = []) => class {
  constructor(url) {
    this.url = url;
    if (byUrl[url] === "refuse") throw new Error("refused");
    setTimeout(() => (byUrl[url] === "fail" ? this.onerror?.() : this.onopen?.()), 1);
  }
  send(m) {
    const [type, , filter] = JSON.parse(m); asked.push([this.url, type, filter]);
    for (const ev of byUrl[this.url] || []) setTimeout(() => this.onmessage?.({ data: JSON.stringify(["EVENT", "claims", ev]) }), 1);
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(["EOSE", "claims"]) }), 5);
  }
  close() {}
};

test("read copies: opened with the key, rehearsals marked, foreign wraps unreadable, one entry per copy across relays", async () => {
  const d = tmp();
  const me = await ensureKey(path.join(d, "me")), other = await ensureKey(path.join(d, "other"));
  const hexOf = async (npub) => (await loadNostrTools()).nip19.decode(npub).data;
  const claim = await giftWrapClaim(buildClaimPayload({ context: { puzzle: 71, target: "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU", userAddress: "bc1qexample", ts: 1764500000 },
    standard: { txid: "ab".repeat(32), hex: "0200aa", fee: 500 }, tier1: { attempted: true, ok: false, error: "timeout" } }), { recipientHex: await hexOf(me.npub) });
  const drill = await giftWrapClaim({ ...buildClaimPayload({ context: { puzzle: 71, ts: 1764400000 } }), rehearsal: true }, { recipientHex: await hexOf(me.npub) });
  const foreign = await giftWrapClaim(buildClaimPayload({ context: { puzzle: 72 } }), { recipientHex: await hexOf(other.npub) });
  const asked = [], status = {};
  const relays = ["wss://r1.example", "wss://r2.example", "wss://down.example", "wss://refuse.example"];
  const copies = await readCopies({ file: me.file, relays, timeoutMs: 2000, WebSocketImpl: fakeWs({ "wss://r1.example": [claim, foreign], "wss://r2.example": [claim, drill], "wss://down.example": "fail", "wss://refuse.example": "refuse" }, asked),
    onRelay: (u, s) => { status[u] = s; } });
  assert.deepEqual(status, { "wss://r1.example": "ok", "wss://r2.example": "ok", "wss://down.example": "connection failed", "wss://refuse.example": "refused" });
  const pub = JSON.parse(fs.readFileSync(me.file, "utf8")).pubkeyHex;
  assert.ok(asked.every(([, type, f]) => type === "REQ" && f.kinds[0] === 1059 && f["#p"][0] === pub), "only gift wraps for this key are asked for");
  assert.equal(copies.length, 3, "the claim seen on two relays is one copy");
  const [c0, c1, c2] = copies;
  assert.equal(c0.readable, true); assert.equal(c0.rehearsal, false); assert.equal(c0.puzzle, 71); assert.equal(c0.variants.standard.txid, "ab".repeat(32));
  assert.equal(c1.rehearsal, true, "newest first: the claim, then the drill");
  assert.equal(c2.readable, false);
  const rep = copiesReport(copies, { npub: me.npub, relays });
  assert.match(rep, /puzzle 71, target 1PWo3J.*pays bc1qexample, sent 2025-11-30T10:53:20\.000Z/); assert.match(rep, /standard: txid abab/); assert.match(rep, /REHEARSAL/);
  assert.match(rep, /not readable with this key/); assert.match(rep, /only PRIVATELY/);
  assert.ok(!rep.includes("nsec"), "the report never holds the private key");
  assert.match(copiesReport([], { npub: me.npub, relays }), /No copies found/);
  await assert.rejects(readCopies({ file: me.file, relays, WebSocketImpl: null }), /no WebSocket/);
});

test("the app: restore and read are trusted-sender IPC calls and tray items; the report opens only from its folder", () => {
  const main = fs.readFileSync(new URL("../electron/main.js", import.meta.url), "utf8"), pre = fs.readFileSync(new URL("../electron/preload.js", import.meta.url), "utf8");
  for (const ch of ["app:restore-claim-key", "app:read-claim-copies", "app:open-copies-report"]) {
    const i = main.indexOf(`ipcMain.handle('${ch}'`); assert.ok(i > 0, ch);
    assert.match(main.slice(i, i + 300), /untrusted sender/, ch);
    assert.ok(pre.includes(`'${ch}'`), ch);
  }
  assert.match(main, /path\.dirname\(path\.resolve\(file\)\) !== copiesDir\(\)/);
  assert.match(main, /if \(status\.phase === 'searching'\) throw new Error\('Stop the search first/);
  assert.match(main, /label: 'Restore a saved claim key…'/); assert.match(main, /label: 'Check for backup copies/);
});

test("page: Check for backup copies shows the summary and the report; Restore shows why it was refused", async () => {
  const { initClaimSetup } = await import("../app/src/claim-setup.js");
  const els = {}; const el = (id) => (els[id] ??= { id, hidden: true, disabled: false, textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; }, classList: { toggle() {}, add() {}, remove() {} } });
  globalThis.document = { getElementById: el };
  const m = new Map(), storage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
  const opened = []; let restore = null;
  const bridge = { saveClaimKey: async () => null, readClaimCopies: async () => ({ summary: "1 prize claim copy (puzzle 71), 0 rehearsals (2 of 2 relays answered).", claims: 1, reportFile: "/x/claim-copies/r.txt" }),
    openCopiesReport: async (f) => opened.push(f), restoreClaimKey: async () => { if (restore instanceof Error) throw restore; return restore; } };
  const NPUB = "npub18zd53elwcxcjr4jenfh3utf893h93mmdsspluqarw7mwxvlttgsskdezrh";
  await initClaimSetup({ storage, bridge, fetchFn: async () => ({ ok: true, json: async () => ({ claimNpub: NPUB, claimKeyFile: "/k/claim-key.json" }) }) });
  assert.equal(els["ckey-tools"].hidden, false);
  await els["ckey-read"].handlers.click();
  assert.match(els["ckey-tools-msg"].textContent, /1 prize claim copy \(puzzle 71\)/); assert.equal(els["ckey-report"].hidden, false);
  els["ckey-report"].handlers.click(); assert.deepEqual(opened, ["/x/claim-copies/r.txt"]);
  restore = new Error("Error invoking remote method 'app:restore-claim-key': Error: Stop the search first: a running search sends its backup copy to the current key.");
  await els["ckey-restore"].handlers.click();
  assert.equal(els["ckey-tools-msg"].textContent, "Not restored: Stop the search first: a running search sends its backup copy to the current key.");
  restore = { npub: NPUB, same: true, copy: { at: "2026-11-30T12:00:00.000Z", savedTo: "/media/usb/k.json" } };
  await els["ckey-restore"].handlers.click();
  assert.match(els["ckey-tools-msg"].textContent, /nothing to change/); assert.match(els["ckey-copy"].textContent, /saved 2026-11-30 to \/media\/usb\/k\.json/);
  delete globalThis.document;
});

test("claim key files: a torn key file is set aside (never deleted) and a new key made; a new key is never torn", async () => {
  const d = tmp(), dir = path.join(d, "k");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "claim-key.json"), '{"npub":"npub1');   // torn by a power cut (older versions)
  const r = await ensureKey(dir);
  assert.equal(r.created, true); assert.ok(r.damaged && fs.readFileSync(r.damaged, "utf8") === '{"npub":"npub1', "kept, not deleted");
  assert.equal(JSON.parse(fs.readFileSync(r.file, "utf8")).npub, r.npub);
  if (posix) assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp")), [], "no temp file left");
  const again = await ensureKey(dir);
  assert.equal(again.npub, r.npub); assert.equal(again.created, false); assert.equal(again.damaged, null);
});

test("restore never leaves the install without a key file: copy aside first, then one atomic rename", async () => {
  const d = tmp();
  const a = await ensureKey(path.join(d, "a")), b = await ensureKey(path.join(d, "install"));
  const bBefore = fs.readFileSync(b.file);
  // a crash at the final rename: the install still has its own key, and the copy aside exists
  const renameSync = fs.renameSync;
  fs.renameSync = (from, to) => { if (to === b.file) throw new Error("power cut"); return renameSync(from, to); };
  try { await assert.rejects(restoreKey({ keyFile: b.file, source: a.file, verify: selfTest }), /power cut/); }
  finally { fs.renameSync = renameSync; }
  assert.ok(fs.readFileSync(b.file).equals(bBefore), "the current key is still in place");
  const aside = fs.readdirSync(path.dirname(b.file)).filter((f) => f.includes(".replaced-"));
  assert.equal(aside.length, 1); assert.ok(fs.readFileSync(path.join(path.dirname(b.file), aside[0])).equals(bBefore));
});

test("restore flushes the kept old key through a writable handle (Windows refuses fsync on a read-only one)", async () => {
  const d = tmp();
  const a = await ensureKey(path.join(d, "a")), b = await ensureKey(path.join(d, "install"));
  // behave like Windows: a flush on a descriptor opened without write access fails with EPERM
  const { openSync, fsyncSync } = fs, readOnly = new Set();
  fs.openSync = (p, flags, ...rest) => { const fd = openSync(p, flags, ...rest); (flags === "r" || flags === undefined ? readOnly.add(fd) : readOnly.delete(fd)); return fd; };
  fs.fsyncSync = (fd) => { if (readOnly.has(fd)) throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" }); return fsyncSync(fd); };
  try {
    const r = await restoreKey({ keyFile: b.file, source: a.file, verify: selfTest });
    assert.equal(r.npub, a.npub); assert.ok(fs.existsSync(r.replaced), "the old key is kept");
  } finally { fs.openSync = openSync; fs.fsyncSync = fsyncSync; }
});
