// The /puzzle-140/ page against what the app knows: its address and public key, the range and the expected work, the
// links that lead to it, and the head it shares with /puzzle-71/.
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { PUZZLE_PUBKEYS } from "../app/src/puzzle-pubkeys.js";
import { bigSqrt } from "../app/src/kangaroo.js";

const read = (p) => readFileSync(new URL(`../site/${p}`, import.meta.url), "utf8");
const page = read("puzzle-140/index.html");
const URL_140 = "https://btcpuzzlebox.github.io/btc-puzzle-box/puzzle-140/";
const row = (id) => page.match(new RegExp(`<div id="${id}">(.*?)</div>`))[1];
const codes = (id) => [...row(id).matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map((m) => m[1]);

test("the address and public key are the app's own for puzzle 140", () => {
  const { address, pubkey } = PUZZLE_PUBKEYS.get(140);
  assert.deepEqual(codes("address"), [address]);
  assert.deepEqual(codes("public-key"), [pubkey]);
});

test("the range ends are 2^139 and 2^140 - 1, in hex and in decimal", () => {
  const ends = [2n ** 139n, 2n ** 140n - 1n];
  assert.deepEqual(codes("range-hex"), ends.map((n) => `0x${n.toString(16)}`));
  assert.deepEqual(codes("range-decimal"), ends.map(String));
});

test("the expected work is what the Kangaroo panel shows", () => {
  const expected = ((14n * bigSqrt(2n ** 139n)) / 10n).toLocaleString("en-US");
  assert.ok(row("expected-work").includes(`${expected} jumps`));
  const big = page.match(/<p class="range-num"[^>]*>(.*?)<\/p>/)[1].replace(/<[^>]+>/g, "");
  assert.equal(big, expected);
});

test("canonical, og:url, twitter:url and the sitemap name the page", () => {
  assert.ok(page.includes(`<link rel="canonical" href="${URL_140}">`));
  assert.ok(page.includes(`<meta property="og:url" content="${URL_140}">`));
  assert.ok(page.includes(`<meta name="twitter:url" content="${URL_140}">`));
  assert.ok(read("sitemap.xml").includes(`<loc>${URL_140}</loc>`));
});

test("the kangaroo, puzzle 71, FAQ and home pages link to it", () => {
  for (const p of ["kangaroo/index.html", "puzzle-71/index.html", "faq/index.html"])
    assert.ok(read(p).includes('href="../puzzle-140/"'), p);
  assert.ok(read("index.html").includes('href="puzzle-140/"'), "index.html");
});

test("its CSP is /puzzle-71/'s", () => {
  const csp = (html) => html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/)[0];
  assert.equal(csp(page), csp(read("puzzle-71/index.html")));
});
