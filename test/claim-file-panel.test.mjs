// app/src/claim-file-panel.js: the claim file block in "Manage backup and drill", with a fake page and a fake bridge.
import test from "node:test";
import assert from "node:assert";
import { initClaimFilePanel, QR_TOO_LARGE } from "../app/src/claim-file-panel.js";

const HEX = "0200" + "ab".repeat(180);
const signed = (o = {}) => ({ id: "00000000000000a1", state: "signed", puzzle: 71, foundAt: 1, priv: "1", signed: { standardHex: HEX, txid: "cd".repeat(32) }, ...o });

const rig = ({ list = [], save = async () => null } = {}) => {
  const els = {}, touched = [];
  const el = (id) => (els[id] ??= { id, hidden: true, open: false, textContent: "", src: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; },
    removeAttribute(a) { if (a === "src") this.src = ""; } });
  const doc = { getElementById: (id) => { touched.push(id); return el(id); } };
  const timers = [];
  const state = { list, saved: [], lists: 0 };
  const api = { claimList: async () => { state.lists++; return state.list; }, claimSaveFile: async (id) => { state.saved.push(id); return save(id); } };
  const qr = { encodeQr: (t) => (t.length > 5000 ? null : [[true, false], [false, true]]), qrSvg: () => "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>" };
  const panel = initClaimFilePanel({ api, doc, qr, setTimeoutFn: (f, ms) => { timers.push({ f, ms, live: true }); return timers.length; }, clearTimeoutFn: (i) => { if (timers[i - 1]) timers[i - 1].live = false; }, hideAfterMs: 60000 });
  return { els, el, touched, timers, state, panel };
};

test("hidden with no signed claim, shown (and the section opened) with one", async () => {
  const x = rig({ list: [signed({ state: "found", signed: null })] });
  for (const id of ["cfile", "claim-manage"]) x.el(id);
  await x.panel.refresh();
  assert.equal(x.els.cfile.hidden, true);
  x.state.list = [signed()];
  await x.panel.refresh();
  assert.equal(x.els.cfile.hidden, false); assert.equal(x.els["claim-manage"].hidden, false); assert.equal(x.els["claim-manage"].open, true);
  x.els["claim-manage"].open = false;
  await x.panel.refresh();
  assert.equal(x.els["claim-manage"].open, false, "opened once, not again");
  x.state.list = [];
  await x.panel.refresh();
  assert.equal(x.els.cfile.hidden, true);
});

test("save: a cancel leaves no message, a path is shown, an error loses the IPC prefix", async () => {
  let answer = null;
  const x = rig({ list: [signed()], save: async () => { if (answer instanceof Error) throw answer; return answer; } });
  x.el("cfile"); await x.panel.refresh();
  await x.els["cfile-save"].handlers.click();
  assert.equal(x.state.saved[0], "00000000000000a1"); assert.equal(x.el("cfile-msg").textContent, "");
  answer = { savedTo: "/home/u/claim.txt" };
  await x.els["cfile-save"].handlers.click();
  assert.equal(x.els["cfile-msg"].textContent, "Saved to /home/u/claim.txt");
  answer = new Error("Error invoking remote method 'claim:save-file': Error: a file with that name already exists: choose another name");
  await x.els["cfile-save"].handlers.click();
  assert.equal(x.els["cfile-msg"].textContent, "Not saved: a file with that name already exists: choose another name");
});

test("Show QR: only after a click, hides after the timer, on a second click, and when the claim is gone", async () => {
  const x = rig({ list: [signed()] });
  x.el("cfile"); await x.panel.refresh();
  assert.equal(x.el("cfile-qr").hidden, true, "not shown by itself");
  await x.els["cfile-qr-btn"].handlers.click();
  assert.match(x.els["cfile-qr"].src, /^data:image\/svg\+xml,/); assert.equal(x.els["cfile-qr"].hidden, false);
  assert.equal(x.els["cfile-qr-btn"].textContent, "Hide QR");
  assert.equal(x.timers.at(-1).ms, 60000);
  x.timers.at(-1).f();
  assert.equal(x.els["cfile-qr"].hidden, true); assert.equal(x.els["cfile-qr"].src, ""); assert.equal(x.els["cfile-qr-btn"].textContent, "Show QR");
  await x.els["cfile-qr-btn"].handlers.click();
  await x.els["cfile-qr-btn"].handlers.click();
  assert.equal(x.els["cfile-qr"].hidden, true, "a second click hides it");
  await x.els["cfile-qr-btn"].handlers.click();
  assert.equal(x.els["cfile-qr"].hidden, false);
  x.state.list = [];
  await x.panel.refresh();
  assert.equal(x.els["cfile-qr"].hidden, true, "no claim: no QR");
});

test("a transaction too large for a QR code says so", async () => {
  const x = rig({ list: [signed({ signed: { standardHex: "ab".repeat(4000), txid: "cd".repeat(32) } })] });
  x.el("cfile"); await x.panel.refresh();
  await x.els["cfile-qr-btn"].handlers.click();
  assert.equal(x.els["cfile-msg"].textContent, QR_TOO_LARGE); assert.equal(x.els["cfile-qr"].hidden, true);
});

test("the panel never touches the claim status, and no hex goes into any text", async () => {
  const x = rig({ list: [signed()], save: async () => ({ savedTo: "/x/claim.txt" }) });
  x.el("cfile"); await x.panel.refresh();
  await x.els["cfile-save"].handlers.click(); await x.els["cfile-qr-btn"].handlers.click();
  assert.ok(!x.touched.some((id) => /^claim-status/.test(id)), x.touched.join());
  for (const e of Object.values(x.els)) assert.ok(!String(e.textContent).includes("abab"), e.id);
  assert.ok(!x.els["cfile-qr"].src.includes("abab"), "the image holds the picture, not the hex as text");
});

test("the QR goes when the claim is rebuilt (same id, new transaction); a sealed record that cannot be opened still counts", async () => {
  const x = rig({ list: [signed()] });
  x.el("cfile"); await x.panel.refresh();
  await x.els["cfile-qr-btn"].handlers.click();
  assert.equal(x.els["cfile-qr"].hidden, false);
  const r = signed();
  x.state.list = [{ ...r, signed: { ...r.signed, txid: "ee".repeat(32), standardHex: "00" } }];
  await x.panel.refresh();
  assert.equal(x.els["cfile-qr"].hidden, true, "the old transaction is no longer shown");
  x.state.list = [signed({ sealedUnopened: true })];
  await x.panel.refresh();
  assert.equal(x.els.cfile.hidden, false, "the file needs no key");
});
