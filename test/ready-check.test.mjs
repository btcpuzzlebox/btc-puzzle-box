// The Ready check (app/src/ready-check.js): the summary, the order, and the network lines with the checks injected.
import test from "node:test";
import assert from "node:assert";
import { createReadyCheck, checkPools, checkPrize, comparePrize, payoutLine, libsLine, drillLine, READY_LINES } from "../app/src/ready-check.js";

const el = (id) => ({ id, hidden: true, className: "", textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } });
const rig = (o = {}) => {
  const list = { ...el("claim-checks"), order: [], append(...c) { this.order.push(...c.map((x) => x.id)); } };
  const summary = el("ready-summary"), summaryText = el("ready-summary-text"), againLink = el("ready-again");
  const lines = READY_LINES.map(el);
  const ready = createReadyCheck({ list, summary, summaryText, againLink, lines, ...o });
  return { ready, list, summary, summaryText, againLink, line: (id) => lines.find((l) => l.id === id) };
};

test("the order of the lines: summary first, then the seven", () => {
  const r = rig();
  assert.deepEqual(r.list.order, ["ready-summary", "ready-payout", "ready-keycopy", "ckey-check", "ready-libs", "drill-check", "ready-pools", "ready-prize"]);
  assert.equal(r.list.hidden, false);
});

test("the summary counts the lines that are not ok; hidden lines do not count", () => {
  const r = rig();
  assert.equal(r.summaryText.textContent, "2 things to check"); assert.equal(r.summary.className, "cc-warn");
  r.ready.set("ready-pools", { state: "cc-ok", text: "p" });
  assert.equal(r.summaryText.textContent, "1 thing to check");
  r.ready.set("ready-prize", { state: "cc-ok", text: "z" });
  assert.equal(r.summaryText.textContent, "Ready to claim"); assert.equal(r.summary.className, "cc-ok");
  r.ready.set("ready-payout", { state: "cc-bad", text: "x" });
  assert.equal(r.summaryText.textContent, "1 thing to check"); assert.equal(r.summary.className, "cc-bad");
  r.ready.set("ready-payout", { hidden: true });
  assert.equal(r.summaryText.textContent, "Ready to claim");
});

test("practice: no pools, prize or summary", () => {
  const r = rig({ practice: true });
  r.ready.set("ready-payout", { state: "cc-ok", text: "x" });
  r.ready.set("ready-prize", { state: "cc-bad", text: "x" });
  assert.equal(r.line("ready-pools").hidden, true); assert.equal(r.line("ready-prize").hidden, true); assert.equal(r.summary.hidden, true);
});

test("one refresh at a time; a check that throws becomes a warning and nothing throws out", async () => {
  const r = rig(); let n = 0, release;
  const pools = () => { n++; return new Promise((res) => { release = res; }); };
  const prize = async () => { throw new Error("boom"); };
  const a = r.ready.refreshNetwork({ checkPools: pools, checkPrize: prize });
  const b = r.ready.refreshNetwork({ checkPools: pools, checkPrize: prize });
  assert.equal(a, b); assert.equal(n, 1);
  release({ state: "cc-ok", text: "Shield and Slipstream answer" });
  await a;
  assert.equal(r.line("ready-pools").className, "cc-ok"); assert.equal(r.line("ready-prize").className, "cc-warn");
  const c = r.ready.refreshNetwork({ checkPools: async () => ({ state: "cc-ok", text: "y" }), checkPrize: async () => ({ state: "cc-ok", text: "z" }) });
  assert.notEqual(c, a); await c;
  assert.equal(r.summaryText.textContent, "Ready to claim");
});

test("pools: both answer, one is down, both are down", async () => {
  const ok = async () => ({}), no = async () => { throw new Error("x"); };
  assert.deepEqual(await checkPools({ shieldInfo: ok, slipSystem: ok }), { state: "cc-ok", text: "Shield and Slipstream answer" });
  let x = await checkPools({ shieldInfo: no, slipSystem: ok });
  assert.equal(x.state, "cc-warn"); assert.match(x.text, /^Shield did not answer at /);
  x = await checkPools({ shieldInfo: ok, slipSystem: no });
  assert.match(x.text, /^Slipstream did not answer at /);
  assert.equal((await checkPools({ shieldInfo: no, slipSystem: no })).state, "cc-bad");
});

test("prize: same, differs, spent, unknown", async () => {
  const utxos = [{ txid: "a", vout: 0, value: 710_000_000 }];
  const run = (result) => checkPrize({ addr: "1x", snapshot: utxos, refresh: async () => result, fetchFn: null });
  let x = await run({ source: "live", utxos, added: [], removed: [] });
  assert.equal(x.verdict, "same"); assert.equal(x.text, "Prize unspent, matches the claim snapshot (1 output, 7.1000 BTC)");
  x = await run({ source: "live", utxos, added: ["b:0"], removed: [] });
  assert.equal(x.verdict, "differs"); assert.equal(x.state, "cc-warn");
  x = await run({ source: "snapshot", utxos, answered: true, liveCount: 0, dropped: [] });
  assert.equal(x.verdict, "spent"); assert.equal(x.state, "cc-bad");
  x = await run({ source: "snapshot", utxos });
  assert.equal(x.verdict, "unknown"); assert.equal(x.state, "cc-warn");
  assert.equal(comparePrize({ source: "snapshot", answered: true, liveCount: 0, dropped: ["c:0"] }), "unknown", "listed but not verified is not spent");
  assert.equal((await checkPrize({ addr: "1x", snapshot: utxos, refresh: async () => { throw new Error("x"); } })).verdict, "unknown");
  // the prize taken, then a small deposit to the address: spent, not "unspent, differs"
  const dust = [{ txid: "d", vout: 0, value: 50_000 }];
  x = await run({ source: "live", utxos: dust, added: ["d:0"], removed: ["a:0"], dropped: [] });
  assert.equal(x.verdict, "spent"); assert.equal(x.state, "cc-bad");
  // the owner moving the prize to a new output of the same address keeps it whole: differs, not spent
  x = await run({ source: "live", utxos: [{ txid: "e", vout: 0, value: 709_990_000 }], added: ["e:0"], removed: ["a:0"], dropped: [] });
  assert.equal(x.verdict, "differs");
  // one previous transaction failed to download: unknown, not differs
  x = await run({ source: "live", utxos: [], added: [], removed: ["a:0"], dropped: ["a:0 (HTTP 503)"] });
  assert.equal(x.verdict, "unknown");
});

test("prize, with the real refresh: an empty list is spent, a dead explorer is unknown", async () => {
  const addr = "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU";
  const empty = async () => ({ ok: true, json: async () => [] });
  assert.equal((await checkPrize({ addr, snapshot: [], fetchFn: empty })).verdict, "spent");
  assert.equal((await checkPrize({ addr, snapshot: [], fetchFn: async () => { throw new Error("down"); } })).verdict, "unknown");
});

test("wording: payout, libraries, drill", () => {
  assert.equal(payoutLine("", false).text, "Payout address not set");
  assert.equal(payoutLine("x", false).state, "cc-bad"); assert.equal(payoutLine("x", true).state, "cc-ok");
  assert.equal(libsLine(null).state, "cc-todo"); assert.equal(libsLine("vendored").state, "cc-ok");
  assert.equal(libsLine("cdn").state, "cc-warn"); assert.equal(libsLine("broken").state, "cc-bad");
  assert.equal(drillLine(null, "1.0.0").state, "cc-todo");
});

test("the lines start folded under the summary; the toggle unfolds and folds them", () => {
  const classes = new Set();
  const list = { ...el("claim-checks"), append() {}, classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
  const toggle = { ...el("ready-toggle"), attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const ready = createReadyCheck({ list, summary: el("ready-summary"), summaryText: el("ready-summary-text"), toggle, lines: READY_LINES.map(el) });
  assert.ok(classes.has("folded")); assert.equal(toggle.attrs["aria-expanded"], "false"); assert.equal(ready.isOpen(), false);
  toggle.handlers.click();
  assert.ok(!classes.has("folded")); assert.equal(toggle.attrs["aria-expanded"], "true"); assert.equal(ready.isOpen(), true);
  toggle.handlers.click();
  assert.ok(classes.has("folded"));
});

test("the practice puzzle has no summary, so its lines are never folded", () => {
  const classes = new Set();
  const list = { ...el("claim-checks"), append() {}, classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
  createReadyCheck({ list, summary: el("ready-summary"), toggle: el("ready-toggle"), lines: READY_LINES.map(el), practice: true });
  assert.ok(!classes.has("folded"));
});
