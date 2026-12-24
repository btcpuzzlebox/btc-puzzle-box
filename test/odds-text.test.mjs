// The odds in words and figures: years written one way in every row (app/src/odds-race.js), and what the page says
// about a kangaroo puzzle (app/src/puzzle-picker.js).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { yearsText, formatEtaLadder, liveRung } from "../app/src/odds-race.js";
import { applyPuzzleText } from "../app/src/puzzle-picker.js";

test("years: whole, then K, M, B, T, then a power of ten; a figure that rounds to 1,000 moves up", () => {
  for (const [years, text] of [
    [1, "~1 yrs"], [999.4, "~999 yrs"], [999.6, "~1.0K yrs"], [5900, "~5.9K yrs"], [359e3, "~359K yrs"],
    [999.6e3, "~1.0M yrs"], [999.6e6, "~1.0B yrs"], [5.9e9, "~5.9B yrs"], [999.6e9, "~1.0T yrs"], [771e12, "~771T yrs"],
    [999.6e12, "~1.0 × 10¹⁵ yrs"], [1.54e15, "~1.5 × 10¹⁵ yrs"], [9.96e20, "~1.0 × 10²¹ yrs"], [2.12e26, "~2.1 × 10²⁶ yrs"],
  ]) assert.equal(yearsText(years), text, String(years));
  // the live row uses the same words
  assert.equal(formatEtaLadder(2n ** 139n, 4e8), yearsText((2 ** 139 / 4e8) * Math.LN2 / 86400 / 365.25));
});

// the odds section of the page: the note and the two reference rows, with #71's times
const odds = (n) => {
  const rows = [358726, 0.359].map((y) => {
    const fill = { dataset: { years: String(y) }, style: {} }, val = { textContent: "" };
    return { fill, val, querySelector: (q) => (q === ".race-fill" ? fill : val) };
  });
  const els = {};
  globalThis.document = {
    getElementById: (id) => (els[id] ??= { textContent: "", hidden: true }),
    querySelector: () => null,
    querySelectorAll: (q) => (q.startsWith(".race-row") ? rows : []),
  };
  try { applyPuzzleText(n); } finally { delete globalThis.document; }
  return { note: els["odds-note"].textContent, rows: rows.map((r) => r.val.textContent) };
};

test("odds rows: #71's figures are as before, and the far puzzles read the same way", () => {
  assert.deepEqual(odds(71).rows, ["~359K yrs", "~4 months"]);
  assert.match(odds(102).rows[0], /^~77[01]T yrs$/);
  assert.equal(odds(103).rows[0], "~1.5 × 10¹⁵ yrs");
  assert.equal(odds(140).rows[0], "~2.1 × 10²⁶ yrs");
  assert.match(odds(120).note, /out of ~665 decillion\.$/, "scan puzzles keep their words");
});

test("kangaroo puzzles: the key count as a power of ten, and 1.4 x the square root in jumps", () => {
  for (const [n, jumps] of [[135, "⁶⁷"], [140, "⁷⁰"], [145, "⁷²"], [150, "⁷⁵"], [155, "⁷⁷"], [160, "⁸⁰"]]) {
    assert.ok(odds(n).note.endsWith(`kangaroo needs about 2${jumps} jumps instead.`), `#${n}: ${odds(n).note}`);
  }
  assert.equal(odds(140).note, "The key is one of about 7.0 × 10⁴¹ (2¹³⁹). The bars are for trying keys one by one; with its public key, kangaroo needs about 2⁷⁰ jumps instead.");
});

test("the \"This device\" rung says paused or stopped", () => {
  const classes = new Set(), name = { textContent: "" };
  const row = { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }, querySelector: () => name };
  const els = { "race-live": row, "race-live-sub": { textContent: "" } };
  globalThis.document = { getElementById: (id) => els[id] || null };
  try {
    liveRung.pause("paused"); assert.equal(name.textContent, "This device · paused");
    liveRung.pause("stopped"); assert.equal(name.textContent, "This device · stopped");
    assert.ok(classes.has("is-paused"), "and is drawn muted");
    liveRung.resume(); assert.ok(!classes.has("is-paused"));
  } finally { delete globalThis.document; }
});

test("the \"This device\" time stays through a pause that returns before the next speed report", () => {
  const els = {}, el = (id) => (els[id] ??= { textContent: "", dataset: {} });
  const name = { textContent: "" }, row = { classList: { add() {}, remove() {} }, querySelector: () => name };
  globalThis.document = { getElementById: (id) => (id === "race-live" ? row : el(id)), querySelector: () => null };
  try {
    liveRung.update({ rate: 4e8, rangeBig: 2n ** 70n });
    const time = el("race-live-val").textContent;
    assert.match(time, /yrs$/);
    liveRung.pause("paused"); liveRung.resume(); liveRung.pause("paused");
    assert.equal(el("race-live-val").textContent, time);
    assert.equal(name.textContent, "This device · paused");
  } finally { delete globalThis.document; }
});

test("the puzzle menu never says which one is being searched", () => {
  assert.doesNotMatch(fs.readFileSync(new URL("../app/src/puzzle-picker.js", import.meta.url), "utf8"), /searching this/);
});
