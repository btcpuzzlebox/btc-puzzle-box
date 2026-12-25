// The box of a found key on the Search tab (app/src/found-key.js): every text it can show, the warnings that must stay,
// updates in place, and the banner it falls back to. Nothing in it may throw: the claim runs on whatever happens here.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { foundKeyView, foundKeyText, initFoundKey } from "../app/src/found-key.js";
import { enqueue, drainOnce } from "../app/src/claim-queue.js";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const html = read("app/index.html");
const SECTION = html.match(/<section id="found-key"[\s\S]*?<\/section>/)?.[0] || "";

const HEX = "ab".repeat(32), KEY = "0x" + HEX, HEX2 = "cd".repeat(32);
const TXID = "1".repeat(64), TXID2 = "2".repeat(64), RAW = "0200000001" + "f".repeat(300);
const ADDR = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const NEVER = "Never share it or paste it into a website.";
const WARNING = "Submit it yourself PRIVATELY via slipstream.mara.com. Do NOT paste it into a public explorer or node, or it will be front-run and stolen.";
const NOTE = "The key is saved in this browser. Copy it somewhere safe now.";
const LOST = "WARNING: could not save the key to this browser. COPY IT NOW, it exists nowhere else.";
const MANUAL = "You have to build and sign the spend yourself. Never share this private key with anyone and never paste it into a website. " +
  "Once you have a signed transaction, submit THAT privately via slipstream.mara.com. Do NOT send it to a public explorer, a public " +
  "node, or any online service that broadcasts, or it will be front-run and stolen before it confirms.";
const MANUAL_RETRYING = "If you build and sign the spend yourself instead, never share this private key with anyone and never paste it into a website. " +
  "Once you have a signed transaction, submit THAT privately via slipstream.mara.com. Do NOT send it to a public explorer, a public " +
  "node, or any online service that broadcasts, or it will be front-run and stolen before it confirms.";
const BACKUP = "Backup copy sent, encrypted to your claim key.";

const facts = (o = {}) => ({ puzzle: 71, hex: HEX, state: "found", address: ADDR, keyNote: NOTE, keyLost: false, ...o });
const signed = (o = {}) => facts({ sats: 709984312n, txHex: RAW, txid: TXID, pools: [], ...o });
const accepted = (o = {}) => signed({ state: "accepted", pools: [{ name: "Rebar Shield", txid: TXID2 }, { name: "MARA Slipstream", txid: TXID }], backup: BACKUP, ...o });
const said = (view) => view.state.before + view.state.amount + view.state.after;

// ---- the view ------------------------------------------------------------------------------------------------------

test("view: the text of every state, word for word", () => {
  const rows = [
    [facts(), `The claim to ${ADDR} is being signed and sent privately. Keep the app running.`, "ok"],
    [accepted(), `The claim pays 7.09984312 BTC to ${ADDR}. Sent privately to Rebar Shield and MARA Slipstream. ${BACKUP}`, "ok"],
    [signed({ state: "waiting", reason: "HTTP 503" }), `The claim pays 7.09984312 BTC to ${ADDR}. No private pool has accepted it yet (HTTP 503); the app keeps trying.`, "warn"],
    [signed({ state: "waiting", reason: "HTTP 503", retries: false }),
      `The claim pays 7.09984312 BTC to ${ADDR}. No private pool has accepted it yet (HTTP 503). The app may not send it again: submit it yourself, privately, via slipstream.mara.com.`, "fail"],
    [signed({ state: "offline", backup: BACKUP }), `The claim pays 7.09984312 BTC to ${ADDR}. You are offline: it goes out when the connection is back.`, "warn"],
    [facts({ state: "earlier" }), "A private pool already accepted this key's claim.", "ok"],
    [facts({ state: "noclaim", reason: "there is no valid payout address" }), "No claim was built: there is no valid payout address.", "fail"],
    [facts({ state: "practice", puzzle: 39 }), "Puzzle #39 is already solved, so nothing is signed or sent.", "ok"],
  ];
  for (const [f, text, tone] of rows) {
    const v = foundKeyView(f);
    assert.equal(said(v), text, f.state);
    assert.equal(v.tone, tone, f.state);
    assert.equal(v.title, `Puzzle #${f.puzzle}: key found`);
    assert.equal(v.key, KEY);
    assert.equal(v.never, NEVER, f.state);
  }
  // the amount stands alone, so it can be bold
  assert.equal(foundKeyView(accepted()).state.amount, "7.09984312 BTC");
});

test("view: amounts are exact, with no trailing zeros", () => {
  for (const [sats, text] of [[709984312, "7.09984312 BTC"], [710000000n, "7.1 BTC"], [700000000, "7 BTC"], [1, "0.00000001 BTC"], [2100000000000001n, "21000000.00000001 BTC"]]) {
    assert.equal(foundKeyView(accepted({ sats })).state.amount, text);
  }
  for (const sats of [undefined, null, 1.5, -1, "lots"]) {
    const v = foundKeyView(accepted({ sats }));
    assert.equal(v.state.amount, "", String(sats));
    assert.ok(said(v).startsWith(`The claim goes to ${ADDR}. Sent privately to `), said(v));
  }
});

test("view: the key note is below the key, or red above it when the key could not be saved", () => {
  const kept = foundKeyView(facts());
  assert.deepEqual([kept.lost, kept.note], ["", NOTE]);
  const gone = foundKeyView(facts({ keyNote: LOST, keyLost: true }));
  assert.deepEqual([gone.lost, gone.note], [LOST, ""]);
  const text = foundKeyText(gone);
  assert.ok(text.indexOf(LOST) < text.indexOf(KEY));
});

test("view: the front-running warning is with every transaction, the do-it-yourself warning only with no claim", () => {
  for (const state of ["accepted", "waiting", "offline", "earlier", "found"]) {
    const v = foundKeyView(signed({ state }));
    assert.equal(v.tx.warning, WARNING, state);
    assert.equal(v.tx.hex, RAW);
    assert.equal(v.tx.title, state === "accepted" || state === "earlier" ? "If it has not confirmed in a few hours" : "Submit it yourself", state);
    assert.equal(v.manual, "");
    assert.ok(foundKeyText(v).includes(WARNING));
  }
  assert.equal(foundKeyView(facts()).tx, null);
  // the box's own words, so no caller can leave them out
  assert.equal(foundKeyView(facts({ state: "noclaim" })).manual, MANUAL);
  assert.equal(foundKeyView(signed({ state: "waiting" })).manual, "");
  assert.ok(foundKeyText(foundKeyView(facts({ state: "noclaim" }))).includes(MANUAL));
});

test("view: the transaction is unfolded only when nothing sends the claim again", () => {
  assert.equal(foundKeyView(signed({ state: "waiting", retries: false })).tx.open, true);
  for (const o of [{ state: "waiting" }, { state: "waiting", retries: true }, { state: "offline", retries: false }, { state: "accepted", retries: false }]) {
    assert.equal(foundKeyView(signed(o)).tx.open, false, JSON.stringify(o));
  }
});

test("view: one id line per pool that took it, else the transaction's own", () => {
  assert.deepEqual(foundKeyView(accepted()).tx.ids, [`Transaction ID at Rebar Shield: ${TXID2}`, `Transaction ID at MARA Slipstream: ${TXID}`]);
  assert.deepEqual(foundKeyView(signed({ state: "waiting" })).tx.ids, [`Transaction ID: ${TXID}`]);
});

test("view: a missing fact never throws, and the banner text keeps the order of the box", () => {
  for (const f of [undefined, null, {}, { state: "accepted" }, { state: "waiting", pools: [null] }, { state: "noclaim" }, { state: "offline", txHex: "aa" }]) {
    assert.doesNotThrow(() => foundKeyText(foundKeyView(f)), JSON.stringify(f));
  }
  assert.doesNotThrow(() => foundKeyText(undefined));
  const v = foundKeyView(accepted());
  const text = foundKeyText(v);
  const at = [v.title, said(v), KEY, NEVER, NOTE, v.tx.title, WARNING, v.tx.ids[0], RAW].map((t) => text.indexOf(t));
  assert.ok(at.every((i, n) => i >= 0 && (!n || i > at[n - 1])), at.join());
});

// ---- the box -------------------------------------------------------------------------------------------------------

// The page's own section as fake elements: only the ids index.html has, with its starting hidden. They behave like the
// DOM where it matters here: textContent is always a string, and every write is counted.
const page = () => {
  const els = new Map(), writes = [], scrolls = [];
  for (const tag of SECTION.match(/<[a-z0-9]+\b[^>]*\bid="[^"]+"[^>]*>/g) || []) {
    const id = tag.match(/\bid="([^"]+)"/)[1];
    assert.ok(!els.has(id), `two elements with id ${id}`);
    let text = "";
    const el = { id, hidden: /\shidden(\s|>|=)/.test(tag), open: false, dataset: {}, onclick: null,
      get textContent() { return text; },
      set textContent(v) { text = v === null || v === undefined ? "" : String(v); writes.push(id); },
      scrollIntoView: (o) => scrolls.push([id, o]) };
    els.set(id, el);
  }
  const doc = { getElementById: (id) => els.get(id) || null };
  return { els, writes, scrolls, doc, el: (id) => els.get(id) };
};

const box = ({ doc, refuse = false, setBanner } = {}) => {
  const p = page(), banner = [], hidden = [], copied = [];
  const api = initFoundKey({
    doc: doc ? doc(p) : p.doc,
    setBanner: setBanner || ((text, fail) => banner.push({ text, fail })),
    hideBanner: () => hidden.push(true),
    clipboard: { writeText: async (t) => { if (refuse) throw new Error("denied"); copied.push(t); } },
  });
  return { ...p, api, banner, hidden, copied };
};

const onScreen = (b) => ["fkey-title", "fkey-before", "fkey-amount", "fkey-after"].map((id) => b.el(id).textContent);

test("box: a found key fills it, hides an older banner and comes into view", () => {
  const b = box();
  assert.equal(b.el("found-key").hidden, true);
  b.api.found(facts());
  assert.equal(b.el("found-key").hidden, false);
  assert.equal(b.el("found-key").dataset.tone, "ok");
  assert.deepEqual(onScreen(b), ["Puzzle #71: key found", `The claim to ${ADDR} is being signed and sent privately. Keep the app running.`, "", ""]);
  assert.equal(b.el("fkey-key").textContent, KEY);
  assert.equal(b.el("fkey-never").textContent, NEVER);
  assert.equal(b.el("fkey-note").textContent, NOTE);
  for (const id of ["fkey-lost", "fkey-manual", "fkey-tx"]) assert.equal(b.el(id).hidden, true, id);
  assert.equal(b.hidden.length, 1);
  assert.deepEqual(b.scrolls, [["found-key", { block: "nearest" }]]);
  assert.deepEqual(b.banner, []);
  assert.equal(b.api.holds(HEX), true);
  assert.equal(b.api.holds(HEX2), false);
});

test("box: the transaction, its warning, the red note and the do-it-yourself warning are on screen", () => {
  const b = box();
  b.api.claim(accepted());
  assert.equal(b.el("fkey-tx").hidden, false);
  assert.equal(b.el("fkey-tx").open, false);
  assert.equal(b.el("fkey-tx-title").textContent, "If it has not confirmed in a few hours");
  assert.equal(b.el("fkey-warning").textContent, WARNING);
  assert.equal(b.el("fkey-hex").textContent, RAW);
  assert.equal(b.el("fkey-ids").textContent, `Transaction ID at Rebar Shield: ${TXID2}\nTransaction ID at MARA Slipstream: ${TXID}`);
  assert.equal(b.el("fkey-amount").textContent, "7.09984312 BTC");
  const n = box();
  n.api.claim(facts({ state: "noclaim", reason: "there is no valid payout address", keyNote: LOST, keyLost: true }));
  assert.equal(n.el("found-key").dataset.tone, "fail");
  assert.deepEqual([n.el("fkey-lost").hidden, n.el("fkey-lost").textContent], [false, LOST]);
  assert.deepEqual([n.el("fkey-manual").hidden, n.el("fkey-manual").textContent], [false, MANUAL]);
  assert.equal(n.el("fkey-note").textContent, "");
  assert.equal(n.el("fkey-tx").hidden, true);
  assert.deepEqual([n.hidden.length, n.scrolls.length], [0, 0], "news of a claim neither hides the banner nor scrolls");
});

test("box: news of the same key is merged, and 'found' never undoes what came after it", () => {
  const b = box();
  b.api.claim(accepted());
  b.api.found({ puzzle: 71, hex: HEX, state: "found", address: ADDR });
  assert.equal(b.el("fkey-amount").textContent, "7.09984312 BTC");
  b.api.claim(facts({ keyNote: NOTE }));
  assert.equal(b.el("fkey-before").textContent, "The claim pays ");
  assert.equal(b.el("fkey-hex").textContent, RAW);
});

test("box: an update writes only what changed, and an opened transaction stays open", () => {
  const b = box();
  b.api.claim(signed({ state: "waiting", reason: "HTTP 503" }));
  assert.equal(b.el("fkey-tx").open, false);
  b.el("fkey-tx").open = true;   // the finder opens it
  b.writes.length = 0;
  b.api.claim(signed({ state: "waiting", reason: "HTTP 503" }));
  assert.deepEqual(b.writes, []);
  b.api.claim(signed({ state: "waiting", reason: "timeout" }));
  assert.deepEqual(b.writes, ["fkey-after"]);
  b.api.claim(accepted());
  assert.equal(b.el("fkey-tx").open, true);
  assert.ok(!b.writes.includes("fkey-hex") && !b.writes.includes("fkey-key"), b.writes.join());
  // a reason belongs to the message it came with
  const w = box();
  w.api.claim(signed({ state: "waiting", reason: "HTTP 503" }));
  w.api.claim(signed({ state: "waiting" }));
  assert.match(w.el("fkey-after").textContent, /yet; the app keeps trying\.$/);
});

test("box: the transaction unfolds when the app will not send it again", () => {
  const b = box();
  b.api.claim(signed({ state: "waiting", reason: "x", retries: false }));
  assert.equal(b.el("fkey-tx").open, true);
  const later = box();
  later.api.claim(signed({ state: "offline" }));
  later.api.claim(signed({ state: "waiting", reason: "x", retries: false }));
  assert.equal(later.el("fkey-tx").open, true);
  // the next key's transaction starts folded again
  later.api.found(facts({ hex: HEX2 }));
  later.api.claim(signed({ hex: HEX2, state: "offline" }));
  assert.equal(later.el("fkey-tx").open, false);
});

test("box: another found key takes it; news of a key that is not in it goes to the banner", () => {
  const b = box();
  b.api.found(facts());
  b.api.claim(accepted({ hex: HEX2, keyNote: LOST, keyLost: true }));
  assert.equal(b.el("fkey-key").textContent, KEY);
  assert.equal(b.hidden.length, 1);
  assert.equal(b.banner.length, 1);
  assert.equal(b.banner[0].fail, false);
  for (const t of ["Puzzle #71: key found", "0x" + HEX2, "7.09984312 BTC", BACKUP, LOST, WARNING, RAW]) assert.ok(b.banner[0].text.includes(t), t);
  b.api.found(facts({ hex: HEX2 }));
  assert.equal(b.el("fkey-key").textContent, "0x" + HEX2);
  assert.equal(b.el("fkey-amount").textContent, "", "nothing of the old key is left");
  assert.equal(b.el("fkey-tx").hidden, true);
  assert.equal(b.api.holds(HEX), false);
});

test("box: 'no claim was built' over a signed claim becomes a claim that waits", () => {
  const b = box();
  b.api.claim(signed({ state: "offline" }));
  b.api.claim(facts({ state: "noclaim", reason: "the automatic claim failed (boom) and gave no usable signed transaction" }));
  assert.equal(b.el("fkey-after").textContent, ` to ${ADDR}. No private pool has accepted it yet (the automatic claim failed (boom) and gave no usable signed transaction); the app keeps trying.`);
  assert.equal(b.el("fkey-manual").hidden, true);
  assert.equal(b.el("fkey-hex").textContent, RAW);
  // and never takes back an acceptance
  const a = box();
  a.api.claim(accepted());
  a.api.claim(facts({ state: "noclaim", reason: "x" }));
  assert.match(a.el("fkey-after").textContent, /Sent privately to Rebar Shield/);
});

test("box: a claim sent from the offline queue changes it only for its own transaction", () => {
  const b = box();
  b.api.updateClaim(TXID, { pools: [] });   // an empty box stays empty
  assert.equal(b.el("found-key").hidden, true);
  b.api.claim(signed({ state: "offline", backup: "The backup copy is queued." }));
  b.writes.length = 0;
  b.api.updateClaim(TXID2, { pools: [{ name: "Rebar Shield", txid: TXID2 }] });
  b.api.updateClaim(undefined, {});
  assert.deepEqual(b.writes, []);
  b.api.updateClaim(TXID, { state: "accepted", pools: [{ name: "MARA Slipstream", txid: TXID }] });
  assert.equal(b.el("fkey-after").textContent, ` to ${ADDR}. Sent privately to MARA Slipstream. The backup copy is queued.`);
  assert.equal(b.el("found-key").dataset.tone, "ok");
});

test("box: news by transaction keeps everything it does not name", () => {
  const b = box();
  b.api.claim(signed({ state: "waiting", reason: "HTTP 503", retries: false, backup: "The backup copy is queued." }));
  b.el("fkey-tx").open = false;
  b.writes.length = 0;
  b.api.updateClaim(TXID, { backup: BACKUP });   // no state: the sentence, the reason and the retries stay
  assert.deepEqual(b.writes, []);
  assert.match(b.el("fkey-after").textContent, /yet \(HTTP 503\)\. The app may not send it again/);
  b.api.updateClaim(TXID, { state: "accepted", pools: [] });
  assert.ok(b.el("fkey-after").textContent.endsWith(BACKUP));
});

test("box: 'you stopped this claim' over a signed one says to submit it yourself", () => {
  const b = box();
  b.api.claim(signed({ state: "offline" }));
  b.api.claim({ puzzle: 71, hex: HEX, state: "noclaim", reason: "you stopped this key's claim earlier", retries: false });
  assert.match(b.el("fkey-after").textContent, /\(you stopped this key's claim earlier\)\. The app may not send it again: submit it yourself/);
  assert.equal(b.el("fkey-tx").open, true);
});

// ---- the offline queue and the box: the real drain, the real loop of main.js, the real box --------------------------

const main = read("app/src/main.js");
const loop = main.slice(main.indexOf("    const inBox = new Set();"), main.indexOf("    for (const b of result.relayed)"));
const queued = "The backup copy is queued for your claim key and goes out at the next reconnect or restart.";

// One drain of an entry for TXID as runClaim queues it, then what the page does with the result.
const drain = async (api, { pools = true, relay = true, record = false } = {}) => {
  const before = globalThis.localStorage, mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  try {
    enqueue({ wrap: { id: "w" }, txid: TXID, standardHex: RAW, ...(record ? { shieldSubmitted: true } : {}) });
    const pool = async () => { if (!pools) throw new Error("HTTP 503"); return { txid: TXID }; };
    const result = await drainOnce({ publish: async () => ({ anyAccepted: relay, perRelay: [] }), submitShield: pool, submitSlipstream: pool });
    new Function("result", "foundKey", loop)(result, api);
  } finally { if (before === undefined) delete globalThis.localStorage; else globalThis.localStorage = before; }
};
const offline = () => { const b = box(); b.api.claim(signed({ state: "offline", backup: queued })); return b; };
const after = (b) => b.el("fkey-after").textContent;

test("queue: refused by both pools, it says so instead of 'You are offline', and promises no retry", async () => {
  // gone from the queue with its backup copy sent, or still queued: the queue sends again at the next reconnect at best
  for (const relay of [true, false]) {
    const b = offline();
    await drain(b.api, { pools: false, relay });
    assert.equal(after(b), ` to ${ADDR}. No private pool has accepted it yet (shield: HTTP 503; slipstream: HTTP 503). ` +
      "The app may not send it again: submit it yourself, privately, via slipstream.mara.com.", `relay ${relay}`);
    assert.equal(b.el("fkey-tx").open, true);
    assert.equal(b.el("found-key").dataset.tone, "fail");
  }
});

test("queue: a backup copy that went out is said to be sent, whichever comes first, it or the acceptance", async () => {
  const sentence = ` to ${ADDR}. Sent privately to Rebar Shield. ${BACKUP}`;
  const took = { puzzle: 71, hex: HEX, state: "accepted", pools: [{ name: "Rebar Shield", txid: TXID }] };
  const first = offline();
  await drain(first.api, { record: true });   // only the copy: not the state, and not the pools
  assert.equal(first.el("fkey-after").textContent, ` to ${ADDR}. You are offline: it goes out when the connection is back.`);
  first.api.claim(took);
  assert.equal(after(first), sentence);
  const second = offline();
  second.api.claim(took);
  assert.ok(after(second).endsWith(queued));
  await drain(second.api, { record: true });
  assert.equal(after(second), sentence);
  const waits = box();
  waits.api.claim(signed({ state: "waiting", reason: "x", retries: false, backup: queued }));
  await drain(waits.api, { record: true });
  assert.match(after(waits), /yet \(x\)\. The app may not send it again/);
  assert.equal(waits.el("fkey-tx").open, true);
});

test("box: Start clears the practice puzzle's key and no other", () => {
  const b = box();
  b.api.clearPractice();
  b.api.found(facts({ state: "practice", puzzle: 39 }));
  b.api.clearPractice();
  assert.equal(b.el("found-key").hidden, true);
  assert.equal(b.api.holds(HEX), false);
  b.api.found(facts());
  b.api.clearPractice();
  assert.equal(b.el("found-key").hidden, false);
});

test("box: the Copy buttons copy exactly what is on screen and say how it went", async () => {
  const b = box();
  b.api.claim(accepted());
  await b.el("fkey-copy-tx").onclick();
  assert.equal(b.el("fkey-tx-msg").textContent, "Copied.");
  await b.el("fkey-copy-key").onclick();
  assert.deepEqual(b.copied, [RAW, KEY]);
  assert.equal(b.el("fkey-key-msg").textContent, "Copied.");
  b.api.found(facts({ hex: HEX2 }));
  assert.equal(b.el("fkey-key-msg").textContent, "", "'Copied.' was about the key before");
  const no = box({ refuse: true });
  no.api.claim(accepted());
  for (const [button, id] of [["fkey-copy-key", "fkey-key-msg"], ["fkey-copy-tx", "fkey-tx-msg"]]) {
    await no.el(button).onclick();
    assert.equal(no.el(id).textContent, "Could not copy: select the text and copy it by hand.");
  }
  const none = box();
  const api = initFoundKey({ doc: none.doc, setBanner() {}, hideBanner() {}, clipboard: undefined });
  api.claim(accepted());
  await assert.doesNotReject(() => none.el("fkey-copy-key").onclick());
});

// ---- what may not be taken back ------------------------------------------------------------------------------------

const snapshot = (b) => ["fkey-before", "fkey-amount", "fkey-after", "fkey-ids", "fkey-hex", "fkey-tx-title", "fkey-manual"].map((id) => b.el(id).textContent)
  .concat(b.el("found-key").dataset.tone, b.el("fkey-tx").open);

test("box: an accepted claim stays accepted", () => {
  for (const first of [accepted(), facts({ state: "earlier" })]) {
    const b = box();
    b.api.claim(first);
    const was = snapshot(b);
    for (const news of [signed({ state: "waiting", txid: TXID2, txHex: "0200ff", address: "1Other", reason: "HTTP 503", retries: false }),
      signed({ state: "offline", txHex: "0200ee", sats: 1 }), facts({ state: "noclaim", reason: "x" })]) {
      b.api.claim(news);
      assert.deepEqual(snapshot(b), was, `${first.state} then ${news.state}`);
    }
    b.api.updateClaim(TXID, { state: "waiting", reason: "x", retries: false, pools: [] });
    assert.deepEqual(snapshot(b), was);
    b.api.claim(accepted({ pools: [{ name: "MARA Slipstream", txid: TXID2 }], txHex: "0200dd" }));
    assert.equal(b.el("fkey-hex").textContent, "0200dd");
    assert.equal(b.el("fkey-ids").textContent, `Transaction ID at MARA Slipstream: ${TXID2}`);
  }
  // found brings only where the key is kept
  const b = box();
  b.api.claim(accepted());
  b.api.found(facts({ puzzle: 66, address: "1Other", sats: 1, txHex: "0200ee", keyNote: LOST, keyLost: true }));
  assert.deepEqual([b.el("fkey-title").textContent, b.el("fkey-amount").textContent, b.el("fkey-hex").textContent, b.el("fkey-lost").textContent],
    ["Puzzle #71: key found", "7.09984312 BTC", RAW, LOST]);
  assert.match(b.el("fkey-after").textContent, new RegExp(ADDR));
});

test("box: the address and the amount stay those of the signed transaction", () => {
  const b = box();
  b.api.claim(signed({ state: "offline" }));
  b.api.found(facts({ address: "1NewAddress", sats: 5 }));
  assert.equal(b.el("fkey-after").textContent, ` to ${ADDR}. You are offline: it goes out when the connection is back.`);
  b.api.claim(facts({ state: "noclaim", reason: "x", address: "1NewAddress" }));
  assert.ok(b.el("fkey-after").textContent.startsWith(` to ${ADDR}. `));
  assert.equal(b.el("fkey-amount").textContent, "7.09984312 BTC");
  b.api.claim(signed({ state: "accepted", address: "1NewAddress", sats: 100000000, txHex: "0200ee" }));
  assert.ok(b.el("fkey-after").textContent.startsWith(" to 1NewAddress. "));
  assert.equal(b.el("fkey-amount").textContent, "1 BTC");
});

test("box: the practice puzzle's key never takes it from a real one", () => {
  const b = box();
  b.api.found(facts());
  b.api.found(facts({ hex: HEX2, puzzle: 39, state: "practice" }));
  assert.equal(b.el("fkey-key").textContent, KEY);
  assert.equal(b.hidden.length, 1, "the banner that has the practice key is not hidden");
  assert.ok(b.banner[0].text.includes("0x" + HEX2) && b.banner[0].text.includes("Puzzle #39 is already solved"));
  b.api.clearPractice();   // Start
  assert.equal(b.el("found-key").hidden, false);
  assert.equal(b.api.holds(HEX), true);
  // over another practice key it does
  const p = box();
  p.api.found(facts({ state: "practice", puzzle: 39 }));
  p.api.found(facts({ hex: HEX2, state: "practice", puzzle: 39 }));
  assert.equal(p.el("fkey-key").textContent, "0x" + HEX2);
});

test("box: news of a real key takes it from the practice key", () => {
  const b = box();
  b.api.found(facts({ state: "practice", puzzle: 39 }));
  b.api.claim(signed({ hex: HEX2, state: "offline" }));
  assert.equal(b.el("fkey-key").textContent, "0x" + HEX2);
  assert.deepEqual([b.banner.length, b.hidden.length], [0, 1], "not to the banner, which Start hides");
  b.api.clearPractice();
  assert.equal(b.el("found-key").hidden, false);
});

test("box: a rebuilt transaction of the same key is not 'Copied.'", async () => {
  const b = box();
  b.api.claim(accepted());
  await b.el("fkey-copy-tx").onclick();
  b.api.claim(accepted({ txHex: "0200ee" }));
  assert.equal(b.el("fkey-tx-msg").textContent, "");
});

test("box: a claim that did not say it has no retries is retried", () => {
  const b = box();
  b.api.claim(signed({ state: "waiting", reason: "x", retries: false }));
  b.api.claim(signed({ state: "waiting", reason: "x" }));
  assert.match(b.el("fkey-after").textContent, /yet \(x\); the app keeps trying\.$/);
  assert.equal(b.el("found-key").dataset.tone, "warn");
});

test("box: one that drew once and then cannot be drawn leaves the banner showing", () => {
  let gone = false;
  const b = box({ doc: (p) => ({ getElementById: (id) => (gone && id === "fkey-hex" ? null : p.doc.getElementById(id)) }) });
  b.api.found(facts());
  gone = true;
  b.api.found(accepted());
  assert.equal(b.hidden.length, 1, "only the first time");
  assert.ok(b.banner.at(-1).text.includes(KEY) && b.banner.at(-1).text.includes(RAW));
});

test("box: a practice key that could not be saved says so in red", () => {
  const b = box();
  b.api.found(facts({ state: "practice", puzzle: 39, keyNote: LOST, keyLost: true }));
  assert.deepEqual([b.el("fkey-lost").hidden, b.el("fkey-lost").textContent, b.el("fkey-note").textContent], [false, LOST, ""]);
});

test("box: a fact given as null does not wipe a known one", () => {
  const b = box();
  b.api.claim(signed({ state: "offline" }));
  b.api.claim(signed({ state: "accepted", sats: null, address: null, puzzle: null }));
  assert.equal(b.el("fkey-amount").textContent, "7.09984312 BTC");
  assert.ok(b.el("fkey-after").textContent.startsWith(` to ${ADDR}. `));
  assert.equal(b.el("fkey-title").textContent, "Puzzle #71: key found");
});

test("box: it is filled before it appears", () => {
  const b = box(), seen = [];
  const el = b.el("found-key");
  let hidden = el.hidden;
  Object.defineProperty(el, "hidden", { get: () => hidden, set: (v) => {
    if (!v) seen.push(["fkey-title", "fkey-before", "fkey-key", "fkey-note", "fkey-hex"].map((id) => !!b.el(id).textContent));
    hidden = v;
  } });
  b.api.claim(accepted());
  assert.deepEqual(seen, [[true, true, true, true, true]]);
});

test("box: there is one clipboard, so one 'Copied.', and none for what the box no longer shows", async () => {
  const b = box();
  b.api.claim(accepted());
  const msgs = () => [b.el("fkey-key-msg").textContent, b.el("fkey-tx-msg").textContent];
  await b.el("fkey-copy-tx").onclick();
  await b.el("fkey-copy-key").onclick();
  assert.deepEqual(msgs(), ["Copied.", ""]);
  await b.el("fkey-copy-tx").onclick();
  assert.deepEqual(msgs(), ["", "Copied."]);
  // a clipboard that answers when told to
  const p = page(), waiting = [];
  const api = initFoundKey({ doc: p.doc, setBanner() {}, hideBanner() {}, clipboard: { writeText: () => new Promise((done) => waiting.push(done)) } });
  const later = () => [p.el("fkey-key-msg").textContent, p.el("fkey-tx-msg").textContent];
  const copy = async (id, then) => { const done = p.el(id).onclick(); then(); waiting.shift()(); await done; };
  api.claim(accepted());
  await copy("fkey-copy-key", () => api.found(facts({ hex: HEX2 })));
  assert.deepEqual(later(), ["", ""], "another key took the box");
  api.claim(accepted({ hex: HEX2 }));
  await copy("fkey-copy-tx", () => api.claim(accepted({ hex: HEX2, txHex: "0200ee" })));
  assert.deepEqual(later(), ["", ""], "the transaction was rebuilt");
  api.claim(accepted({ hex: HEX2, txHex: "0200ee" }));
  await copy("fkey-copy-tx", () => api.found(facts()));
  assert.deepEqual(later(), ["", ""], "a key with no transaction yet");
  // a slow copy of the transaction answers after the key was copied
  api.claim(accepted());
  const first = p.el("fkey-copy-tx").onclick(), second = p.el("fkey-copy-key").onclick();
  waiting.pop()(); await second; waiting.pop()(); await first;
  assert.deepEqual(later(), ["Copied.", ""]);
});

test("box: in the banner too, every later message keeps the key and the transaction", async () => {
  const b = box({ doc: () => ({ getElementById: () => null }) });
  const last = () => b.banner.at(-1).text;
  const whole = (what) => { for (const t of [KEY, RAW, WARNING]) assert.ok(last().includes(t), `${what}: ${t.slice(0, 20)}`); };
  b.api.found(facts());
  assert.ok(last().includes(KEY));
  assert.equal(b.api.holds(HEX), true);
  b.api.claim(signed({ state: "waiting", reason: "HTTP 503" }));
  whole("waiting");
  assert.equal(b.api.updateClaim(TXID2, { state: "accepted" }), false);
  assert.equal(b.banner.length, 2);
  assert.equal(b.api.updateClaim(TXID, { backup: BACKUP }), true);
  assert.equal(b.banner.length, 3);
  whole("updateClaim");
  b.api.claim(accepted());
  whole("accepted");
  assert.equal(b.api.updateClaim(TXID, { state: "waiting", pools: [] }), true);
  whole("refused after accepted");
  assert.match(last(), /Sent privately to Rebar Shield/);
  // and a box that does draw says whether the news is its own
  const d = box();
  assert.equal(d.api.updateClaim(TXID, {}), false);
  d.api.claim(signed({ state: "offline" }));
  assert.equal(d.api.updateClaim(TXID2, {}), false);
  assert.equal(d.api.updateClaim(undefined, {}), false);
  assert.equal(d.api.updateClaim(TXID, {}), true);
});

// ---- when the box cannot be drawn ----------------------------------------------------------------------------------

const hasAll = (b, what) => {
  assert.equal(b.banner.length, 1, what);
  for (const t of ["Puzzle #71: key found", "7.09984312 BTC", KEY, NEVER, NOTE, WARNING, RAW]) assert.ok(b.banner[0].text.includes(t), `${what}: ${t}`);
};

test("box: a missing element or a throwing page gives the same text to the banner", () => {
  for (const id of ["found-key", "fkey-title", "fkey-after", "fkey-key", "fkey-tx", "fkey-hex", "fkey-copy-tx"]) {
    const b = box({ doc: (p) => ({ getElementById: (x) => (x === id ? null : p.doc.getElementById(x)) }) });
    b.api.found(accepted());
    hasAll(b, id);
    if (id !== "found-key") assert.equal(b.el("found-key").hidden, true, "no half-drawn box");
    assert.equal(b.hidden.length, 0, "the banner is not hidden");
    assert.equal(b.api.holds(HEX), true, "it is the key last given, though the banner has it");
  }
  const b = box({ doc: () => ({ getElementById: () => { throw new Error("no page"); } }) });
  b.api.claim(accepted());
  hasAll(b, "throwing doc");
  // a write that fails halfway, over a box that was showing
  const half = box();
  half.api.found(facts());
  Object.defineProperty(half.el("fkey-hex"), "textContent", { set() { throw new Error("no"); }, get() { return ""; } });
  half.api.claim(accepted());
  hasAll(half, "throwing write");
  assert.equal(half.el("found-key").hidden, true);
  assert.equal(half.banner[0].fail, false);
});

test("box: nothing throws, whatever the banner, the facts or the page do", () => {
  const throwing = () => { throw new Error("no banner"); };
  const broken = { getElementById: throwing };
  for (const api of [
    initFoundKey({ doc: broken, setBanner: throwing, hideBanner: throwing }),
    initFoundKey({ doc: undefined, setBanner: undefined, hideBanner: undefined }),
    initFoundKey({ doc: page().doc, setBanner: throwing, hideBanner: throwing }),
    initFoundKey(),
  ]) {
    for (const f of [accepted(), facts({ state: "practice" }), {}, undefined, null]) {
      assert.doesNotThrow(() => { api.found(f); api.claim(f); api.holds(HEX); api.updateClaim(TXID, f); api.clearPractice(); });
    }
  }
  // even the texts cannot be made: the banner still gets the title and the key
  const b = box();
  b.api.found(facts({ state: "waiting", reason: { toString() { throw new Error("no"); } } }));
  assert.equal(b.banner.length, 1);
  assert.ok(b.banner[0].text.includes("Puzzle #71: key found") && b.banner[0].text.includes(KEY), b.banner[0].text);
  assert.equal(b.banner[0].fail, true);
});

test("box: warning tones send the banner as a failure", () => {
  const b = box({ doc: () => ({ getElementById: () => null }) });
  b.api.claim(signed({ state: "offline" }));
  assert.equal(b.banner[0].fail, true);
});

// ---- the page ------------------------------------------------------------------------------------------------------

test("index.html: the box sits right above the claim status, and only the title and state are announced", () => {
  assert.match(SECTION, /^<section id="found-key" class="fkey" aria-labelledby="fkey-title" hidden>/);
  assert.ok(html.indexOf('id="solved-alert"') < html.indexOf('<section id="found-key"'));
  assert.match(html, /<section id="found-key"(?:(?!<\/section>)[\s\S])*<\/section>\s*(<!--(?:(?!-->)[\s\S])*-->\s*)?<div id="claim-status"/);
  const alert = SECTION.match(/<div role="alert" aria-atomic="true">[\s\S]*?<\/div>/)[0];
  assert.match(alert, /id="fkey-title"[\s\S]*id="fkey-state"[\s\S]*id="fkey-before"[\s\S]*<strong id="fkey-amount"[\s\S]*id="fkey-after"/);
  assert.doesNotMatch(alert, /fkey-(key|note|never|tx|hex|lost|manual)/);
  assert.equal((SECTION.match(/role="alert"/g) || []).length, 1);
  const order = ["fkey-title", "fkey-state", "fkey-lost", "fkey-key", "fkey-copy-key", "fkey-never", "fkey-note", "fkey-manual",
    "fkey-tx", "fkey-tx-title", "fkey-warning", "fkey-copy-tx", "fkey-ids", "fkey-hex"].map((id) => SECTION.indexOf(`id="${id}"`));
  assert.ok(order.every((i, n) => i >= 0 && (!n || i > order[n - 1])), order.join());
  assert.match(SECTION, /<details id="fkey-tx"[^>]*hidden>/);
  assert.match(SECTION, /Private key/);
  for (const id of ["fkey-copy-key", "fkey-copy-tx"]) assert.match(SECTION, new RegExp(`<button id="${id}" type="button" class="btn-ghost drill-btn">Copy (key|transaction)</button>`));
  assert.doesNotMatch(SECTION, /class="found-key/);
});

test("found-key.js writes text only", () => {
  assert.doesNotMatch(read("app/src/found-key.js"), /innerHTML|insertAdjacentHTML|outerHTML/);
});

test("styles: the box stays in sight, with the claim status, while the GPU notice hides the rest", () => {
  const css = read("app/plum.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const gone = ".pane-right:has(> #gpu-status:not([hidden]))";
  assert.ok(css.includes(`${gone} > #found-key:not([hidden]) { display: block; }`));
  assert.ok(css.includes(`${gone} > #claim-status:not([hidden]) { display: flex; }`));
  assert.match(css, /\.fkey\[data-tone="warn"\] \{ border-color: var\(--accent\)/);
  assert.match(css, /\.fkey\[data-tone="fail"\] \{ border-color: var\(--fail\)/);
  assert.match(css, /\.fkey-lost \{[^}]*color: var\(--fail\)/);
});

test("view: no claim built while the app retries: it says so, in warn, with the do-it-yourself way as a fallback", () => {
  for (const [reason, text] of [["no UTXOs", "No claim was built yet: no UTXOs. The app tries again shortly, and keeps trying."],
    [undefined, "No claim was built yet. The app tries again shortly, and keeps trying."]]) {
    const v = foundKeyView(facts({ state: "noclaim", reason, retries: true }));
    assert.deepEqual([said(v), v.tone, v.manual], [text, "warn", MANUAL_RETRYING]);
    const banner = foundKeyText(v);
    assert.ok(banner.includes(text) && banner.includes(MANUAL_RETRYING) && banner.includes(KEY));
  }
  // anything but exactly true is today's box
  for (const retries of [undefined, false, 1, "true"]) {
    const v = foundKeyView(facts({ state: "noclaim", reason: "x", retries }));
    assert.deepEqual([said(v), v.tone, v.manual], ["No claim was built: x.", "fail", MANUAL], String(retries));
  }
});

test("box: stopped-claim news over a waiting box turns it red and opens the transaction", () => {
  const b = box();
  b.api.claim(signed({ state: "waiting", reason: "HTTP 503" }));
  assert.equal(b.el("fkey-tx").open, false);
  b.api.claim({ puzzle: 71, hex: HEX, state: "waiting", reason: "you stopped retrying", retries: false, pools: [], txHex: RAW, txid: TXID, address: ADDR, sats: 709984312 });
  assert.match(b.el("fkey-after").textContent, /yet \(you stopped retrying\)\. The app may not send it again/);
  assert.equal(b.el("found-key").dataset.tone, "fail");
  assert.equal(b.el("fkey-tx").open, true);
});

test("box: a key that could not be saved is red on an 'earlier' box too", () => {
  const b = box();
  b.api.found(facts({ keyNote: undefined, keyLost: undefined }));
  b.api.claim({ puzzle: 71, hex: HEX, state: "earlier", keyLost: true, keyNote: LOST });
  assert.deepEqual([b.el("fkey-lost").hidden, b.el("fkey-lost").textContent], [false, LOST]);
  assert.match(b.el("fkey-before").textContent, /already accepted/);
});
