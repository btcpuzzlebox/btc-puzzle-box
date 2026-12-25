// app/src/vanity.js, the Vanity tab, on a fake page and a fake bridge: the four kinds of pattern, the wish that reaches
// the main process, the marks in the found list and the speed kept for the next estimate.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { buildPlan, fmtDuration } from "../app/src/vanity-pattern.js";

const html = fs.readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
const panel = html.match(/<div id="panel-vanity"[\s\S]*?(?=\n<div id="panel-)/)[0];
const KINDS = ["ends", "only", "repeat", "regexp"];
const RATE_KEY = "puzzlebox.vanity.prefixRate";
const M = (rate) => (rate / 1e6).toFixed(0);   // Mkeys/s as the page writes it
let loads = 0;

// The page as index.html starts it: each element is made on first use, with the value or check the markup gives it.
const open = async ({ items = [], running = false, stored = {} } = {}) => {
  const els = {}, calls = [], saved = { ...stored };
  const node = (props) => ({
    children: [], hidden: false, disabled: false, checked: false, value: "", textContent: "", className: "", handlers: {}, style: {}, classList: { toggle() {} },
    append(...n) { this.children.push(...n); }, prepend(n) { this.children.unshift(n); }, get childElementCount() { return this.children.length; },
    setAttribute(k, v) { this[k] = v; }, removeAttribute() {}, toggleAttribute() {}, addEventListener(t, f) { this.handlers[t] = f; }, focus() {}, remove() {}, ...props,
  });
  const el = (id) => {
    if (els[id]) return els[id];
    const tag = (panel.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`)) || [""])[0];
    const e = els[id] = node({ id, closest: () => el(`${id}:label`), hidden: /\shidden[\s>]/.test(tag), checked: /\schecked[\s>/]/.test(tag),
      value: (tag.match(/\svalue="([^"]*)"/) || [, ""])[1] });
    if (id === "only-cls") e.value = panel.match(/<option value="(\w+)" selected>/)[1];
    return e;
  };
  const api = {
    on(f) { api.listen = f; }, list: async () => items, info: async () => ({ gpu: "GPU", puzzleRunning: false, running }),
    start: async (w) => { calls.push(w); return { prefix: w.prefix, suffix: w.suffix }; }, stop: async () => {}, openFolder: async () => {},
  };
  const doc = { readyState: "loading", addEventListener() {}, querySelector: () => null, getElementById: el, body: {},
    createElement: (tag) => node({ tag }), createTextNode: (text) => ({ tag: "#text", textContent: text }) };
  doc.activeElement = doc.body;
  Object.assign(globalThis, { document: doc, window: { puzzleboxVanity: api }, addEventListener() {} });
  Object.defineProperty(globalThis, "localStorage", { value: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = String(v); } }, configurable: true });
  await import(`../app/src/vanity.js?page=${++loads}`);   // a fresh copy of the page script, booted on this page
  await new Promise((r) => setImmediate(r));
  const fire = (id) => el(id).handlers.input();
  const kind = (k) => { for (const x of KINDS) el(`kind-${x}`).checked = x === k; fire(`kind-${k}`); };
  const type = (t) => { el("type-p2pkh").checked = t === "p2pkh"; el("type-p2wpkh").checked = t === "p2wpkh"; fire(`type-${t}`); };
  const set = (id, v) => { el(id).value = v; fire(id); };
  const stopped = () => api.listen({ ev: "stopped", kind: "vanity", reason: "stop", found: 0 });   // also ends the page's timer
  return { el, api, calls, saved, fire, kind, type, set, stopped, start: () => el("start").handlers.click() };
};
const shown = (p) => KINDS.filter((k) => !p.el(`k-${k}`).hidden);
// The found address as the page shows it: plain text, <mark> for the pattern, [x] for a character outside the class.
const marked = (li) => li.children[0].children.map((n) => (n.tag === "mark" ? `<${n.textContent}>` : n.tag === "span" ? `[${n.textContent}]` : n.textContent)).join("");

test("the markup has a switch and a set of fields for every kind, and the script only uses ids that exist", () => {
  for (const k of KINDS) {
    assert.match(panel, new RegExp(`<input type="radio" name="vkind" id="kind-${k}" value="${k}"`), k);
    assert.match(panel, new RegExp(`<div id="k-${k}" class="v-fields"`), k);
  }
  const fieldsOf = (k) => panel.slice(panel.indexOf(`id="k-${k}"`), panel.indexOf("</div>\n      </div>", panel.indexOf(`id="k-${k}"`)));
  for (const [k, ids] of Object.entries({ ends: ["prefix", "suffix"], only: ["only-cls", "only-except"], repeat: ["rep-run", "rep-char"], regexp: ["regexp"] })) {
    for (const id of ids) assert.ok(fieldsOf(k).includes(`id="${id}"`), `#${id} among the ${k} fields`);
  }
  assert.match(panel, /id="kind-ends"[^>]*checked/, "starts / ends with, as before");
  assert.match(panel, /<option id="cls-capitals" value="capitals">/);
});

test("each kind shows its own fields and help, and Start sends that kind's wish", async () => {
  const p = await open();
  try {
    assert.deepEqual(shown(p), ["ends"]);
    assert.equal(p.el("start").disabled, true, "nothing entered yet");
    p.kind("only");
    assert.deepEqual(shown(p), ["only"]);
    assert.equal(p.el("ignore-case:label").hidden, true, "case means nothing to made only of");
    assert.equal(p.el("chars-box").hidden, true); assert.equal(p.el("regexp-box").hidden, true);
    assert.equal(p.el("kind-help").textContent, "Counted after the 1 at the start: digits are 1 to 9, base58 has no zero. Each other character allowed makes it much easier.");
    assert.equal(p.el("preview-label").textContent, "Looks for:"); assert.equal(p.el("preview").textContent, "1…");
    assert.equal(p.el("preview-what").textContent, "made only of digits, at most 10 others", "the markup's defaults");
    assert.equal(p.el("est").hidden, false); assert.equal(p.el("start").disabled, false);
    const plan = buildPlan({ kind: "only", cls: "digits", except: 10 });
    assert.ok(plan.speed < 0.95, String(plan.speed));
    assert.equal(p.el("est-note").textContent, `At ${M(4e8 * plan.speed)} Mkeys/s: this pattern takes more work per key, ` +
      `${Math.round(plan.speed * 100)}% of the 400 Mkeys/s of a prefix search (a typical laptop GPU until your first run). A chance, not a promise.`);
    p.set("only-except", "0");
    assert.equal(p.el("est-warn").hidden, false); assert.equal(p.el("est-warn").textContent, "This would take years. Allow more other characters.");
    p.set("only-except", "10");

    p.kind("repeat");
    assert.deepEqual(shown(p), ["repeat"]);
    assert.equal(p.el("preview-what").textContent, "with one character 8 times in a row");
    p.set("rep-char", "z");
    assert.equal(p.el("preview-what").textContent, "with zzzzzzzz");

    p.kind("regexp");
    assert.deepEqual(shown(p), ["regexp"]);
    assert.equal(p.el("ignore-case:label").hidden, false); assert.equal(p.el("regexp-box").hidden, false);
    assert.equal(p.el("est-empty").hidden, false); assert.equal(p.el("est-empty").textContent, "Enter a regular expression to see how long it takes.");
    assert.equal(p.el("start").disabled, true);
    p.set("regexp", "(a+)+$");
    await p.start();   // before the pause in typing is over: Start compiles what is there
    assert.equal(p.calls.length, 0, "a refused expression starts nothing");
    assert.match(p.el("pattern-error").textContent, /too slow to check/);
    assert.equal(p.el("regexp")["aria-invalid"], "true"); assert.equal(p.el("prefix")["aria-invalid"], "false");

    p.kind("only");
    await p.start();
    assert.equal(p.calls.length, 1);
    assert.deepEqual(
      (({ type, kind, want, cls, except }) => ({ type, kind, want, cls, except }))(p.calls[0]),
      { type: "p2pkh", kind: "only", want: 1, cls: "digits", except: 10 });
    assert.deepEqual((({ run, char, source }) => ({ run, char, source }))(p.calls[0]), { run: 8, char: "z", source: "(a+)+$" }, "the other kinds' fields go along, unused");
  } finally { p.stopped(); }
});

test("while a search runs, every pattern field is locked; they open again when it stops", async () => {
  const p = await open();
  try {
    p.kind("repeat"); await p.start();
    const ids = ["type-p2pkh", "type-p2wpkh", "want", "prefix", "suffix", ...KINDS.map((k) => `kind-${k}`), "only-cls", "only-except", "rep-run", "rep-char", "regexp"];
    assert.deepEqual(ids.filter((id) => !p.el(id).disabled), [], "all locked");
    p.stopped();
    assert.deepEqual(ids.filter((id) => p.el(id).disabled), [], "all open");
  } finally { p.stopped(); }
});

test("a refused search returns to Start and says why, in red, instead of the usual stop line", async () => {
  const p = await open();
  try {
    p.kind("repeat"); await p.start();
    assert.equal(p.el("rep-run").disabled, true, "searching");
    p.api.listen({ ev: "stopped", kind: "vanity", reason: "refused", found: 0, msg: "The GPU engine refused this search (bad vanity command)." });
    assert.equal(p.el("rep-run").disabled, false); assert.equal(p.el("start").hidden, false); assert.equal(p.el("start").disabled, false);
    assert.equal(p.el("message").textContent, "The GPU engine refused this search (bad vanity command).");
    assert.equal(p.el("message").style.color, "var(--fail)");
  } finally { p.stopped(); }
});

test("bc1q: no capitals to choose, lower case for the repeated character, one case for a regexp", async () => {
  const p = await open();
  try {
    p.kind("only"); p.type("p2wpkh");
    assert.equal(p.el("cls-capitals").disabled, true);
    assert.match(p.el("kind-help").textContent, /^Counted after the bc1q at the start: digits are 0 and 2 to 9, bech32 has no 1\./);
    p.set("only-cls", "capitals");
    assert.equal(p.el("pattern-error").textContent, "bc1q addresses have no capital letters."); assert.equal(p.el("start").disabled, true);
    assert.equal(p.el("kind-help").textContent, "Counted after the bc1q at the start. Each other character allowed makes it much easier.");
    p.type("p2pkh");
    assert.equal(p.el("cls-capitals").disabled, false); assert.equal(p.el("pattern-error").hidden, true);
    p.type("p2wpkh"); p.kind("repeat"); p.set("rep-char", "Q");
    assert.equal(p.el("preview").textContent, "bc1q…"); assert.equal(p.el("preview-what").textContent, "with qqqqqqqq");
    p.kind("regexp");
    assert.equal(p.el("ignore-case").disabled, true, "bech32 has one case");
    assert.match(p.el("kind-help").textContent, /bc1q addresses have one case/);
  } finally { p.stopped(); }
});

test("the regexp field waits for a pause in typing, and Start does not run on the last pause's plan", async () => {
  const p = await open();
  try {
    p.kind("regexp");
    p.set("regexp", "Satosh");
    assert.equal(p.el("start").disabled, true, "not compiled while typing");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(p.el("preview-what").textContent, "matching Satosh"); assert.equal(p.el("start").disabled, false);
    p.set("regexp", "Satoshi");
    await p.start();   // at once, before the pause is over
    assert.equal(p.calls[0].source, "Satoshi");
    const plan = buildPlan({ kind: "regexp", source: "Satoshi" });
    p.api.listen({ ev: "progress", kind: "vanity", total: "1000", rate: 2e8, found: 0 });
    assert.equal(p.el("p-luck").textContent, `Chance of having found at least one by now: under 0.1%. Expected time per address at this speed: ${fmtDuration(1 / plan.probability / 2e8)}.`);
    assert.notEqual(fmtDuration(1 / plan.probability / 2e8), fmtDuration(1 / buildPlan({ kind: "regexp", source: "Satosh" }).probability / 2e8));
    assert.equal(p.saved[RATE_KEY], String(Math.round(2e8 / plan.speed)), "this plan's speed, not the last pause's");
  } finally { p.stopped(); }
});

test("the speed is kept as a prefix search's, so the estimate of the next kind is right", async () => {
  const only = buildPlan({ kind: "only", cls: "digits", except: 10 }), ends = buildPlan({ prefix: "Bit" });
  const p = await open({ stored: { [RATE_KEY]: "500000000" } });
  try {
    p.kind("only");
    assert.match(p.el("est-note").textContent, new RegExp(`^At ${M(5e8 * only.speed)} Mkeys/s: .* of the 500 Mkeys/s of a prefix search \\(measured here\\)`));
    await p.start();
    p.api.listen({ ev: "progress", kind: "vanity", total: "1", rate: 3e8, found: 0 });
    assert.equal(p.saved[RATE_KEY], String(Math.round(3e8 / only.speed)));
    p.stopped();
    p.kind("ends"); p.set("prefix", "Bit");
    assert.equal(ends.speed, 1);
    assert.match(p.el("est-note").textContent, new RegExp(`^At ${M(3e8 / only.speed)} Mkeys/s, measured here\\. Each extra character: about 58× longer\\.`));
  } finally { p.stopped(); }
  const q = await open({ running: true, stored: { [RATE_KEY]: "500000000" } });   // the page came back to a search already running
  try {
    q.api.listen({ ev: "progress", kind: "vanity", total: "1", rate: 3e8, found: 0 });
    assert.equal(q.saved[RATE_KEY], "500000000", "its plan, and so its speed, is not known here");
  } finally { q.stopped(); }
});

test("the speed is kept only after a stretch with no address found: each address costs the worker a fresh base", async () => {
  const p = await open({ stored: { [RATE_KEY]: "500000000" } }), speed = buildPlan({ kind: "only", cls: "digits", except: 10 }).speed, realNow = Date.now;
  let now = realNow(); Date.now = () => now;
  try {
    p.kind("only"); await p.start();
    const progress = (rate, found) => p.api.listen({ ev: "progress", kind: "vanity", total: "1", rate, found });
    progress(2e6, 3); assert.equal(p.saved[RATE_KEY], "500000000", "addresses every second: the rate is mostly fresh bases");
    now += 19000; progress(3e8, 3); assert.equal(p.saved[RATE_KEY], "500000000", "the last address is still inside the worker's rate window");
    now += 2000; progress(3e8, 3); assert.equal(p.saved[RATE_KEY], String(Math.round(3e8 / speed)), "a quiet stretch");
    p.api.listen({ ev: "vfound", n: 4, addr: "1999z9", wif: "w8", file: "/k/8.txt", pattern: "kind=only class=digits except=1" });
    now += 5000; progress(1e6, 4); assert.equal(p.saved[RATE_KEY], String(Math.round(3e8 / speed)), "an address the page was told of");
  } finally { Date.now = realNow; p.stopped(); }
});

test("found addresses are marked by their own pattern: the files' pattern lines, and a key found now", async () => {
  const items = [   // newest first, as the app lists them; made-up strings, the page does not check addresses
    { addr: "1Bitxxxxyz", wif: "w1", file: "/k/1.txt", pattern: "prefix=1Bit suffix=yz" },
    { addr: "1bitXXXXYZ", wif: "w2", file: "/k/2.txt", pattern: "prefix=1Bit suffix=- ignore-case=yes" },
    { addr: "1234A5678", wif: "w3", file: "/k/3.txt", pattern: "kind=only class=digits except=1" },
    { addr: "1xaaab", wif: "w4", file: "/k/4.txt", pattern: "kind=repeat run=3 char=any" },
    { addr: "bc1qxyzkr4ck", wif: "w5", file: "/k/5.txt", pattern: 'kind=regexp type=p2wpkh source="KR4CK$"' },
    { addr: "1Old", wif: "w6", file: "/k/6.txt", pattern: "-" },
  ];
  const p = await open({ items });
  try {
    const list = p.el("found-list").children;
    assert.deepEqual(list.map(marked), ["<1Bit>xxxx<yz>", "<1bit>XXXXYZ", "1<234>[A]<5678>", "1x<aaa>b", "bc1qxyz<kr4ck>", "1Old"]);
    assert.deepEqual(list.map((li) => (li.children[1].className === "v-what" ? li.children[1].textContent : "")),
      ["Starting with 1Bit and ending with yz", "Starting with 1Bit (any case)", "Made only of digits, at most 1 other", "With one character 3 times in a row", "Matching KR4CK$", ""]);
    p.set("prefix", "Bit"); await p.start();
    // the page marks what the main process says the key matched (its pattern line), not what it asked for
    p.api.listen({ ev: "vfound", n: 1, addr: "1999z9", wif: "w7", file: "/k/7.txt", pattern: "kind=only class=digits except=1" });
    assert.equal(marked(list[0]), "1<999>[z]<9>"); assert.match(list[0].className, /is-new/);
  } finally { p.stopped(); }
});
