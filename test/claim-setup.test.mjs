// Per-install claim key and the backup copy: claim-relay's runtime recipient, the orchestrator's backup switch,
// the page's setup note (app/src/claim-setup.js) and the local server's /__install.json.
import test from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setClaimRecipient, claimRecipient } from "../app/src/claim-relay.js";
import { initClaimSetup, BACKUP_KEY, ACK_KEY } from "../app/src/claim-setup.js";
import { orchestrateClaim } from "../app/src/claim-orchestrator.js";

const require = createRequire(import.meta.url);
const NPUB = "npub18zd53elwcxcjr4jenfh3utf893h93mmdsspluqarw7mwxvlttgsskdezrh";

test("the recipient is set at runtime and must be a real npub; there is no built-in one", async () => {
  const cfg = await import("../app/src/config.js");
  assert.equal(cfg.CLAIM_NPUB, undefined, "no built-in claim key"); assert.equal(cfg.DEFAULT_PAYOUT_ADDRESS, undefined, "no built-in payout address");
  setClaimRecipient(null); assert.equal(claimRecipient(), null);
  for (const bad of ["", "npub1short", "nsec1" + "q".repeat(58), NPUB + "x", 42]) assert.equal(setClaimRecipient(bad), null, String(bad));
  assert.equal(setClaimRecipient(NPUB), NPUB);
  setClaimRecipient(null);
});

test("backup copy off: nothing is wrapped or published, the claim still goes to the pools", async () => {
  const calls = { wrap: 0, publish: 0, shield: 0, slip: 0 };
  const std = { hex: "aa", txid: "a".repeat(64), userAmount: 1, fee: 1 }, sh = { hex: "bb", txid: "b".repeat(64), userAmount: 1, shieldFee: 1, shieldAddress: "x" };
  const deps = { buildStandard: () => std, buildShield: () => sh, getShieldInfo: async () => ({}), chooseTier: () => ({ address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feerateSatPerVb: 2 }),
    submitShield: async () => { calls.shield++; return { txid: sh.txid }; }, submitSlipstream: async () => { calls.slip++; return { txid: std.txid }; },
    wrap: async () => { calls.wrap++; return { id: "e", kind: 1059 }; }, publish: async () => { calls.publish++; return { anyAccepted: true, perRelay: [] }; } };
  const input = { priv: 1n, privHex: "1", addr: "1x", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", utxos: [{ value: 710000000 }], online: true, puzzle: 71 };
  const off = await orchestrateClaim({ ...input, backup: false }, deps);
  assert.deepEqual(off.relay, { attempted: false, off: true }); assert.equal(off.wrap, null); assert.equal(off.tier1.ok, true);
  assert.deepEqual([calls.wrap, calls.publish, calls.shield, calls.slip], [0, 0, 1, 1]);
  const on = await orchestrateClaim(input, deps);   // default: on
  assert.equal(on.relay.anyAccepted, true); assert.deepEqual([calls.wrap, calls.publish], [1, 1]);
});

test("backup copy off and offline: the signed tx is still queued, and a drain submits it to the pools and then drops it", async () => {
  const std = { hex: "aa", txid: "a".repeat(64), userAmount: 7, fee: 1 };
  const deps = { buildStandard: () => std, buildShield: () => null, getShieldInfo: async () => ({}), chooseTier: () => ({ address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", feerateSatPerVb: 2 }),
    wrap: async () => assert.fail("no wrap"), publish: async () => assert.fail("no publish") };
  const r = await orchestrateClaim({ priv: 1n, privHex: "1", addr: "1x", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", utxos: [{ value: 710000000 }], online: false, puzzle: 71, backup: false }, deps);
  assert.equal(r.queued, true); assert.equal(r.queueEntry.wrap, null); assert.equal(r.queueEntry.standardHex, "aa");
  const prev = globalThis.localStorage; globalThis.localStorage = mem();
  try {
    const { enqueue, drainOnce, getPending } = await import("../app/src/claim-queue.js");
    enqueue(r.queueEntry);
    const publish = async () => assert.fail("nothing to relay");
    const down = async () => { throw new Error("offline"); };
    const d1 = await drainOnce({ publish, submitShield: down, submitSlipstream: down });
    assert.equal(d1.failed.length, 1); assert.equal(d1.submitted.length, 0); assert.equal(getPending().length, 1, "kept for the next try");
    let sent = 0;
    const d2 = await drainOnce({ publish, submitShield: down, submitSlipstream: async (hex) => { sent++; assert.equal(hex, "aa"); return { txid: std.txid }; } });
    assert.equal(d2.submitted.length, 1); assert.equal(d2.failed.length, 0); assert.equal(sent, 1); assert.equal(getPending().length, 0, "done once a pool has it");
  } finally { globalThis.localStorage = prev; }
});

// a minimal DOM for the setup note
const fakeDom = () => {
  const els = {}; const el = (id) => (els[id] ??= { id, hidden: true, textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } });
  globalThis.document = { getElementById: el };
  return els;
};
const mem = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

test("setup: the install's key becomes the recipient; the first-run note shows until saved; the copy can be switched off", async () => {
  const els = fakeDom(), st = mem();
  globalThis.confirm = () => true;
  const fetchFn = async (u) => { assert.equal(u, "/__install.json"); return { ok: true, json: async () => ({ claimNpub: NPUB, claimKeyFile: "/home/u/.config/BTC Puzzle Box/claim-key/claim-key.json" }) }; };
  await initClaimSetup({ storage: st, fetchFn });
  assert.equal(claimRecipient(), NPUB);
  assert.equal(els["ckey-setup"].hidden, false, "first run: the backup note shows");
  assert.match(els["ckey-file"].textContent, /claim-key\.json$/);
  assert.equal(els["ckey-status"].textContent, "on, encrypted to your claim key npub18zd53el…kdezrh");
  // the check line under "Where the prize goes", with the controls under Manage
  assert.equal(els["ckey-check"].hidden, false); assert.equal(els["ckey-check"].className, "cc-ok");
  assert.equal(els["ckey-check"].textContent, "Backup copy on, encrypted to your claim key");
  assert.equal(els["claim-checks"].hidden, false); assert.equal(els["claim-manage"].hidden, false);
  els["ckey-ack"].handlers.click();
  assert.equal(st.m.get(ACK_KEY), NPUB); assert.equal(els["ckey-setup"].hidden, true);
  els["ckey-toggle"].handlers.click();
  assert.equal(st.m.get(BACKUP_KEY), "off"); assert.equal(claimRecipient(), null); assert.equal(els["ckey-status"].textContent, "off");
  assert.equal(els["ckey-check"].className, "cc-warn", "an off backup copy is not a green check"); assert.match(els["ckey-check"].textContent, /^Backup copy off/);
  els["ckey-toggle"].handlers.click();
  assert.equal(claimRecipient(), NPUB, "switched on again");
  // outside the app (no /__install.json): no key, no copy
  const web = fakeDom();
  await initClaimSetup({ storage: mem(), fetchFn: async () => ({ ok: false, status: 404 }) });
  assert.equal(claimRecipient(), null);
  assert.equal(web["ckey-check"].hidden, true, "no key: no check line"); assert.ok(!web["claim-manage"] || web["claim-manage"].hidden, "and nothing to manage");
  delete globalThis.document; delete globalThis.confirm;
});

test("the local server serves the install's public settings only", async () => {
  const { startServer } = require("../electron/server.js");
  const web = await startServer({ root: fileURLToPath(new URL("../app", import.meta.url)), install: () => ({ claimNpub: NPUB, claimKeyFile: "/k/claim-key.json" }) });
  try {
    const r = await fetch(`${web.origin}/__install.json`);
    assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
    const j = await r.json();
    assert.deepEqual(Object.keys(j).sort(), ["claimKeyFile", "claimNpub"]);
    assert.ok(!JSON.stringify(j).includes("nsec"));
  } finally { await web.close(); }
});

// ---- a copy of the claim key somewhere else (electron/claim-key-backup.js and the page note)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const keyDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kp-ckey-")), kd = path.join(d, "claim-key");
  fs.mkdirSync(kd, { mode: 0o700 });
  const file = path.join(kd, "claim-key.json");
  fs.writeFileSync(file, JSON.stringify({ npub: NPUB, nsec: "nsec1" + "q".repeat(58), note: "test" }) + "\n", { mode: 0o600 });
  return { d, file };
};

test("key copy: byte for byte, 0600, recorded with no secret; never overwrites, never next to the key", () => {
  const { saveKeyCopy, backupState } = require("../electron/claim-key-backup.js");
  const { d, file } = keyDir();
  assert.equal(backupState(file), null, "no copy yet");
  const dest = path.join(d, "usb", "copy.json"); fs.mkdirSync(path.dirname(dest));
  const rec = saveKeyCopy({ keyFile: file, dest, now: () => new Date("2026-11-30T10:00:00Z") });
  assert.deepEqual(rec, { npub: NPUB, at: "2026-11-30T10:00:00.000Z", savedTo: dest });
  assert.ok(fs.readFileSync(dest).equals(fs.readFileSync(file)));
  if (process.platform !== "win32") assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
  assert.deepEqual(backupState(file), rec);
  const state = fs.readFileSync(path.join(path.dirname(file), "backup.json"), "utf8");
  assert.ok(!state.includes("nsec"), "the record holds no secret");
  const before = fs.readFileSync(dest, "utf8"); fs.writeFileSync(dest, "something else");
  assert.throws(() => saveKeyCopy({ keyFile: file, dest }), /EEXIST/); assert.equal(fs.readFileSync(dest, "utf8"), "something else", "an existing file is never overwritten");
  fs.writeFileSync(dest, before);
  assert.throws(() => saveKeyCopy({ keyFile: file, dest: path.join(path.dirname(file), "copy.json") }), /outside the claim key folder/);
  assert.throws(() => saveKeyCopy({ keyFile: file, dest: file }), /outside the claim key folder/);
  assert.throws(() => saveKeyCopy({ keyFile: file, dest: "" }), /no destination/);
  // a new key (another npub) is not covered by the old record
  fs.writeFileSync(file, JSON.stringify({ npub: NPUB.slice(0, -1) + "x", nsec: "nsec1" + "p".repeat(58) }));
  assert.equal(backupState(file), null);
});

test("page: a recorded copy means no note; no copy means the note, Save a copy… records one, Start reminds until then", async () => {
  const install = (copy) => async () => ({ ok: true, json: async () => ({ claimNpub: NPUB, claimKeyFile: "/k/claim-key.json", claimKeyCopy: copy }) });
  // already saved (the app recorded it)
  let els = fakeDom();
  let c = await initClaimSetup({ storage: mem(), fetchFn: install({ npub: NPUB, at: "2026-11-01T00:00:00Z", savedTo: "/media/usb/k.json" }) });
  assert.equal(els["ckey-setup"].hidden, true); assert.match(els["ckey-copy"].textContent, /saved 2026-11-01 to \/media\/usb\/k\.json/);
  assert.equal(c.remind(), false, "nothing to remind");
  // a record for another key does not count
  els = fakeDom();
  c = await initClaimSetup({ storage: mem(), fetchFn: install({ npub: "npub1other", at: "x", savedTo: "/y" }) });
  assert.equal(els["ckey-setup"].hidden, false); assert.equal(els["ckey-copy"].textContent, "Key copy: none saved yet");
  assert.equal(els["ckey-save"].hidden, true, "no desktop bridge: no Save button, the manual route stays");
  // with the desktop bridge
  els = fakeDom();
  const cls = new Set(); document.getElementById("ckey-setup").classList = { add: (x) => cls.add(x), remove: (x) => cls.delete(x) };
  let answer = null;
  const bridge = { saveClaimKey: async () => { if (answer instanceof Error) throw answer; return answer; } };
  c = await initClaimSetup({ storage: mem(), fetchFn: install(null), bridge });
  assert.equal(els["ckey-save"].hidden, false);
  els["ckey-setup"].hidden = true;
  assert.equal(c.remind(), true); assert.equal(els["ckey-setup"].hidden, false); assert.ok(cls.has("attention"), "Start brings the note back, marked");
  await els["ckey-save"].handlers.click();                 // cancelled dialog: nothing changes
  assert.equal(c.hasCopy(), false); assert.equal(els["ckey-setup"].hidden, false);
  answer = new Error("Error invoking remote method 'app:save-claim-key': Error: choose a place outside the claim key folder");
  await els["ckey-save"].handlers.click();
  assert.equal(els["ckey-msg"].textContent, "Not saved: choose a place outside the claim key folder"); assert.equal(c.hasCopy(), false);
  answer = { at: "2026-11-30T10:00:00.000Z", savedTo: "/media/usb/k.json" };
  await els["ckey-save"].handlers.click();
  assert.equal(c.hasCopy(), true); assert.equal(els["ckey-setup"].hidden, true); assert.ok(!cls.has("attention"));
  assert.match(els["ckey-copy"].textContent, /saved 2026-11-30 to \/media\/usb\/k\.json/);
  assert.equal(c.remind(), false);
  // "I've copied it myself" also ends the reminders
  els = fakeDom();
  c = await initClaimSetup({ storage: mem(), fetchFn: install(null) });
  els["ckey-ack"].handlers.click();
  assert.equal(c.remind(), false); assert.equal(els["ckey-copy"].textContent, "Key copy: you said you saved one yourself");
  delete globalThis.document;
});

test("main process: Save a copy… is a trusted-sender IPC call, in the tray too, and the page is told only where and when", () => {
  const main = fs.readFileSync(new URL("../electron/main.js", import.meta.url), "utf8");
  const h = main.slice(main.indexOf("ipcMain.handle('app:save-claim-key'"), main.indexOf("ipcMain.handle('app:open-drill-report'"));
  assert.match(h, /untrusted sender/); assert.match(h, /\{ at: rec\.at, savedTo: rec\.savedTo \}/);
  assert.match(main, /label: 'Save a copy of the claim key…'/);
  assert.match(main, /claimKeyCopy: claimKey \? backupState\(claimKey\.file, keyIo\(\)\) : null/);
  assert.match(fs.readFileSync(new URL("../electron/preload.js", import.meta.url), "utf8"), /saveClaimKey: \(\) => ipcRenderer\.invoke\('app:save-claim-key'\)/);
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(!pkg.build.files || pkg.build.files.some((f) => /^electron\/?(\*\*)?/.test(f)), "electron/ ships");
});

test("the claim key note: one sentence, the buttons, then the rest folded", () => {
  const page = fs.readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const note = page.slice(page.indexOf('<div id="ckey-setup"'), page.indexOf('<details id="claim-manage"'));
  assert.ok(note.includes("<p><strong>Save a copy of your claim key.</strong> Without it, nobody can open the backup copy of a claim if this computer fails.</p>"));
  assert.match(note, /<summary>What it is and where it is kept<\/summary>/);
  const order = ['id="ckey-save"', 'id="ckey-ack"', 'id="ckey-msg"', "<details class=\"ckey-where\">", "never the key", 'id="ckey-file"', 'id="ckey-storage"', "USB stick", 'id="ckey-sealed"'].map((t) => note.indexOf(t));
  assert.ok(order.every((at, i) => at >= 0 && (!i || at > order[i - 1])), String(order));
  assert.match(fs.readFileSync(new URL("../app/plum.css", import.meta.url), "utf8"), /#disclosure-block \.ckey-setup \{ font-size: 13px; \}/);
});
