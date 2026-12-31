// The /puzzles/ page against what the app knows: its 160 rows and their addresses, the "In the app" column, the summary
// line, the links that lead to it, and the generator's render() and splice(). Reads files only, never the network.
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { PUZZLE_ADDRESSES, PRACTICE_ADDRESSES } from "../app/src/puzzles.js";
import { PUZZLE_PUBKEYS } from "../app/src/puzzle-pubkeys.js";
import { render, splice, START_MARK, END_MARK } from "../scripts/capture-puzzle-table.mjs";

const read = (p) => readFileSync(new URL(`../site/${p}`, import.meta.url), "utf8");
const page = read("puzzles/index.html");
const URL_ALL = "https://btcpuzzlebox.github.io/btc-puzzle-box/puzzles/";
const rowsOf = (html) => [...html.matchAll(/<tr(?: class="unsolved")?><th scope="row">(.*?)<\/th>(.*?)<\/tr>/g)].map(([, head, body]) => {
  const [status, prize, key, app, address] = [...body.matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]);
  return { n: Number(head.replace(/<[^>]+>/g, "")), head, status, prize, key, app, address: address.match(/title="([^"]+)"/)[1] };
});
const rows = rowsOf(page);

test("160 rows, numbered 1 to 160 in order", () => {
  assert.deepEqual(rows.map((r) => r.n), Array.from({ length: 160 }, (_, i) => i + 1));
});

test("the addresses are the app's own wherever it knows them", () => {
  for (const { n, address } of rows) {
    const known = [PUZZLE_ADDRESSES.get(n), PRACTICE_ADDRESSES.get(n), PUZZLE_PUBKEYS.get(n)?.address];
    for (const a of known) if (a) assert.equal(address, a, `puzzle ${n}`);
  }
});

test("Kangaroo, Scan and Practice are on the right rows", () => {
  const open = rows.filter((r) => r.status === "Unsolved");
  const numbers = (list) => list.map((r) => r.n);
  assert.deepEqual(numbers(rows.filter((r) => r.app === "Kangaroo")), numbers(open.filter((r) => PUZZLE_PUBKEYS.has(r.n))));
  assert.deepEqual(numbers(rows.filter((r) => r.app === "Scan")), numbers(open.filter((r) => r.n >= 71 && r.n <= 120)));
  assert.deepEqual(numbers(rows.filter((r) => r.app === "Practice")), [39]);
});

test("the summary's count and total match the rows", () => {
  const open = rows.filter((r) => r.status === "Unsolved");
  const sats = (s) => Math.round(Number(s.replace(" BTC", "")) * 1e8);
  const [, count, total] = page.match(/<p class="puzzle-summary">(\d+) of 160 unsolved as of .*?, holding ([\d.]+) BTC\.<\/p>/);
  assert.equal(Number(count), open.length);
  assert.equal(sats(total), open.reduce((sum, r) => sum + sats(r.prize), 0));
});

test("render() gives statuses and labels from made-up balances", () => {
  const outputs = Array.from({ length: 160 }, (_, i) => ({ scriptpubkey_address: `addr-${i + 1}-made-up` }));
  const balances = new Array(160).fill(0);
  balances[70] = 71 * 9900000;        // just enough to count as unsolved
  balances[71] = 72 * 9900000 - 1;    // one sat short
  balances[139] = 1400000000;
  const html = render({ outputs, balances, date: "2027-01-02" }), made = rowsOf(html);
  const cells = (n) => { const r = made[n - 1]; return [r.status, r.prize, r.key, r.app]; };
  assert.deepEqual(cells(71), ["Unsolved", "7.029 BTC", "Not known", "Scan"]);
  assert.deepEqual(cells(72), ["Solved", "—", "—", "—"]);
  assert.deepEqual(cells(140), ["Unsolved", "14 BTC", "On chain", "Kangaroo"]);
  assert.deepEqual(cells(39), ["Solved", "—", "—", "Practice"]);
  assert.equal(made[70].head, '<a href="../puzzle-71/">71</a>');
  assert.equal(made[139].head, '<a href="../puzzle-140/">140</a>');
  assert.ok(html.includes('2 of 160 unsolved as of <time datetime="2027-01-02">January 2, 2027</time>, holding 21.029 BTC.'));
});

test("splice() replaces only what is between the markers, and throws without them", () => {
  assert.equal(splice(`a${START_MARK}old${END_MARK}b`, "new"), `a${START_MARK}new${END_MARK}b`);
  for (const html of ["", `a${START_MARK}b`, `a${END_MARK}b`, `${END_MARK}${START_MARK}`]) assert.throws(() => splice(html, "x"), /markers/);
});

test("its CSP is /puzzle-140/'s", () => {
  const csp = (html) => html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/)[0];
  assert.equal(csp(page), csp(read("puzzle-140/index.html")));
});

test("the home, kangaroo, puzzle 140, puzzle 71 and FAQ pages link to it, and the sitemap lists it", () => {
  for (const p of ["kangaroo/index.html", "puzzle-140/index.html", "puzzle-71/index.html", "faq/index.html"])
    assert.ok(read(p).includes('href="../puzzles/"'), p);
  assert.equal(read("index.html").match(/href="puzzles\/"/g)?.length, 2, "index.html: the Kangaroo mode row and the footer");
  assert.ok(page.includes(`<link rel="canonical" href="${URL_ALL}">`));
  assert.ok(read("sitemap.xml").includes(`<loc>${URL_ALL}</loc>`));
});
