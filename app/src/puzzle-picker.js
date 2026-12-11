// The puzzle picker on the main page, and everything on the page that depends on which puzzle is searched
// (headline amount, labels, odds, the odds race). Switching reloads the page: config.js reads the choice at load,
// so every module (search, claim, claim watch) sees one consistent target.
import { PUZZLES } from "./puzzle-table.js";
import { PUZZLE_NUMBER, TARGET_ADDRESS } from "./config.js";
import { loadBalances, choosePuzzle, captureUtxos } from "./puzzle-select.js";
import { shortTime, liveRung } from "./odds-race.js";
import { isBrowserMode } from "./browser-mode.js";

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const sup = (n) => String(n).split("").map((d) => SUP[+d]).join("");
const btc = (sats) => {
  const v = Number(sats) / 1e8;
  return v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2).replace(/0$/, "") : v.toFixed(4);
};

// odds race: the rungs' times for #71 at their fixed speeds, scaled to this puzzle's keyspace (doubles per puzzle)
const ladder = (years) => {
  const days = years * 365.25;
  if (days < 1) return shortTime(days * 86400);
  if (days < 60) return `~${Math.round(days)} days`;
  const months = days / 30.44;
  if (months < 22) return `~${Math.round(months)} months`;
  if (years < 1000) return `~${Math.round(years)} yrs`;
  for (const [v, u] of [[1e18, "E"], [1e15, "P"], [1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (years >= v) { const q = years / v; return `~${q < 10 ? q.toFixed(1) : Math.round(q)}${u} yrs`; }
  }
  return `~${Math.round(years)} yrs`;
};
const keyspaceWords = (n) => {
  const keys = 2 ** (n - 1);
  for (const [v, w] of [[1e33, "decillion"], [1e30, "nonillion"], [1e27, "octillion"], [1e24, "septillion"], [1e21, "sextillion"]]) {
    if (keys >= v) return `~${(keys / v).toFixed(keys / v < 10 ? 2 : 0)} ${w} keys`;
  }
  return `${keys.toLocaleString()} keys`;
};

const setText = (id, t) => { const e = document.getElementById(id); if (e) e.textContent = t; };

// The practice puzzle looks like any other; these say that it is solved and that claiming is disabled.
const applyPracticeText = (n) => {
  const warn = document.getElementById("practice-warning");
  if (warn) { warn.textContent = `Puzzle #${n} is already solved. For practice only: claiming is disabled, so a key found here pays nothing.`; warn.hidden = false; }
  for (const e of document.querySelectorAll("[data-practice]")) e.textContent = e.dataset.practice;
  setText("faq-puzzle-h", `What's Puzzle ${n}?`);
  setText("faq-puzzle-p", `Puzzle ${n} of the Bitcoin Puzzle funded in 2015. It is already solved, and is here so you can watch a search find a key. Address: ${PUZZLES.get(n).address}.`);
};

// odds race rungs: the #71 times scale by 2^(n-71)
const scaleRace = (n) => {
  const scale = 2 ** (n - 71);
  for (const row of document.querySelectorAll(".race-row:not(.race-live)")) {
    const f = row.querySelector(".race-fill"), v = row.querySelector(".race-val");
    if (!f || !v) continue;
    if (!f.dataset.years71) f.dataset.years71 = f.dataset.years;
    const y = parseFloat(f.dataset.years71) * scale;
    f.dataset.years = String(y);
    v.textContent = ladder(y);
  }
  if (n < 71) liveRung.rescale();   // the bars' widths in the page are #71's
};

export const applyPuzzleText = (n = PUZZLE_NUMBER, sats = null) => {
  const amount = sats === null ? null : `${btc(sats)} BTC`;
  setText("puzzle-eyebrow", `Puzzle ${n}, funded in 2015, ${sats === 0n ? "empty or already solved" : "still unsolved"}`);
  if (amount) setText("prize-amount", amount);
  const kangaroo = PUZZLES.has(n) && PUZZLES.get(n).method === "kangaroo";
  // the odds in one plain sentence: how many keys, and what the bars measure
  const keys = keyspaceWords(n).replace(/ keys$/, "");
  setText("odds-note", kangaroo
    ? `The key is one of ${keys} (2${sup(n - 1)}). The bars are for trying keys one by one; with its public key, kangaroo needs about 2${sup(Math.round((n - 1) / 2 + 1))} jumps instead.`
    : `How long until an even chance of finding the key, out of ${keys}.`);
  setText("faq-puzzle-h", `What's Puzzle ${n}?`);
  setText("faq-puzzle-p", `A wallet the Bitcoin Puzzle creator funded on purpose in 2015 as a public, solvable challenge (puzzle ${n} of 256). ` +
    `Its key is somewhere between 2${sup(n - 1)} and 2${sup(n)}. Verify the address on-chain anytime: ${TARGET_ADDRESS}.`);
  document.title = `BTC Puzzle Box: crack Bitcoin Puzzle ${n}${amount ? ` for ${amount}` : ""}`;
  scaleRace(n);
  if (PUZZLES.has(n) && PUZZLES.get(n).practice) applyPracticeText(n);   // last: it replaces some of the texts above
};

export const initPuzzlePicker = ({ storage = window.localStorage, isSearching = () => false, bundled = () => [], log = () => {} } = {}) => {
  const sel = document.getElementById("puzzle-select"), note = document.getElementById("puzzle-pick-note");
  if (!sel) return;
  const say = (t, bad = false) => { note.textContent = t || ""; note.classList.toggle("bad", !!bad); };
  const balances = new Map();
  const label = (n) => {
    if (PUZZLES.get(n).practice) return `#${n} · already solved, claim disabled${n === PUZZLE_NUMBER ? "  (searching this)" : ""}`;
    const b = balances.get(n);
    const how = PUZZLES.get(n).method === "kangaroo" ? (isBrowserMode() ? " · needs the desktop app" : " · kangaroo") : "";
    return `#${n} · ${b === undefined ? "…" : b === null ? "balance unknown" : b === 0n ? "solved / empty" : `${btc(b)} BTC`}${how}${n === PUZZLE_NUMBER ? "  (searching this)" : ""}`;
  };
  const practiceGroup = document.createElement("optgroup"); practiceGroup.label = "Practice (already solved)";
  const realGroup = document.createElement("optgroup"); realGroup.label = "Real puzzles";
  sel.append(practiceGroup, realGroup);   // practice first in the list; the choice itself still defaults to #71
  for (const [n, { practice }] of PUZZLES) {
    const o = document.createElement("option"); o.value = String(n); o.textContent = label(n); (practice ? practiceGroup : realGroup).append(o);
    if (isBrowserMode() && PUZZLES.get(n).method === "kangaroo") o.disabled = true;   // kangaroo needs the desktop app's native engine
  }
  sel.value = String(PUZZLE_NUMBER);
  applyPuzzleText(PUZZLE_NUMBER);
  if (PUZZLE_NUMBER !== 71) setText("prize-amount", "… BTC");   // the page's built-in figures are #71's: wait for the live balance

  loadBalances({ storage, onEach: (n, sats) => {
    balances.set(n, sats);
    const o = sel.querySelector(`option[value="${n}"]`);
    if (o) { o.textContent = label(n); o.disabled = (sats === 0n && n !== PUZZLE_NUMBER && !PUZZLES.get(n).practice) || (isBrowserMode() && PUZZLES.get(n).method === "kangaroo"); }
    if (n === PUZZLE_NUMBER && sats !== null) applyPuzzleText(n, sats);
  } }).then(() => {
    const cur = balances.get(PUZZLE_NUMBER);
    if (cur === 0n && !PUZZLES.get(PUZZLE_NUMBER).practice) say(`Puzzle #${PUZZLE_NUMBER} has no balance left: it was solved or emptied. Pick another one.`, true);
  }).catch(() => {});

  // keep the cached prize outputs of a non-bundled puzzle fresh (a claim still fetches them live at hit time)
  if (!PUZZLES.get(PUZZLE_NUMBER).practice && !bundled(TARGET_ADDRESS).length) {
    captureUtxos(TARGET_ADDRESS, { storage }).then((r) => log(`puzzle #${PUZZLE_NUMBER} UTXOs: ${r.note}`)).catch(() => {});
  }

  const onChange = async () => {
    const n = Number(sel.value);
    if (n === PUZZLE_NUMBER) return;
    if (isSearching()) { sel.value = String(PUZZLE_NUMBER); say("Stop the search first, then pick another puzzle.", true); return; }
    sel.disabled = true; say(`Preparing puzzle #${n}: fetching and verifying its prize outputs…`);
    const r = await choosePuzzle(n, { storage, bundled, onTry: (host) => say(`Preparing puzzle #${n}: fetching and verifying its prize outputs from ${host}…`) });
    sel.disabled = false;
    if (!r.ok) { sel.value = String(PUZZLE_NUMBER); say(r.why, true); return; }
    say(`Switching to puzzle #${n}…`);
    location.reload();
  };
  sel.addEventListener("change", onChange);
  return {
    balances: () => new Map(balances),
    // the same path as choosing in the list (stop check, prize outputs fetched and verified, then reload)
    switchTo: (n) => { if (!PUZZLES.has(n)) return; sel.value = String(n); onChange(); },
  };
};
