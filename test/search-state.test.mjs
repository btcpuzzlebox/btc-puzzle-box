// What the Search tab says the search is doing (app/src/search-state.js), and what main.js puts on the page for it: the
// line under the payout address, the "—" for the speed, the Search tab's dot and the word on the "This device" rung.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { searchState, holdText } from "../app/src/search-state.js";
import { NativeCoordinator } from "../app/src/native-engine.js";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const main = read("app/src/main.js"), html = read("app/index.html");
const gpu = (o = {}) => ({ enabled: true, state: "ready", sitsOut: false, hold: null, running: true, sensors: null, ...o });
const held = (hold, o = {}) => gpu({ hold, running: false, ...o });
const on = (gpus) => searchState({ on: true, gpus });

test("search state: empty before the first search and while searching, Stopped after one", () => {
  assert.deepEqual(searchState(), { state: "idle", text: "" });
  assert.deepEqual(on([gpu()]), { state: "searching", text: "" });
  assert.deepEqual(searchState({ on: false, ran: true }), { state: "stopped", text: "Stopped" });
  // a computer on battery with no search is not "Paused"
  assert.deepEqual(searchState({ on: false, gpus: [held("battery")] }), { state: "idle", text: "" });
  assert.deepEqual(searchState({ on: false, ran: true, gpus: [held("battery")] }), { state: "stopped", text: "Stopped" });
});

test("search state: every hold, when every device in the search is held", () => {
  for (const [hold, text] of [["battery", "Paused: on battery"], ["hours", "Waiting: outside search hours"], ["active", "Waiting: computer in use"], ["heat", "Cooling down"]]) {
    assert.deepEqual(on([held(hold), held(hold)]), { state: "paused", text: `${text}. It carries on by itself.` }, hold);
  }
  // the badge keeps the temperature, the line leaves it out so it is not read out at every reading
  const hot = held("heat", { sensors: { tempC: 88 } });
  assert.equal(holdText(hot), "Cooling down: 88 °C");
  assert.equal(on([hot]).text, "Cooling down. It carries on by itself.");
  assert.equal(holdText(gpu()), null);
});

test("search state: one device still searching is no pause; devices that take no part are not counted", () => {
  assert.equal(on([held("heat"), gpu()]).state, "searching");
  const out = [gpu({ enabled: false, state: "disabled" }), gpu({ state: "starting" }), gpu({ state: "failed" }), gpu({ sitsOut: true })];
  assert.equal(on([held("battery"), ...out]).state, "paused");
  assert.equal(on(out).state, "searching", "no enabled, ready device: not a pause");
  assert.equal(on([]).state, "searching");
});

test("search state: with no device list (WebGPU) only Stopped applies", () => {
  assert.deepEqual(searchState({ on: true, gpus: null }), { state: "searching", text: "" });
  assert.equal(searchState({ on: false, ran: true, gpus: null }).text, "Stopped");
});

// main.js cannot be imported: its two functions are taken from the source and run against a small fake page
const page = ({ browser = false, coordinator = null } = {}) => {
  const src = main.slice(main.indexOf("let searchOn = false"), main.indexOf("if (NATIVE_ENGINE) initGpuPanel"));
  const els = {}, log = [];
  const $ = (id) => (els[id] ??= { textContent: "", value: "", hidden: false, dataset: {}, attrs: {}, classList: { bad: false, contains() { return this.bad; } },
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } });
  const liveRung = { resume: () => log.push("resume"), pause: (w) => log.push(`pause ${w}`) };
  const markRunning = (name, isOn, { paused } = {}) => log.push(`dot ${name} ${isOn ? (paused ? "paused" : "running") : "off"}`);
  const api = new Function("$", "searchState", "liveRung", "markRunning", "isBrowserMode", "coordinator",
    `${src}; return { renderSearchState, payoutSlot, staleSpeed, set: (o) => { if ("on" in o) searchOn = o.on; if ("ran" in o) searchRan = o.ran; if ("gpus" in o) gpuList = o.gpus; renderSearchState(); } };`)(
    $, searchState, liveRung, markRunning, () => browser, coordinator);
  return { ...api, $, log };
};

test("page: pause, resume and stop write the line, the speed, the dot and the rung, and only on a change", () => {
  const p = page();
  p.set({ on: true, gpus: [gpu()] });
  assert.deepEqual(p.log, ["dot puzzle running", "resume"]);
  p.$("m-rate").textContent = "1,000"; p.$("kg-rate").textContent = "900 M jumps/s"; p.$("m-total").textContent = "5"; p.log.length = 0;
  p.set({ gpus: [held("battery")] });
  assert.equal(p.$("search-state").textContent, "Paused: on battery. It carries on by itself.");
  assert.equal(p.$("search-state").dataset.state, "paused");
  assert.deepEqual([p.$("m-rate").textContent, p.$("kg-rate").textContent, p.$("m-total").textContent], ["—", "—", "5"]);
  assert.deepEqual(p.log, ["dot puzzle paused", "pause paused"]);
  p.log.length = 0; p.$("search-state").textContent = "untouched";
  p.set({ gpus: [held("battery")] });   // the next list, a second later
  assert.deepEqual([p.log, p.$("search-state").textContent], [[], "untouched"]);
  p.set({ gpus: [gpu()] });
  assert.equal(p.$("search-state").textContent, ""); assert.deepEqual(p.log, ["dot puzzle running", "resume"]);
  p.log.length = 0; p.$("m-rate").textContent = "1,000";
  p.set({ on: false, ran: true });
  assert.equal(p.$("search-state").textContent, "Stopped"); assert.equal(p.$("m-rate").textContent, "—");
  assert.deepEqual(p.log, ["dot puzzle off", "pause stopped"]);
});

test("page: the help under the field and the search's line share one place", () => {
  const p = page(), help = p.$("payout-help"), line = p.$("search-state"), field = p.$("user-payout-address");
  p.payoutSlot();
  assert.deepEqual([help.hidden, line.hidden], [false, true], "no address: No wallet?");
  assert.equal(field.attrs["aria-describedby"], "payout-help");
  field.value = "bc1qexample"; p.payoutSlot();
  assert.deepEqual([help.hidden, line.hidden], [true, false]);
  assert.ok(!("aria-describedby" in field.attrs), "a hidden text that is pointed at is still read out");
  help.classList.bad = true; p.payoutSlot();
  assert.deepEqual([help.hidden, line.hidden], [false, true], "a problem with the address shows there");
  assert.equal(field.attrs["aria-describedby"], "payout-help");
  // a browser has no field: the help stays as hideNativeOnly left it, and the line shows
  const b = page({ browser: true }); b.$("payout-help").hidden = true; b.$("search-state").hidden = true; b.payoutSlot();
  assert.deepEqual([b.$("payout-help").hidden, b.$("search-state").hidden], [true, false]);
});

test("page: a speed is stale while not searching, and once Stop is pressed", () => {
  const coordinator = { running: true }, p = page({ coordinator });
  assert.equal(p.staleSpeed(), true, "no search yet");
  p.set({ on: true, gpus: [gpu()] });
  assert.equal(p.staleSpeed(), false);
  coordinator.running = false;   // Stop: the device that answers last may count itself alone
  assert.equal(p.staleSpeed(), true);
  coordinator.running = true; p.set({ gpus: [held("hours")] });
  assert.equal(p.staleSpeed(), true);
  assert.equal((main.match(/const still = staleSpeed\(\);|\{ still: staleSpeed\(\) \}/g) || []).length, 2, "both callbacks");
  assert.match(main, /if \(!still && rate > 0\) coverageRate = rate;/, "nor do the record's chances take it");
});

test("a start the engine refused is remembered until the next start", async () => {
  let refuse = true, send;
  const nc = new NativeCoordinator({ on: (f) => { send = f; return () => {}; }, stop() {},
    start: async () => { if (refuse) throw new Error("A vanity address search is running."); } });
  const opts = { rangeStart: 1n, rangeEnd: 2n, targetAddress: "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU" };
  await nc.start(opts);
  assert.equal(nc.refused, true);
  refuse = false;
  const running = nc.start(opts);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nc.refused, false);
  send({ ev: "stopped", reason: "stop" }); await running;
  assert.equal(nc.refused, false);
});

test("page: the payout field is listened to at load, not only once the engine is ready", () => {
  const wire = main.indexOf("const wireSearch = () =>"), listener = /\$\("user-payout-address"\)\.addEventListener\("input"/g;
  const at = [...main.matchAll(listener)].map((m) => m.index);
  assert.equal(at.length, 1);
  assert.ok(at[0] < wire);
  assert.ok(at[0] > main.indexOf("payoutSlot();"), "beside payoutSlot");
});

test("page: main.js calls them where the search and the address change, and a late update cannot write the speed", () => {
  assert.match(html, /<p id="search-state" class="field-help" role="status" aria-live="polite"><\/p>/);
  assert.match(main, /initGpuPanel\(undefined, undefined, \{ onGpus: \(gpus\) => \{ gpuList = gpus; renderSearchState\(\); \} \}\)/);
  assert.match(main, /searchOn = true;\s*renderSearchState\(\);/);
  assert.match(main, /searchOn = false;\s*if \(!coordinator\.refused\) searchRan = true;[^\n]*\s*renderSearchState\(\);/, "a refused start ran nothing");
  assert.match(main, /\$\("m-rate"\)\.textContent = still \|\| rate === null \? "—"/);
  assert.match(main, /if \(!KANGAROO && !still\) liveRung\.update\(/);
  assert.match(main, /if \(share\.pay\) \$\("user-payout-address"\)\.value = share\.pay;\s*payoutSlot\(\);/);
  assert.equal((main.match(/payoutSlot\(\);/g) || []).length, 4, "at load, after a prefill, at Start and on typing");
});
