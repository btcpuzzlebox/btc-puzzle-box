// app/src/zoom-ladder.js: how much of the range is checked, to scale: bars that zoom in until the keys fill 10-100% of one.
import test from "node:test";
import assert from "node:assert";
import { ladderRows, rowLabel, rowValue } from "../app/src/zoom-ladder.js";

const R71 = 2n ** 70n;
const show = (k, n = R71) => ladderRows(k, n).map((r) => `${rowLabel(r.exp)}=${rowValue(r.fill, 9)}`).join("  ");

test("every bar is exact: the same keys as a share of a smaller slice; the last one is 10-100% full", () => {
  assert.equal(show(6283612149760n), "Whole range=0.00000053%  1/1,000=0.00053%  1/1,000,000=0.53%  1/100,000,000=53%");
  for (const k of [1n, 500000000n, 6283612149760n, 10n ** 15n, 2n ** 60n, 2n ** 69n]) {
    const rows = ladderRows(k, R71), f0 = Number(k) / Number(R71), last = rows[rows.length - 1];
    assert.equal(rows[0].exp, 0);
    for (const r of rows) assert.ok(Math.abs(r.fill - Math.min(1, f0 * 10 ** r.exp)) <= 1e-12 * Math.max(1, r.fill), String(k));
    assert.ok(last.fill >= 0.1 && last.fill <= 1 || rows.length === 1, `${k}: last bar ${last.fill}`);
    assert.ok(rows.length <= 5, `${k}: ${rows.length} bars`);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i].exp - rows[i - 1].exp >= 2, "each bar zooms in");
  }
});

test("nothing yet, half done, and labels that fit", () => {
  assert.equal(show(0n), "Whole range=0%"); assert.equal(rowValue(0, 1), "none yet");
  assert.equal(show(2n ** 69n), "Whole range=50%");
  assert.deepEqual([0, 3, 6, 8, 9, 12, 21].map(rowLabel), ["Whole range", "1/1,000", "1/1,000,000", "1/100,000,000", "1/10⁹", "1/10¹²", "1/10²¹"]);
  for (const e of [0, 3, 9, 12, 21, 30]) assert.ok(rowLabel(e).length <= 14, rowLabel(e));
});

test("the page draws the ladder, not the old map of chunk positions", async () => {
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../app/index.html", import.meta.url), "utf8"), page = fs.readFileSync(new URL("../app/src/main.js", import.meta.url), "utf8");
  assert.match(html, /<div id="cov-ladder" class="cov-ladder" role="img"/); assert.ok(!/id="cov-map"/.test(html));
  assert.match(page, /renderLadder\(document\.getElementById\("cov-ladder"\), s\.keys, s\.size\)/);
  assert.ok(!/innerHTML/.test(fs.readFileSync(new URL("../app/src/zoom-ladder.js", import.meta.url), "utf8")));
});
