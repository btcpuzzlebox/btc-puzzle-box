#!/usr/bin/env node
// Regenerates the table on site/puzzles/index.html from the blockchain: all 160 puzzles, with the address the 2015
// transaction pays each one and what that address holds today. Only the part between the two markers is rewritten.
// Public GETs only, to mempool.space or blockstream.info: one txid, then the 160 addresses, one at a time.
//
//   node scripts/capture-puzzle-table.mjs            rewrites the table
//   node scripts/capture-puzzle-table.mjs --check    verifies the committed table's addresses and "In the app" column
//                                                    against the chain and the app, writes nothing (the balances are
//                                                    taken from the page, not asked again)
//
// A run can take a quarter of an hour: the explorer may stop answering for a while, and the script waits it out.
// A balance that still fails after its retries writes nothing: a half-filled table is never committed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyFundingTx, PUZZLE_TXID } from "./capture-puzzles.mjs";
import { PUZZLES, PRACTICE_PUZZLE } from "../app/src/puzzle-table.js";
import { PUZZLE_PUBKEYS } from "../app/src/puzzle-pubkeys.js";

export const COUNT = 160;   // 161-256 had their prizes moved by the creator in 2017
export const START_MARK = "<!-- puzzle-table:start -->", END_MARK = "<!-- puzzle-table:end -->";
const UNSOLVED_SATS_PER_BIT = 9900000;   // unsolved while address N holds at least N x 0.099 BTC
const OWN_PAGES = new Map([[71, "../puzzle-71/"], [140, "../puzzle-140/"]]);
const here = path.dirname(fileURLToPath(import.meta.url)), OUT = path.join(here, "..", "site", "puzzles", "index.html");

const btc = (sats) => (sats / 1e8).toFixed(8).replace(/\.?0+$/, "");
const longDate = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });

const inApp = (n, unsolved) => {
  if (n === PRACTICE_PUZZLE) return "Practice";
  const p = unsolved && PUZZLES.get(n);
  return !p ? "—" : p.method === "scan" ? "Scan" : "Kangaroo";
};

// balances[n - 1] is what puzzle n's address holds, in sats
export const render = ({ outputs, balances, date }) => {
  const rows = [];
  let open = 0, total = 0;
  for (let n = 1; n <= COUNT; n++) {
    const address = outputs[n - 1].scriptpubkey_address, sats = balances[n - 1];
    const unsolved = sats >= n * UNSOLVED_SATS_PER_BIT;
    if (unsolved) { open++; total += sats; }
    const page = unsolved && OWN_PAGES.get(n);
    const cells = [
      unsolved ? "Unsolved" : "Solved",
      unsolved ? `${btc(sats)} BTC` : "—",
      !unsolved ? "—" : PUZZLE_PUBKEYS.has(n) ? "On chain" : "Not known",
      inApp(n, unsolved),
      `<a href="https://mempool.space/address/${address}" title="${address}" translate="no">${address.slice(0, 8)}…${address.slice(-4)}</a>`,
    ];
    rows.push(`      <tr${unsolved ? ' class="unsolved"' : ""}><th scope="row">${page ? `<a href="${page}">${n}</a>` : n}</th>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`);
  }
  return `
  <p class="puzzle-summary">${open} of ${COUNT} unsolved as of <time datetime="${date}">${longDate(date)}</time>, holding ${btc(total)} BTC.</p>
  <div class="table-wrap">
    <table class="puzzle-table">
      <caption>Bitcoin puzzles #1 to #${COUNT}</caption>
      <thead>
      <tr><th scope="col">#</th><th scope="col">Status</th><th scope="col">Prize</th><th scope="col">Public key</th><th scope="col">In the app</th><th scope="col">Address</th></tr>
      </thead>
      <tbody>
${rows.join("\n")}
      </tbody>
    </table>
  </div>
  `;
};

// where the generated part begins and ends in the page
const region = (html) => {
  const from = html.indexOf(START_MARK), to = html.indexOf(END_MARK);
  if (from < 0 || to < 0) throw new Error("the puzzle-table markers are missing");
  if (to < from) throw new Error("the puzzle-table markers are out of order");
  return [from + START_MARK.length, to];
};
export const splice = (html, inner) => {
  const [from, to] = region(html);
  return html.slice(0, from) + inner + html.slice(to);
};

// what --check takes from the page itself: the date and the balances (a solved row shows none, and renders the same at 0)
const committed = (inner) => {
  const date = inner.match(/<time datetime="(\d{4}-\d{2}-\d{2})">/);
  if (!date) throw new Error("the page has no date in its summary line");
  const balances = new Array(COUNT).fill(0);
  for (const m of inner.matchAll(/<th scope="row">(?:<a [^>]*>)?(\d+)(?:<\/a>)?<\/th><td>Unsolved<\/td><td>([\d.]+) BTC<\/td>/g))
    balances[Number(m[1]) - 1] = Math.round(Number(m[2]) * 1e8);
  return { date: date[1], balances };
};

// Two explorers with the same API. Partway through the 160 one of them can answer 429 and then drop connections for a
// quarter of an hour or more, so a lookup it refuses goes to the other, and the run stays with whichever answered last.
// Only when both refuse does it wait, and the last wait is long.
export const EXPLORERS = ["https://mempool.space/api", "https://blockstream.info/api"];
const RETRY_WAITS_S = [5, 120, 600];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let current = 0;
const getJson = async (route) => {
  for (let retry = 0; ; retry++) {
    let failed = "";
    for (let k = 0; k < EXPLORERS.length; k++) {
      const at = (current + k) % EXPLORERS.length;
      try {
        const r = await fetch(`${EXPLORERS[at]}${route}`, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const json = await r.json();
        current = at;
        return json;
      } catch (e) {
        failed = `${EXPLORERS[at]}${route}: ${e.message}`;
        console.log(`${failed}${k + 1 < EXPLORERS.length ? ", asking the next explorer" : ""}`);
      }
    }
    if (retry === RETRY_WAITS_S.length) throw new Error(failed);
    console.log(`every explorer refused: trying again in ${RETRY_WAITS_S[retry]} s`);
    await sleep(RETRY_WAITS_S[retry] * 1000);
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const { TARGET_ADDRESS } = await import("../app/src/config.js");
  const outputs = verifyFundingTx(await getJson(`/tx/${PUZZLE_TXID}`), TARGET_ADDRESS);
  const html = fs.readFileSync(OUT, "utf8");
  if (process.argv.includes("--check")) {
    const inner = html.slice(...region(html));
    const want = render({ outputs, ...committed(inner) }).split("\n"), have = inner.split("\n");
    const at = want.findIndex((line, i) => line !== have[i]);
    if (at >= 0 || want.length !== have.length) {
      console.error("site/puzzles/index.html does NOT match the chain and the app");
      if (at >= 0) console.error(`page:     ${have[at]?.trim()}\nexpected: ${want[at].trim()}`);
      process.exit(1);
    }
    console.log(`site/puzzles/index.html matches transaction ${PUZZLE_TXID} and the app`);
  } else {
    region(html);   // no markers: stop now, not after a quarter of an hour of fetching
    const balances = [];
    for (let n = 1; n <= COUNT; n++) {
      await sleep(500);
      const { chain_stats: s } = await getJson(`/address/${outputs[n - 1].scriptpubkey_address}`);
      const sats = s?.funded_txo_sum - s?.spent_txo_sum;
      if (!Number.isSafeInteger(sats)) throw new Error(`no balance in the answer for puzzle ${n}`);
      balances.push(sats);
    }
    const inner = render({ outputs, balances, date: new Date().toISOString().slice(0, 10) });
    fs.writeFileSync(OUT, splice(fs.readFileSync(OUT, "utf8"), inner));   // read again: the page may have been edited during the run
    console.log(`wrote ${OUT}: ${inner.match(/<p class="puzzle-summary">(.*?)<\/p>/)[1].replace(/<[^>]+>/g, "")}`);
  }
}
