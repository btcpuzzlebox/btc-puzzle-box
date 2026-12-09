// Achievements (the Achievements tab): milestones of the search, kept in this browser's storage. Other modules report
// what happened with noteFact(); this module keeps the running totals (search time, puzzles searched), unlocks what
// the facts earn, shows a short toast for each new one and draws the tab. Nothing here touches the search: noteFact
// never throws, because it is called from the search's progress handler.
//
// facts (any subset): { searching: bool, puzzle, method: "scan" | "kangaroo", lifetimeKeys: bigint | number,
//   share: the searched share of the puzzle's range, drillOk, vanityFound: count, benchmarked,
//   kangarooRun: an id that changes with every search start, jumpsSession: the kangaroo jumps of that run (bigint string),
//   closestBits: the best closest call (matching leading hash bits) of a real puzzle, never the practice one (the store keeps
//   the best), closestTwin: a closest call's address starts with the same 4 characters as the target's (real puzzles
//   only), streamAddress: a key-stream address, checked when it is noted and never stored, date: { month, day } }
// Every achievement has a tier (Common to Mythic) and a figure: its odds, or the effort on a laptop RTX 4050 (about
// 3.3e8 keys a second on puzzle #71). Hidden ones show as ??? with their tier until earned.
// A kangaroo jump counts like a key checked toward the four key milestones, and only there (lifetimeKeys stays scan-only).

import { PRACTICE_PUZZLE } from "./puzzle-table.js";

const STORE_KEY = "puzzlebox.achievements";
const GAP_MS = 60_000;      // a progress gap longer than this ends a session (sleep, a stop the page missed)
const SAVE_EVERY_MS = 15_000;
const DAY = 86400;

const big = (v) => { try { return BigInt(v); } catch { return 0n; } };
const keysSum = (f) => big(f.lifetimeKeys) + big(f.jumps);
const keysAt = (n) => ({ need: (f) => keysSum(f) >= n, progress: (f) => Math.min(1, Number(keysSum(f)) / Number(n)) });
const secondsAt = (field, n) => ({ need: (f) => (f[field] || 0) >= n, progress: (f) => Math.min(1, (f[field] || 0) / n) });

const closestAt = (bits) => ({ need: (f) => (f.closestBits || 0) >= bits, progress: (f) => Math.min(1, (f.closestBits || 0) / bits) });

export const TIERS = ["Common", "Rare", "Epic", "Legendary", "Mythic"];

// tier and figure per achievement: the one table to change
export const TIER_TABLE = {
  "first-search": ["Common", "Takes a minute"],
  "keys-1e9": ["Common", "About 3 seconds on a laptop RTX 4050"],
  "keys-1e12": ["Rare", "About 50 minutes on a laptop RTX 4050"],
  "keys-1e15": ["Epic", "About 5 weeks on a laptop RTX 4050"],
  "keys-1e17": ["Mythic", "About 10 years on a laptop RTX 4050"],
  "one-in-a-million": ["Epic", "Odds: 1 in a million"],
  "marathon": ["Rare", "24 hours on end"],
  "week": ["Rare", "7 days of searching"],
  "month": ["Epic", "30 days of searching"],
  "night-owl": ["Common", "One night, between midnight and 5"],
  "explorer": ["Common", "Three puzzles, a minute each"],
  "kangaroo": ["Common", "A few minutes, on a public-key puzzle"],
  "drill": ["Common", "A few minutes"],
  "benchmark": ["Common", "A minute"],
  "vanity": ["Rare", "Seconds for a short pattern, years for a long one"],
  "close-36": ["Common", "Odds: 1 in 69 billion keys"],
  "close-42": ["Rare", "Odds: 1 in 4.4 trillion keys"],
  "close-46": ["Epic", "Odds: 1 in 70 trillion keys"],
  "close-50": ["Legendary", "Odds: 1 in 1.1 quadrillion keys"],
  "close-54": ["Mythic", "Odds: 1 in 18 quadrillion keys"],
  "signature": ["Rare", "Odds: about 1 in 6,000 addresses"],
  "boxed": ["Epic", "Odds: 1 in 195,112 addresses"],
  "twin": ["Common", "Any closest call of 30 bits or more"],
  "anniversary": ["Rare", "One day a year"],
  "counting-up": ["Rare", "About 4 days on a laptop RTX 4050"],
};

// mark: the short text on the badge. tier and figure come from TIER_TABLE (below the list).
const ENTRIES = [
  { id: "first-search", mark: "GO", title: "First light", how: "Start your first search.", need: (f) => !!f.searching },
  { id: "keys-1e9", mark: "1B", title: "Billion", how: "Check a billion keys, or make a billion kangaroo jumps, across all your searches.", ...keysAt(10n ** 9n) },
  { id: "keys-1e12", mark: "1T", title: "Trillion", how: "Check a trillion keys, or make a trillion kangaroo jumps.", ...keysAt(10n ** 12n) },
  { id: "keys-1e15", mark: "1Q", title: "Quadrillion", how: "Check a quadrillion keys, or make a quadrillion kangaroo jumps: about five weeks on a laptop GPU.", ...keysAt(10n ** 15n) },
  { id: "keys-1e17", mark: "100Q", title: "Deep space", how: "Check a hundred quadrillion keys, or make as many kangaroo jumps: years of searching.", ...keysAt(10n ** 17n) },
  { id: "one-in-a-million", mark: "1:1M", title: "One in a million", how: "Search a millionth of the puzzle's range: your odds reach 1 in a million.",
    need: (f) => (f.share || 0) >= 1e-6, progress: (f) => Math.min(1, (f.share || 0) / 1e-6) },
  { id: "marathon", mark: "24h", title: "Marathon", how: "Search for 24 hours without stopping.", ...secondsAt("longestSession", DAY) },
  { id: "week", mark: "7d", title: "A week of searching", how: "Search for seven days in all.", ...secondsAt("totalSeconds", 7 * DAY) },
  { id: "month", mark: "30d", title: "Devoted", how: "Search for thirty days in all.", ...secondsAt("totalSeconds", 30 * DAY) },
  { id: "night-owl", mark: "3am", title: "Night owl", how: "Be searching between midnight and 5 in the morning.",
    need: (f) => !!f.searching && f.hour >= 0 && f.hour < 5 },
  { id: "explorer", mark: "3P", title: "Explorer", how: "Search three different puzzles.", need: (f) => (f.puzzles || []).length >= 3,
    progress: (f) => Math.min(1, (f.puzzles || []).length / 3) },
  { id: "kangaroo", mark: "K", title: "Kangaroo rider", how: "Run a kangaroo search on a public-key puzzle.", need: (f) => !!f.searching && f.method === "kangaroo" },
  { id: "drill", mark: "OK", title: "Fire drill", how: "Pass the claim drill (Manage backup and drill).", need: (f) => !!f.drillOk },
  { id: "benchmark", mark: "B", title: "Tuned", how: "Run the benchmark in Options.", need: (f) => !!f.benchmarked },
  { id: "vanity", mark: "V", title: "Vanity", how: "Find a vanity address.", need: (f) => (f.vanityFound || 0) >= 1 },
  // closest calls: the best of all real puzzles (never the practice puzzle), in matching leading bits of the hash
  { id: "close-36", mark: "36b", title: "Lookalike", how: "Get a closest call of 36 bits.", ...closestAt(36) },
  { id: "close-42", mark: "42b", title: "Close shave", how: "Get a closest call of 42 bits.", ...closestAt(42) },
  { id: "close-46", mark: "46b", title: "Near miss", how: "Get a closest call of 46 bits.", ...closestAt(46) },
  { id: "close-50", mark: "50b", title: "Whisker", how: "Get a closest call of 50 bits.", ...closestAt(50) },
  { id: "close-54", mark: "54b", title: "Eclipse", how: "Get a closest call of 54 bits.", ...closestAt(54) },
  // hidden until earned
  { id: "signature", mark: "BTC", hidden: true, title: "Signature", how: "See an address with BTC in it go by in the live key stream.",
    need: (f) => typeof f.streamAddress === "string" && f.streamAddress.includes("BTC") },
  { id: "boxed", mark: "1Box", hidden: true, title: "Boxed", how: "See an address that starts with 1Box go by in the live key stream.",
    need: (f) => typeof f.streamAddress === "string" && f.streamAddress.startsWith("1Box") },
  { id: "twin", mark: "=4", hidden: true, title: "Twin", how: "Get a closest call whose address starts with the same 4 characters as the puzzle's.",
    need: (f) => !!f.closestTwin },
  { id: "anniversary", mark: "15/1", hidden: true, title: "Anniversary", how: "Be searching on 15 January.",
    need: (f) => !!f.searching && !!f.date && f.date.month === 1 && f.date.day === 15 },
  { id: "counting-up", mark: "123T", hidden: true, title: "Counting up", how: "Pass 123,456,789,012,345 keys checked in all, while searching.",
    need: (f) => !!f.searching && big(f.lifetimeKeys) > 123456789012345n },
];
export const ACHIEVEMENTS = ENTRIES.map((a) => ({ ...a, tier: TIER_TABLE[a.id][0], figure: TIER_TABLE[a.id][1] }));

// The store, pure enough to test: { unlocked: { [id]: ms }, totalSeconds, longestSession, puzzles: [n], lifetimeKeys, share, jumps }
export function createAchievements({ storage = globalThis.localStorage, now = () => Date.now(), hour = () => new Date().getHours(),
  date = () => { const d = new Date(); return { month: d.getMonth() + 1, day: d.getDate() }; } } = {}) {
  let st = { unlocked: {}, totalSeconds: 0, longestSession: 0, puzzles: [], lifetimeKeys: "0", share: 0, jumps: "0", closestBits: 0 };
  try {
    // each field only if it has the right shape, so one bad field does not cost the rest
    const s = JSON.parse(storage.getItem(STORE_KEY) || "null");
    if (s && typeof s === "object") {
      const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
      if (s.unlocked && typeof s.unlocked === "object") for (const [k, v] of Object.entries(s.unlocked)) if (typeof v === "number") st.unlocked[k] = v;
      st.totalSeconds = num(s.totalSeconds); st.longestSession = num(s.longestSession); st.share = num(s.share);
      if (Array.isArray(s.puzzles)) st.puzzles = s.puzzles.filter(Number.isInteger);
      if (big(s.lifetimeKeys) > 0n) st.lifetimeKeys = String(big(s.lifetimeKeys));
      if (big(s.jumps) > 0n) st.jumps = String(big(s.jumps));
      if (Number.isInteger(s.closestBits) && s.closestBits > 0 && s.closestBits <= 160) st.closestBits = s.closestBits;
    }
  } catch { /* storage off or corrupt: start afresh */ }
  let lastSeen = 0, session = 0, savedAt = 0, latest = {}, lastRun, lastJumps = 0n;

  const save = (force) => {
    if (!force && now() - savedAt < SAVE_EVERY_MS) return;
    savedAt = now();
    try { storage.setItem(STORE_KEY, JSON.stringify(st)); } catch { /* storage off: kept for this session only */ }
  };

  return {
    // record what happened; answers the achievements it unlocked, newest first
    note(facts = {}) {
      const t = now();
      if (facts.searching) {
        if (lastSeen && t - lastSeen <= GAP_MS) { const d = (t - lastSeen) / 1000; session += d; st.totalSeconds += d; }
        else session = 0;
        lastSeen = t;
        st.longestSession = Math.max(st.longestSession, session);
        if (Number.isInteger(facts.puzzle) && !st.puzzles.includes(facts.puzzle)) st.puzzles.push(facts.puzzle);
      } else if (facts.searching === false) { lastSeen = 0; session = 0; }
      if (facts.lifetimeKeys !== undefined && big(facts.lifetimeKeys) > big(st.lifetimeKeys)) st.lifetimeKeys = String(big(facts.lifetimeKeys));
      if (facts.kangarooRun !== undefined && facts.jumpsSession !== undefined) {
        // each run's jumps once: only what grew since the last note (a lower number means the runner restarted its counter)
        if (facts.kangarooRun !== lastRun) { lastRun = facts.kangarooRun; lastJumps = 0n; }
        const j = big(facts.jumpsSession);
        st.jumps = String(big(st.jumps) + (j >= lastJumps ? j - lastJumps : j));
        lastJumps = j;
      }
      if (typeof facts.share === "number" && facts.share > (st.share || 0)) st.share = facts.share;
      // the practice puzzle's closest call never counts (a fact that names it is ignored, as is a twin of it)
      const practice = facts.puzzle === PRACTICE_PUZZLE;
      if (Number.isInteger(facts.closestBits) && facts.closestBits <= 160 && !practice && facts.closestBits > st.closestBits) st.closestBits = facts.closestBits;
      // one-off facts are looked at when noted and not kept: the next note starts without them
      const { streamAddress, closestTwin, ...kept } = facts;
      latest = { ...latest, ...kept };
      const f = { ...latest, ...st, hour: hour(), date: facts.date || date(), streamAddress, closestTwin: !!closestTwin && !practice };
      const fresh = [];
      for (const a of ACHIEVEMENTS) {
        if (st.unlocked[a.id]) continue;
        let ok = false; try { ok = a.need(f); } catch { ok = false; }
        if (ok) { st.unlocked[a.id] = t; fresh.push(a); }
      }
      save(fresh.length > 0);
      return fresh;
    },
    // every achievement with when it was earned (null: not yet) and, for a counted one, how far along it is (0..1)
    list() {
      const f = { ...latest, ...st, hour: hour(), date: date() };
      return ACHIEVEMENTS.map((a) => {
        let p = null; try { p = a.progress ? a.progress(f) : null; } catch { p = null; }
        const at = st.unlocked[a.id] || null;
        const hidden = !!a.hidden && !at;   // not earned: nothing but the tier says what it is
        return { id: a.id, mark: hidden ? "?" : a.mark, title: hidden ? "???" : a.title, how: hidden ? "Hidden: keep searching." : a.how, at, progress: at ? 1 : hidden ? null : p,
                 tier: a.tier, figure: a.figure, hidden: !!a.hidden };
      });
    },
    flush: () => save(true),
  };
}

// ---------------------------------------------------------------- the page: the tab and the toast
const hasDom = typeof document !== "undefined";
let store = null;
const getStore = () => { if (!store) store = createAchievements(); return store; };

function render() {
  const grid = hasDom && document.getElementById("ach-grid");
  if (!grid) return;
  const items = getStore().list();
  const done = items.filter((a) => a.at).length;
  document.getElementById("ach-count").textContent = `${done} of ${items.length} earned`;
  // earned ones on top (the sort is stable, so each group keeps its catalogue order)
  const ordered = [...items].sort((x, y) => (y.at ? 1 : 0) - (x.at ? 1 : 0));
  grid.replaceChildren(...ordered.map((a) => {
    const li = document.createElement("li");
    li.className = `ach${a.at ? " is-earned" : ""}`;
    const mark = Object.assign(document.createElement("span"), { className: "ach-mark", textContent: a.mark });
    mark.setAttribute("aria-hidden", "true");
    const body = Object.assign(document.createElement("div"), { className: "ach-body" });
    li.dataset.tier = a.tier.toLowerCase();
    body.append(Object.assign(document.createElement("h3"), { className: "ach-title", textContent: a.title }),
      Object.assign(document.createElement("p"), { className: "ach-tier", textContent: `${a.tier}: ${a.figure}` }),
      Object.assign(document.createElement("p"), { className: "ach-how", textContent: a.at ? `${a.how} Earned ${new Date(a.at).toLocaleDateString()}.` : a.how }));
    if (!a.at && typeof a.progress === "number" && a.progress > 0) {
      const bar = Object.assign(document.createElement("div"), { className: "ach-bar" });
      bar.setAttribute("role", "progressbar"); bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100");
      const pct = Math.max(1, Math.floor(a.progress * 100));
      bar.setAttribute("aria-valuenow", String(pct)); bar.setAttribute("aria-label", `${a.title}: ${pct}%`);
      bar.append(Object.assign(document.createElement("span"), { style: `width:${pct}%` }));
      body.append(bar);
    }
    li.append(mark, body);
    return li;
  }));
}

let toastTimer = null;
function toast(list) {
  const el = hasDom && document.getElementById("ach-toast");
  if (!el || !list.length) return;
  el.querySelector("#ach-toast-text").textContent = list.length === 1 ? list[0].title : `${list[0].title} and ${list.length - 1} more`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 8000);
}

let renderedAt = 0;
export function noteFact(facts) {
  try {
    const fresh = getStore().note(facts);
    if (fresh.length) { toast(fresh); render(); renderedAt = Date.now(); }
    else if (Date.now() - renderedAt > 30_000 && !document.getElementById("panel-achievements")?.hidden) { render(); renderedAt = Date.now(); }
  } catch (e) { console.warn("achievements:", e); }
}

if (hasDom) {
  const init = () => {
    render();
    document.getElementById("ach-toast-open")?.addEventListener("click", () => { document.getElementById("ach-toast").hidden = true; location.hash = "#achievements"; });
    addEventListener("tabchange", (e) => { if (e.detail && e.detail.tab === "achievements") render(); });
    addEventListener("pagehide", () => { try { getStore().flush(); } catch { /* nothing to keep */ } });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
}
