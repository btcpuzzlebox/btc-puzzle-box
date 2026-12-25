// Entry point. Initialises WebGPU, wires the test runner, and wires the search
// start/stop buttons. Tests run as a silent preflight on Start when the
// (adapter + shader source) fingerprint matches the last successful run; only
// re-validation due to a code/driver change blocks Start with a visible run.

import { initWebGPU, describeWebGPUFailure, browserName, deviceLostInfo, ensureDevice, isDeviceRefusal, isSoftwareAdapterFailure } from "./webgpu.js";
import { runAllTests, isCompileFailure } from "./tests.js";
import { SearchCoordinator } from "./coordinator.js";
import { NativeCoordinator } from "./native-engine.js";
import { PUZZLE_UTXOS } from "./puzzle-utxos.js";
import { enqueue as enqueueClaim, wireAutoDrain, saveRecoveredKey, saveRecoveredKeyOrSealed, submitHexToPools } from "./claim-queue.js";
import { claimLibsPreflight } from "./claim-libs.js";
import { createClaimWatch } from "./claim-watch.js";
import { createFeeTracker, decideClaimFee, ladderRates } from "./claim-fee.js";
import { createClaimLadder } from "./claim-ladder.js";
import { createReadyCheck, checkPools, checkPrize, drillLine, payoutLine as readyPayoutLine, libsLine, READY_LINES, READY_REFRESH_MS } from "./ready-check.js";
import { parseShareParams, isLikelyBitcoinAddress, isValidBitcoinAddress } from "./share.js";
import { TARGET_ADDRESS, RANGE_START, RANGE_END } from "./config.js";
import { claimRecipient } from "./claim-relay.js";
import { initClaimSetup } from "./claim-setup.js";
import { initClaimFilePanel } from "./claim-file-panel.js";

import { testBigintWGSL }    from "./shaders/test_bigint.js";
import { testSha256WGSL }    from "./shaders/test_sha256.js";
import { testRipemd160WGSL } from "./shaders/test_ripemd160.js";
import { testSecp256k1WGSL } from "./shaders/test_secp256k1.js";
import { testPipelineWGSL }  from "./shaders/test_pipeline.js";
import { searchWGSL }        from "./shaders/search.js";
import { createLifetimeCounter } from "./lifetime.js";
import { noteFact } from "./achievements.js";
import { createClosestCall, expectedBits } from "./closest-call.js";
import { createKeyStream, matchChars } from "./key-stream.js";
import { privToAddressFast } from "./reference/address.js";
import { initGpuPanel } from "./gpu-panel.js";
import { initPuzzlePicker } from "./puzzle-picker.js";
import { isBrowserMode, desktopFetch, hideNativeOnly, showFoundKey, showNoWebGpu } from "./browser-mode.js";
import { createSolvedWatch } from "./solved-watch.js";
import { createOwnClaims } from "./own-claims.js";
import { cachedUtxos } from "./puzzle-select.js";
import { createCoverage, coveredShare, describeChance, wordCount, chanceWithin, DAY_S, YEAR_S } from "./coverage.js";
import { renderLadder } from "./zoom-ladder.js";
import { PUZZLE_NUMBER, SEARCH_METHOD, PRACTICE } from "./config.js";
import { PRACTICE_PUZZLE } from "./puzzle-table.js";
import { initKangarooPanel } from "./kangaroo-panel.js";
import { installExplorerFetch } from "./explorer-fetch.js";
import { setGpuStatus, GPU_STATUS_NATIVE_FAILED, GPU_STATUS_DESKTOP_NO_GPU, GPU_STATUS_NO_WEBGPU, GPU_STATUS_DEVICE_REFUSED, GPU_STATUS_DEVICE_LOST, GPU_STATUS_COMPILE_FAILED, GPU_STATUS_TIMED_OUT, GPU_STATUS_DIAGNOSTIC, GPU_STATUS_ADRENO, GPU_STATUS_CHECK_FAILED } from "./gpu-status.js";
import { liveRung } from "./odds-race.js";
import { searchState } from "./search-state.js";
import { markRunning, showTab } from "./tabs.js";
import { initFoundKey } from "./found-key.js";
import { wireInstallPrompt, noteSearchStarted } from "./install-prompt.js";
import { noteDispatch, wireTabVisibilityNotice } from "./tab-pause.js";

// Desktop app: explorer lookups go through the main process, which drops a stalled connection (explorer-fetch.js).
// Before anything asks an explorer: the balances, the puzzle switch, the claim and the solved watch all use fetch.
installExplorerFetch();

const PREFLIGHT_KEY = "puzzlecrack.preflight";
const PAYOUT_KEY = "puzzlecrack.payout";

const $ = (id) => document.getElementById(id);
const setGpuInfo = (text) => { $("gpu-info").textContent = text; };

// --console mode (set by run-ubuntu.sh): forward checks and search progress to the launcher's
// terminal. Aggregates only, never one line per key; real searches check millions of keys a second.
const CONSOLE_MODE = new URLSearchParams(location.search).get("console") === "1";
const CONSOLE_PROGRESS_INTERVAL_MS = 30000;   // one CHECKED line per this interval
// ?throttle=N (1..100): GPU duty cycle in percent. 100 or absent means full speed.
const THROTTLE_PCT = (() => {
  const n = Number.parseInt(new URLSearchParams(location.search).get("throttle") ?? "", 10);
  return Number.isFinite(n) && n >= 1 && n < 100 ? n : 100;
})();
let lastConsoleProgressAt = 0;
// Keeps live network fee quotes warm while a search runs, so a hit does not wait on the network.
const feeTracker = createFeeTracker({
  onUpdate: ({ quotes }) => terminalLog("fee quotes: " + quotes.map((q) => `${q.source}=${Number.isFinite(q.rate) ? q.rate : "n/a"}`).join(" ")),
});

const terminalLog = (line) => {
  if (!CONSOLE_MODE) return;
  console.log(`[PuzzleBox] ${line}`);
  try {
    desktopFetch("/__puzzlebox_log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ line: `[PuzzleBox] ${line}` }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
};

// Both places initWebGPU can fail in front of the user (page init, and re-acquiring on Start)
// render the same way, so the choice of story lives in one function. The Linux/Vulkan hint from
// describeWebGPUFailure is for a MISSING adapter; telling someone whose adapter was found to go
// enable Vulkan is the same class of wrong advice as the Adreno driver-update line, so the refusal
// story shows the bare error instead.
const showInitFailure = (e) => {
  // the desktop app: its own engines, its own advice, and a restart button (the main process starts the engine)
  const desktop = typeof window !== "undefined" && !!window.puzzleboxApp;
  const nativeFailedEarlier = new URLSearchParams(location.search).get("native") === "failed";
  if (desktop && (NATIVE_ENGINE || nativeFailedEarlier)) {
    setGpuStatus(NATIVE_ENGINE ? GPU_STATUS_NATIVE_FAILED : GPU_STATUS_DESKTOP_NO_GPU);
    $("gpu-status").hidden = false;
    setGpuInfo(`Engine message: ${String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`);
    const btn = $("gpu-retry");
    if (btn && !btn.dataset.wired) {
      btn.dataset.wired = "1"; btn.hidden = false;
      btn.addEventListener("click", async () => {
        btn.disabled = true; btn.textContent = "Restarting…";
        try { const r = await window.puzzleboxApp.restart(); if (r === "deferred") btn.textContent = "Restarts once the prize claim is accepted"; }
        catch { btn.disabled = false; btn.textContent = "Restart the app and try again"; }
      });
    }
    return;
  }
  const refused = isDeviceRefusal(e);
  showNoWebGpu(document, window, { software: isSoftwareAdapterFailure(e) });   // a plain browser: one line first, "Use a recent Chrome or Edge, or get the desktop app"
  setGpuStatus(refused ? GPU_STATUS_DEVICE_REFUSED : GPU_STATUS_NO_WEBGPU);
  $("gpu-status").hidden = false;
  setGpuInfo(refused ? `FAILED: ${e.message}` : describeWebGPUFailure(e.message));
};

// Fill in the machine half of the refusal panel, and arm the copy button.
//
// WHY IT IS SEPARATE FROM THE PANEL RENDER. The panel must appear immediately: the user is
// looking at a stalled screen and the three failure lines are what they came for. Collecting
// diagnostics probes for a second adapter, which is a WebGPU call on a machine whose GPU has just
// misbehaved. So the panel renders first and this runs after it, adding to a panel that is
// already useful rather than delaying one.
//
// NOTHING HERE MAY THROW. This is the screen that explains a failure; a TypeError inside it
// replaces a diagnosable refusal with a blank card. Every DOM read is null-safe for the same
// reason setGpuStatus is: these ids are new, so a cached index.html paired with a fresh main.js
// must degrade to the panel it already had rather than break it.
const renderDiagnostics = async ({ adapter = null, coordinator: coord = null } = {}) => {
  const box = $("gpu-info");
  const row = $("diag-row");
  const btn = $("copy-diagnostics");
  if (!box || !row || !btn) return;

  let diag, d;
  try {
    // DYNAMIC, and this is the whole reason the module is loaded here rather than at the top.
    // A static import puts diagnostics.js on main.js's module graph, so a diagnostics.js that
    // 404s stops main.js executing AT ALL: measured, and the page then has no Start button, no
    // target address and not even the failure panel this function exists to fill in. The likely
    // trigger is prosaic, a commit that ships main.js without the new file. Same lesson as
    // claim-relay.js on 2026-08-17. The one module that runs only after something has already
    // gone wrong must not be able to be the thing that goes wrong.
    //
    // Still precached in APP_SHELL, so the offline path is unchanged: the service worker serves
    // this from cache rather than reaching the network at the moment of failure.
    diag = await import("./diagnostics.js");
    // The panel text goes in as context so one paste carries the failed test AND the machine. A
    // system profile that does not say what failed is a worse report than the screenshot it replaces.
    //
    // The TITLE goes in too, because it names which of the three stories the user was actually
    // shown, and that is the part most likely to be iterated on. A report saying only what failed
    // cannot say whether the explanation offered for it was the right one. Read null-safely: on a
    // cached index.html lacking the id this simply contributes nothing.
    const shown = $("gpu-status-title")?.textContent?.trim();
    d = await diag.collectDiagnostics({
      adapter,
      coordinator: coord,
      context: [shown && `Panel: ${shown}`, box.textContent].filter(Boolean).join("\n"),
    });
  } catch { return; }

  try {
    const { system, flags } = diag.summariseDiagnostics(d);
    // Two lines at most on the panel itself, because this is what gets screenshotted and the
    // report that started all this arrived as a screenshot. Everything else is behind the button.
    const lines = [];
    if (system) lines.push(`System: ${system}`);
    // A software adapter or a second GPU explains a whole class of report outright, so neither is
    // allowed to hide behind a button.
    for (const f of flags) lines.push(`NOTE: ${f}`);
    if (lines.length) box.textContent += `\n${lines.join("\n")}`;

    const report = diag.formatDiagnostics(d);
    const feedback = $("diag-feedback");
    const say = (msg) => { if (feedback) feedback.textContent = msg; };
    // onclick, not addEventListener: a manual re-check runs this path again, and a second listener
    // would copy twice and report twice.
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(report);
        say("Copied. Please paste it to me.");
      } catch {
        // Refused clipboard (Safari outside a gesture, or a non-secure context). Show the text and
        // select it so the keyboard shortcut still works, rather than leaving a dead button.
        const ta = $("diag-report");
        if (!ta) { say("Copy failed."); return; }
        ta.value = report;
        ta.hidden = false;
        ta.focus();
        ta.select();
        say("Copy blocked. Press Ctrl/Cmd+C.");
      }
    };
    row.hidden = false;
  } catch { /* the panel keeps whatever it already had, which is the three lines that matter */ }
};

// Deliberately NOT in share.js. That module builds share links and validates values that reach the
// DOM; this is a debug switch that must never become part of a shared URL. Strict equality with
// "1", so anything else is simply not the flag, and wrapped because a malformed URL can throw.
const diagRequested = () => {
  try { return new URLSearchParams(location.search).get("diag") === "1"; }
  catch { return false; }
};

// claim: news of a claim, which stays in sight under the GPU notice (plum.css): a claim needs no GPU.
const setBanner = (text, fail = false, { claim = false } = {}) => {
  const el = $("result-banner");
  el.hidden = false;
  el.classList.toggle("fail", fail);
  if (claim) el.dataset.claim = ""; else delete el.dataset.claim;
  el.textContent = text;
};
// A found key has its own box (found-key.js); the banner takes its text only when the box cannot be drawn.
const foundKey = initFoundKey({ setBanner: (text, fail) => setBanner(text, fail, { claim: true }), hideBanner: () => { $("result-banner").hidden = true; } });
const fmt = (n) => n.toLocaleString();
const fmtBig = (n) => Number(n).toLocaleString();

// Keys checked across every session (localStorage). Shown under "Total checked".
let lifetimeStore = null;
try { lifetimeStore = window.localStorage; } catch { /* storage off: counted for this session only */ }
const lifetime = createLifetimeCounter({ storage: lifetimeStore });
const showLifetime = () => { const el = document.getElementById("m-total-all"); if (el) el.textContent = `all puzzles, all sessions: ${fmtBig(lifetime.value())}`; };   // every puzzle, since this counter began (4.9.1)
addEventListener("pagehide", () => { lifetime.flush(); coverage.flush(); });
showLifetime();   // module scripts run after the DOM is parsed, so the tile exists; shown even if the GPU check fails
// Search record for the chosen puzzle: keys checked across sessions and where the chunks landed (app/src/coverage.js).
const coverage = createCoverage({ storage: lifetimeStore, puzzle: PUZZLE_NUMBER, address: TARGET_ADDRESS, rangeStart: RANGE_START, rangeEnd: RANGE_END });
// Closest call (closest-call.js) under the record, and the live key stream in the Live panel: scan puzzles only. The closest
// call needs the native engine (the panel says so on WebGPU, or when the engine was built without it); the stream runs on the
// native engine alone. Kangaroo puzzles have neither. Neither ever touches the search: every failure is silent.
const kangarooPuzzle = SEARCH_METHOD === "kangaroo";
const closest = kangarooPuzzle ? null : createClosestCall({ storage: lifetimeStore, puzzle: PUZZLE_NUMBER, targetAddress: TARGET_ADDRESS });
let closestState = typeof window !== "undefined" && window.puzzleboxNative ? "ok" : "webgpu";
let closestShownBits = -1;   // what the panel's keys note was drawn for, so it is redrawn only when that changes
const showClosest = (force = false) => {
  const panel = document.getElementById("closest-call");
  if (!closest || !panel) return;
  panel.hidden = false;
  const keys = coverage.stats().keys;
  const eb = expectedBits(keys);
  if (!force && eb === closestShownBits) return;
  closestShownBits = eb;
  try { closest.render(document.getElementById("cc-body"), { state: closestState, keys }); } catch (e) { console.warn("closest call:", e); }
};
if (closest && closestState === "ok") {
  window.puzzleboxNative.info().then((i) => { if (i && i.closest === false) { closestState = "off"; showClosest(true); } }).catch(() => {});
}
const keyStream = !kangarooPuzzle && closestState === "ok"
  ? createKeyStream({ derive: privToAddressFast, targetAddress: TARGET_ADDRESS })
  : null;
// a sampled address can earn the hidden "Signature" and "Boxed" achievements (not on the practice puzzle)
keyStream?.onAddress((address) => { if (!PRACTICE) noteFact({ streamAddress: address }); });
let coverageDrawnAt = 0;
let coverageRate = 0;   // keys/s of the running (or last) search, for the per-day / per-year chance
const showCoverage = (force = false) => {
  const t = performance.now();
  if (!force && t - coverageDrawnAt < 1000) return;
  coverageDrawnAt = t;
  const raw = coverage.stats();
  // The practice range is small enough for random chunks to overlap: its bar, share and chance use the share really
  // covered (coverage.js), while "Keys checked" stays the true count. Its chances are large, so they read as
  // percentages ("1 in 1" says nothing).
  const s = PRACTICE ? coveredShare(raw) : raw;
  const odds = (c) => (PRACTICE && c.percent !== "0%" ? c.percent : c.oneIn);
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  // this puzzle only, since its record began (the "all puzzles" total under the session counter includes other puzzles)
  const since = new Date(s.since).toLocaleDateString(undefined, { day: "numeric", month: "short", year: new Date(s.since).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  set("coverage-puzzle", `Puzzle ${PUZZLE_NUMBER} only, since ${since}, every session on this computer`);
  set("cov-keys", wordCount(raw.keys, 1e12, 3));   // "85.966 trillion": three decimals still move every billion
  // what this computer's real speed buys: the plain answer to "what are my chances?", per hour, day and year
  if (coverageRate > 0) {
    set("cov-chance", odds(describeChance(chanceWithin(coverageRate, 3600, s.size))));
    const day = describeChance(chanceWithin(coverageRate, DAY_S, s.size)), year = describeChance(chanceWithin(coverageRate, YEAR_S, s.size));
    set("cov-day", odds(day)); set("cov-year", odds(year));
  }
  set("cov-axis-lo", "0x" + RANGE_START.toString(16));
  set("cov-target", TARGET_ADDRESS);
  set("cov-axis-hi", "0x" + RANGE_END.toString(16));
  renderLadder(document.getElementById("cov-ladder"), s.keys, s.size);   // to scale, zooming in until it shows (zoom-ladder.js)
  // nothing searched yet and nothing running: one line instead of an empty record
  const empty = s.keys === 0n && !(coverageRate > 0);
  document.getElementById("coverage")?.classList.toggle("cov-is-empty", empty);
  const note = document.getElementById("cov-empty"); if (note) note.hidden = !empty;
  showClosest();
};
showCoverage(true);
showClosest(true);
// "How to read this" in the record's heading opens the note on the bars, and closes it again
{
  const btn = document.getElementById("cov-read"), note = document.getElementById("cov-note");
  btn?.addEventListener("click", () => {
    note.hidden = !note.hidden;
    btn.setAttribute("aria-expanded", String(!note.hidden));
    btn.textContent = note.hidden ? "How to read this" : "Hide";
  });
}
// Public-key puzzles run Pollard's kangaroo: its own panel instead of the search record (jumps are not keys checked; they count only toward the achievement milestones).
const KANGAROO = SEARCH_METHOD === "kangaroo";
const kangarooPanel = KANGAROO ? initKangarooPanel({ puzzle: PUZZLE_NUMBER, rangeStart: RANGE_START, rangeEnd: RANGE_END }) : null;
// A kangaroo search counts jumps, not keys checked, and has no chunks, dispatch size or range-scan time: its own labels,
// and those tiles go (its panel below has the expected work and the time left).
if (KANGAROO) {
  for (const el of document.querySelectorAll("[data-kangaroo]")) el.textContent = el.dataset.kangaroo;
  for (const el of document.querySelectorAll("[data-scan-only]")) el.hidden = true;
  const all = document.getElementById("m-total-all"); if (all) all.hidden = true;   // the all-puzzles total counts keys
}
if (KANGAROO) { for (const id of ["coverage"]) { const c = document.getElementById(id); if (c) c.hidden = true; } }

// Which puzzle to search (the choice is read by config.js at load; switching reloads the page).
const bundledUtxos = (a) => (PUZZLE_UTXOS.addresses && PUZZLE_UTXOS.addresses[a]) || [];
let picker = null;
try {
  picker = initPuzzlePicker({ storage: lifetimeStore, bundled: bundledUtxos, log: (l) => console.log(l),
    isSearching: () => { const b = document.getElementById("stop-search"); return !!b && !b.disabled; } });
} catch (e) { console.warn("puzzle picker:", e); }

// Someone else solving the puzzle being searched: any new spend from its address needs its private key. The search is
// stopped (there is nothing left to find), the user is told, and the next open puzzle is offered. Our own claim spends
// the address too, so the watch is silent while this app has a claim of this puzzle (own-claims.js).
const ownClaims = createOwnClaims({ api: typeof window !== "undefined" ? window.puzzleboxClaims : null, log: (l) => console.warn(l) });
const nextOpenPuzzle = () => {
  const b = picker ? picker.balances() : new Map();
  const open = [...b].filter(([n, sats]) => n !== PUZZLE_NUMBER && n !== PRACTICE_PUZZLE && typeof sats === "bigint" && sats > 0n).map(([n]) => n).sort((x, y) => x - y);
  return open.find((n) => n > PUZZLE_NUMBER) ?? open[0] ?? null;
};
const onSolved = (e) => {
  const stop = document.getElementById("stop-search");
  if (stop && !stop.disabled) stop.click();
  const msg = e.kind === "spending"
    ? `Someone is claiming puzzle #${PUZZLE_NUMBER} right now: a transaction spending its prize is in the mempool. Only the holder of its private key can do that.`
    : `Puzzle #${PUZZLE_NUMBER} was solved by someone else: its prize was spent${e.empty ? " and its address is empty" : ""}.`;
  terminalLog(`CLAIM critical ${e.kind === "spending" ? "puzzle-spending" : "puzzle-solved"} ${msg} The search was stopped.`);
  const box = document.getElementById("solved-alert");
  if (!box) return;
  const next = nextOpenPuzzle();
  box.hidden = false;
  box.querySelector("#solved-text").textContent = `${msg} The search was stopped.${next ? ` The next open puzzle is #${next}.` : ""}`;
  const btn = box.querySelector("#solved-switch");
  btn.hidden = !next || !picker;
  if (next) { btn.textContent = `Switch to #${next}`; btn.onclick = () => picker && picker.switchTo(next); }
};
try {
  const solvedWatch = createSolvedWatch({ address: TARGET_ADDRESS, isOurs: () => ownClaims.has(PUZZLE_NUMBER), onEvent: onSolved });
  solvedWatch.start();
} catch (e) { console.warn("solved watch:", e); }

// Console calling card. The repo is closed, so the audit surface is the
// unminified source shipped to the browser. Anyone who opens devtools gets
// pointed straight at it. (Console styling ignores page @font-face, so the
// brand line falls back to a condensed sans; size and colour still land.)
(() => {
  const brand = "font:800 46px/1.1 'Anton','Arial Narrow',sans-serif;color:#f0b43c;letter-spacing:1px";
  // Group the card under the PUZZLE BOX header so it reads as one block, indented
  // and set apart from the normal-weight runtime logs. Body lines keep the
  // console's default colour (theme-safe) but go bold.
  const note = "font-weight:bold";
  console.group("%cPUZZLE BOX", brand);
  console.log("%cUnminified on purpose. No build step, no bundler: what you read here is what runs.", note);
  console.log("%cStart at src/main.js. The search kernel (secp256k1, SHA-256, RIPEMD-160) is src/shaders/search.js.", note);
  console.groupEnd();
})();

// Surface which cached build is live, if a cache of ours exists (an older install's service worker left one named
// `puzzlecrack-<VERSION>`; nothing creates it now). Blank otherwise.
const showBuildVersion = async () => {
  const el = $("build-version");
  if (!el || !("caches" in window)) return;
  try {
    const keys = await caches.keys();
    const c = keys.find((k) => k.startsWith("puzzlecrack-"));
    if (c) el.textContent = `build ${c.replace("puzzlecrack-", "")}`;
  } catch { /* Cache API unavailable — leave blank */ }
};

// Hash (adapter identity, shader sources) into a stable fingerprint. A match
// against the stored value means the math hasn't changed and previously-passed
// tests are still valid — safe to skip the preflight.
const computeFingerprint = async (adapter) => {
  const info = adapter.info || {};
  const allShaders = [
    testBigintWGSL, testSha256WGSL, testRipemd160WGSL,
    testSecp256k1WGSL, testPipelineWGSL, searchWGSL,
  ].join("\n---\n");
  const text = JSON.stringify({
    vendor: info.vendor || "",
    architecture: info.architecture || "",
    device: info.device || "",
    description: info.description || "",
  }) + "\n" + allShaders;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf).slice(0, 16))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
};

// Bumped when the SET of blocking tests changes in a way a stored pass should not survive.
// The fingerprint hashes adapter.info and the WGSL sources but NOT the test manifest, so
// without this a newly added blocking test would be silently skipped by every existing
// stored pass — the gate would quietly stop enforcing the thing it was just taught to check.
// v2: blocking/diagnostic split, and diagnostics dropped from the automatic preflight.
// v3: four blocking SEARCH smoke tests added for the affine batch kernel (centre, plus side,
// slice edge, second batch). The WGSL change already invalidates every fingerprint, so this
// is the manifest contract being kept rather than a re-run being forced.
// v4: SEARCH smoke cases for the keys-per-thread seams (offset S-1, S, 2S-1, the last key) and, when a
// candidate kernel is in the table, its own copies of the smoke cases plus a variant-equivalence case.
// The fingerprint hashes only the shipped kernel's WGSL, so a stored pass would not have run them.
const GATE_VERSION = 4;

const getStoredPreflight = () => {
  try { return JSON.parse(localStorage.getItem(PREFLIGHT_KEY) || "null"); }
  catch { return null; }
};

const setStoredPreflight = (fingerprint) => {
  localStorage.setItem(PREFLIGHT_KEY, JSON.stringify({
    fingerprint,
    gateVersion: GATE_VERSION,
    passedAt: new Date().toISOString(),
  }));
};

// A stored pass counts only if it was produced by the same shaders AND the same gate rules.
// Note the deliberate asymmetry: this version went UP, but the blocking set only SHRANK, so
// every device that passed under v1 would also pass under v2. Re-running them would be
// pointless churn on ~40 working devices, so a missing gateVersion is treated as acceptable
// rather than stale. Bump-and-reject is for future changes that ADD blocking coverage.
const preflightIsValid = (stored, fingerprint) =>
  !!stored && stored.fingerprint === fingerprint
  && (stored.gateVersion === undefined || stored.gateVersion <= GATE_VERSION);

let adapterRef = null;
// Running inside the BTC Puzzle Box tray app with the native CUDA engine: the search is done by a separate
// worker process (see native/), so the WebGPU adapter, WGSL capability check and shader setup are skipped.
// The claim pipeline below is shared by both engines.
const NATIVE_ENGINE = typeof window !== "undefined" && !!window.puzzleboxNative;
// What the search is doing, as search-state.js reads it. renderSearchState alone writes it on the page: the line
// under the payout address, the "—" for the speed, the dot on the Search tab and the word on the "This device" rung.
let searchOn = false, searchRan = false, gpuList = null;
let searchNow = searchState();
const renderSearchState = () => {
  const s = searchState({ on: searchOn, ran: searchRan, gpus: gpuList });
  // device lists come every second: rewriting the same text would have a screen reader repeat it
  if (s.state === searchNow.state && s.text === searchNow.text) return;
  searchNow = s;
  const line = $("search-state");
  if (line) { line.textContent = s.text; line.dataset.state = s.state; }
  markRunning("puzzle", searchOn, { paused: s.state === "paused" });
  if (s.state === "searching") { liveRung.resume(); return; }
  for (const id of ["m-rate", "kg-rate"]) { const e = $(id); if (e) e.textContent = "—"; }
  liveRung.pause(s.state);
};
// A speed reported while not searching is stale. Stop ends "running" at once, and the device that answers last may
// count itself alone.
const staleSpeed = () => searchNow.state !== "searching" || !coordinator?.running;
// "No wallet?" or an address problem, and the search's line, share one place under the field: the help while it has
// something to say, else the line. A browser has no payout field, so no help.
const payoutSlot = () => {
  const help = $("payout-help"), line = $("search-state"), field = $("user-payout-address");
  if (!help || !line || !field) return;
  const say = !isBrowserMode() && (!field.value.trim() || help.classList.contains("bad"));
  if (!isBrowserMode()) help.hidden = !say;
  line.hidden = say;
  // only while it shows: a hidden text that is pointed at is still read out
  if (say) field.setAttribute("aria-describedby", "payout-help"); else field.removeAttribute("aria-describedby");
};
payoutSlot();
if (NATIVE_ENGINE) initGpuPanel(undefined, undefined, { onGpus: (gpus) => { gpuList = gpus; renderSearchState(); } }).catch((e) => console.warn("GPU panel:", e));
// attached at load, not after the engine's self-test: an address typed meanwhile is kept
$("user-payout-address").addEventListener("input", () => {
  // Clear a stale invalid flag as soon as the user edits, so the red
  // border/text doesn't stick after they start fixing the address.
  $("user-payout-address").removeAttribute("aria-invalid");
  payoutProblem(null);
  payoutSlot();
  checkPayout();
  // Persist what the user types (link-param prefills assign .value and so
  // never fire this — only the device owner's own typing updates storage).
  const typed = $("user-payout-address").value.trim();
  if (!isBrowserMode()) try {
    if (typed) localStorage.setItem(PAYOUT_KEY, typed);
    else localStorage.removeItem(PAYOUT_KEY);
  } catch { /* storage unavailable (private mode) — field still works */ }
});
let claimSetup = null;   // this install's claim key: the backup copy's recipient, and the reminder to copy the key
// The Ready check under "Where the prize goes" (ready-check.js), desktop app only: a browser claims nothing. It only
// informs: no line blocks Start, changes the tray or notifies.
const ready = isBrowserMode() ? null : createReadyCheck({
  list: $("claim-checks"), summary: $("ready-summary"), summaryText: $("ready-summary-text"), againLink: $("ready-again"),
  toggle: $("ready-toggle"),
  lines: READY_LINES.map($).filter(Boolean), practice: PRACTICE,
});
// the pools and the prize (lines 6 and 7): plain GETs only, nothing of ours is sent
const refreshReady = () => {
  if (!ready || PRACTICE) return;
  let snapshot = bundledUtxos(TARGET_ADDRESS);
  if (!snapshot.length) { try { snapshot = cachedUtxos(TARGET_ADDRESS, window.localStorage); } catch { snapshot = []; } }
  ready.refreshNetwork({ checkPools, checkPrize: () => checkPrize({ addr: TARGET_ADDRESS, snapshot }) });
};
ready?.onAgain(refreshReady);
let payoutChecks = 0;
const checkPayout = async () => {
  if (!ready) return;
  const n = ++payoutChecks;
  const value = $("user-payout-address").value.trim();
  const valid = !!value && await isValidBitcoinAddress(value).catch(() => false);
  if (n === payoutChecks) ready.set("ready-payout", readyPayoutLine(value, valid));   // the last edit wins
};
if (!isBrowserMode()) initClaimSetup({ ready }).then((c) => { claimSetup = c; }).catch((e) => console.warn("claim key setup:", e));   // a browser has no claim key
// Claim drill: the real claim code run offline in the main process (electron/claim-drill.js), result shown here.
if (NATIVE_ENGINE && typeof window.puzzleboxNative.claimDrill === "function") {
  const box = document.getElementById("drill"), btn = document.getElementById("drill-run"), res = document.getElementById("drill-result"), rep = document.getElementById("drill-report");
  if (box) box.hidden = false;
  // the check line under "Where the prize goes": the last drill, kept by the main process (cfg.lastDrill)
  let appVersion = null;
  const showDrill = (d) => {
    ready?.set("drill-check", drillLine(d, appVersion));
    for (const id of ["claim-checks", "claim-manage"]) { const e = document.getElementById(id); if (e) e.hidden = false; }
  };
  showDrill(null);
  desktopFetch("/__install.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).then((i) => { appVersion = (i && i.appVersion) || null; if (i && i.lastDrill) showDrill(i.lastDrill); }).catch(() => {});
  let report = null;
  btn?.addEventListener("click", async () => {
    btn.disabled = true; rep.hidden = true; res.className = "drill-result"; res.textContent = "Running the claim drill…";
    try {
      const r = await window.puzzleboxNative.claimDrill();
      report = r.reportFile;
      res.className = `drill-result ${r.ok ? "ok" : "bad"}`;
      res.textContent = r.ok
        ? `Passed: ${r.summary}${r.dest ? `, paying ${r.dest}` : " (no payout address set: test addresses used)"}.`
        : `FAILED: ${r.summary}. ${(r.failed || []).slice(0, 2).join(" ") || r.error || ""}`;
      rep.hidden = !report;
      showDrill({ at: r.at || new Date().toISOString(), ok: !!r.ok, version: appVersion });
      if (r.ok) noteFact({ drillOk: true });
    } catch (e) { res.className = "drill-result bad"; res.textContent = `The drill could not run: ${e.message}`; }
    finally { btn.disabled = false; }
  });
  rep?.addEventListener("click", () => { if (report) window.puzzleboxNative.openDrillReport(report).catch(() => {}); });
}
let coordinator = null;
let kangarooRunId = 0;   // changes with every search start, so the achievements count each run's jumps once

// On a verified hit: build the tx variants and submit PRIVATELY (three tiers),
// never to the public mempool (that exposes the pubkey and gets it front-run).
// Always surface the privkey + signed hex first so the finder can recover by
// hand. Orchestration lives in claim-orchestrator.js; see docs/claim-privacy.md.
// ---- claim status panel and the read-only claim watch ----------------------------------------------------------------
// Separate from #result-banner (hard errors) and from the found key's box. Everything shown here is public information:
// txids, block heights, confirmation counts, prize outpoints. It never shows the private key or a signed transaction.
const CLAIM_LEVEL_CLASS = { success: "success", warn: "warn", critical: "critical", info: "" };
const setClaimStatus = (text, level = "info") => {
  const el = $("claim-status");
  el.hidden = false;
  el.className = CLAIM_LEVEL_CLASS[level] ?? "";
  $("claim-status-text").textContent = text;
};
let claimWatch = null;
// The higher-fee versions of the claim being watched (claim-ladder.js), and the button that sends the next one sooner.
let claimLadder = null;
const updateLadderButton = () => {
  const btn = $("claim-ladder-send");
  if (!btn) return;
  const watched = claimWatch?.snapshot();
  const v = watched && !watched.done && !watched.confirmed ? claimLadder?.nextUnsent() : null;
  btn.hidden = !v;
  if (v) { btn.textContent = `Send higher-fee version now (${v.rate} sat/vB)`; btn.disabled = claimLadder.sending(); }
};
const onLadderEvent = (e) => {
  if (lastClaimLevel !== "critical") { lastClaimLevel = e.level; setClaimStatus(e.message, e.level); }
  terminalLog(`CLAIM ${e.level} ${e.kind} ${e.message}`);
  updateLadderButton();
};
const newLadder = () => {
  claimLadder?.stop();
  return createClaimLadder({ storage: window.localStorage, onEvent: onLadderEvent });
};
$("claim-ladder-send")?.addEventListener("click", () => {
  const sent = claimLadder?.sendNext();
  updateLadderButton();
  sent?.finally(updateLadderButton);
});
// One handler for live and resumed watches. A critical event is never overwritten by a later informational one.
const onClaimEvent = (e) => {
  if (claimStatusLevelRank(e.level) >= claimStatusLevelRank(lastClaimLevel) || e.kind === "started") {
    lastClaimLevel = e.level || "info";
    setClaimStatus(e.message, e.level || "info");
  }
  // Machine-readable for the tray app, which turns warn/critical/success into desktop notifications (the window is
  // usually hidden): CLAIM <level> <kind> <message>. Public information only (txids, heights, outpoints).
  terminalLog(`CLAIM ${e.level || "info"} ${e.kind} ${e.message}`);
  claimLadder?.onWatchEvent(e).then(updateLadderButton);
  updateLadderButton();
};
// versions: the higher-fee versions signed with the claim, if any
const startClaimWatch = (info, versions = []) => {
  try { claimWatch?.stop(); } catch { /* ignore */ }
  claimLadder = newLadder();
  claimLadder.start(versions);
  claimWatch = createClaimWatch({ storage: window.localStorage, onEvent: onClaimEvent });
  claimWatch.start(info);
  updateLadderButton();
};
// what the watch needs to follow the higher-fee versions as well
const ladderWatchInfo = (versions = []) => (versions.length
  ? { txids: versions.map((v) => v.txid), rates: versions.map((v) => v.feeRateSatPerVb) } : null);
let lastClaimLevel = "info";
const claimStatusLevelRank = (l) => ({ info: 0, success: 1, warn: 2, critical: 3 })[l ?? "info"] ?? 0;

// The payout address problem, said right under the field (not in the banner further down the page); null clears it.
const PAYOUT_HELP = "No wallet? Any wallet app gives you an address for free.";
const payoutProblem = (msg) => {
  const field = document.getElementById("user-payout-address"), help = document.getElementById("payout-help");
  if (!field || !help) { if (msg) setBanner(msg, true); return; }
  if (!msg) { help.textContent = help.dataset.desktop || PAYOUT_HELP; help.classList.remove("bad"); help.removeAttribute("role"); return; }
  field.setAttribute("aria-invalid", "true"); field.focus();
  help.textContent = msg; help.classList.add("bad"); help.setAttribute("role", "alert");
};
let searchPayout = "";   // the payout address in use when the search was started (a valid one is required to start)
// `record` (desktop app, native engine): the claim in progress kept by the main process (electron/claim-supervisor.js).
// With it, the UTXOs and the signed transaction are stored in the record before anything is submitted, and the outcome
// is reported, so a claim a pool did not accept is tried again, by the main process, until one does.
const runClaim = async ({ priv, hex, addr, userPayoutAddress, record = null }) => {
  ownClaims.add(record ? record.puzzle : PUZZLE_NUMBER);   // our own claim spends the prize: the solved watch must not report it
  // FIRST, before anything that can fail: log and persist the key. Every path
  // below (missing snapshot, build error, offline, submit failure) can lose the
  // tx and still be recovered from the key alone, so the key must outlive them.
  console.log("private key (hex): 0x" + hex);
  const { kept: keySaved, storage: keyStorage } = await saveRecoveredKeyOrSealed({ privHex: hex, address: addr }, { puzzle: PUZZLE_NUMBER });
  // the note follows what was actually kept: only the fingerprint when the sealed claim record holds the key
  const keyNote = keySaved === "sealed"
    ? `The key is ${keyStorage === "windows" ? "sealed to your Windows account (only you, on this computer, can open it)" : "sealed with your login keyring"} in the app's folder; open it with the tray's "Show found key…"${keyStorage === "windows" ? "" : " (or run btc-puzzle-box --show-found-key)"}.`
    : keySaved
    ? `The key is saved in this browser (localStorage "puzzlecrack.recoveredKeys") — copy it somewhere safe now.`
    : `WARNING: could not save the key to this browser. COPY IT NOW, it exists nowhere else.`;
  // Everything this run tells the found key's box. First the key and where it is kept: found-key.js keeps a later state
  // of the same key over this "found", so running a claim again does not take the box back.
  const boxNews = (news) => {
    // stopped from the tray while this run went on: the stop news stands, unless a pool took the claim after all
    if (record && stoppedClaims.has(record.id) && news?.state !== "accepted") return;
    foundKey.claim({ puzzle: record ? record.puzzle : PUZZLE_NUMBER, hex, address: userPayoutAddress,
      keyNote, keyLost: !keySaved, state: "found", ...news });
  };
  boxNews();

  const report = record ? claimReporter(record) : null;
  // #71's prize outputs ship with the app; any other puzzle's were fetched, verified and kept when it was picked
  // (a claim in progress carries the set it used last time).
  let utxos = record && Array.isArray(record.utxos) && record.utxos.length ? record.utxos : bundledUtxos(addr);
  if (utxos.length === 0) { try { utxos = cachedUtxos(addr, window.localStorage); } catch { utxos = []; } }
  if (utxos.length === 0 && record) {
    // no snapshot here (another port, another install): the live set from an explorer, verified, is all there is
    try { const { refreshUtxos } = await import("./utxo-refresh.js"); utxos = (await refreshUtxos(addr, [])).utxos || []; } catch { utxos = []; }
    if (utxos.length === 0) { await report.failed("no UTXOs for the target address (offline, or no snapshot)", !navigator.onLine); }
  }
  if (utxos.length === 0) {
    boxNews({ state: "noclaim", reason: `no UTXO snapshot was captured for ${addr}`, retries: !!report });
    return;
  }

  // The whole prize (one output, minus the fee) goes to the payout address the search was started with. There is no
  // built-in fallback address: Start refuses to run without a valid one, so this cannot fail; if it ever did, the key is
  // already saved and shown, and nothing is built rather than paying anyone else.
  if (!isLikelyBitcoinAddress(userPayoutAddress)) {
    boxNews({ state: "noclaim", reason: "there is no valid payout address", retries: !!report });
    if (report) await report.failed("no valid payout address", false);
    return;
  }
  const fellBackToDev = false;

  // Refresh the prize UTXO set from a public explorer. Address-only lookups: no key, pubkey or
  // transaction is sent. The snapshot can be stale (spent or consolidated inputs would make every
  // claim an invalid double-spend). Any failure returns the snapshot, so this can only help.
  let claimUtxos = utxos;
  try {
    const { refreshUtxos } = await import("./utxo-refresh.js");
    const fresh = await refreshUtxos(addr, utxos);
    claimUtxos = fresh.utxos;
    terminalLog(`UTXO set: ${fresh.source} (${fresh.note}) inputs=${claimUtxos.length} ` +
      `added=${(fresh.added || []).length} removed=${(fresh.removed || []).length}`);
  } catch (e) { console.warn("UTXO refresh skipped:", e); }

  let result;
  try {
    // Deadlined for the same reason the gift-wrap is, and it matters more here.
    // prize-claim.js loads @scure/btc-signer through claim-libs.js (the bundle in app/vendor once
    // `npm run vendor:claim` has been run, otherwise esm.sh), so this line is where that load happens, and it
    // sits BEFORE any tier has run. A network
    // that drops packets rather than refusing them leaves an import pending, not
    // rejected, so without this the hit path could hang here indefinitely: nothing
    // submitted, and a key's box that says "being signed and sent" for ever. With it,
    // the failure becomes "no claim was built" below, and the box shows the
    // do-it-yourself warning with the key. Generous, because this is the prize path.
    const CLAIM_IMPORT_DEADLINE_MS = 20000;
    const [{ orchestrateClaim }, { DUST_LIMIT_SATS, estimateClaimVbytes }] = await Promise.race([
      Promise.all([
        import("./claim-orchestrator.js"),
        import("./prize-claim.js"),
      ]),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(
          `claim libraries did not load after ${CLAIM_IMPORT_DEADLINE_MS / 1000}s`)),
        CLAIM_IMPORT_DEADLINE_MS)),
    ]);
    const destination = userPayoutAddress;
    // Dynamic fee for the standard variant; never throws, falls back to the 69 sat/vB floor.
    const feeDecision = await decideClaimFee({
      tracker: feeTracker,
      totalInput: claimUtxos.reduce((a, u) => a + BigInt(u.value), 0n),
      numInputs: claimUtxos.length, userPayout: DUST_LIMIT_SATS + 1n, dust: DUST_LIMIT_SATS,   // the fee must leave the single payout output above dust
      vbytes: estimateClaimVbytes,
    });
    terminalLog(`claim ${feeDecision.reason}`);
    // higher-fee versions to sign now, in case the claim stalls; failing to choose them never stops the claim
    let rates = [];
    try { rates = ladderRates({ rate: feeDecision.rate, affordableMax: feeDecision.affordableMax }); }
    catch (e) { terminalLog(`claim: no higher-fee versions: ${e.message}`); }
    result = await orchestrateClaim({
      priv, privHex: hex, addr, destination, fellBackToDev, utxos: claimUtxos,
      feeRateSatPerVb: feeDecision.rate, ladderRates: rates, puzzle: record ? record.puzzle : PUZZLE_NUMBER,
      backup: !!claimRecipient(),   // an encrypted backup copy to this install's own claim key, unless there is none or it is off
      online: navigator.onLine,
    }, report ? { onBuilt: (std) => report.signed(std, claimUtxos), onShieldBuilt: (sh) => report.shieldBuilt(sh) } : {});
  } catch (e) {
    if (report) await report.failed(`claim pipeline: ${e.message}`, !navigator.onLine);
    // This case hands over a key with no transaction, so it must carry the guidance:
    // without the anti-front-running warning it would be the most dangerous state in
    // the app.
    //
    // It is also the likeliest shape of a hit years from now. prize-claim.js pulls
    // @scure/btc-signer from esm.sh and is only imported on a hit, so if that CDN is
    // gone the tx cannot be built at all and none of the three tiers can run. The key
    // still survives, because it is saved above before anything here can fail.
    //
    // Deliberately says "gave no usable signed transaction" rather than only "no
    // transaction was built". This catch is broader than the failed-import case: it also
    // covers a throw from orchestrateClaim, which can happen after the standard variant
    // has been built (buildClaimPayload is not inside its own try). Claiming nothing was
    // built could talk a finder out of a signed tx that does exist, so the reason
    // states only what is certain, that nothing usable reached this code.
    boxNews({ state: "noclaim", reason: `the automatic claim for ${addr} failed (${e.message}) and gave no usable signed transaction`, retries: !!report });
    console.error("claim build failed:", e);
    return;
  }

  const { variants, tier1, relay, queued, queueEntry, destination } = result;

  // Follow the claim on public explorers (read-only). Started only for a claim that was actually submitted; a queued
  // (offline) claim is watched once it is relayed. The watch never signs, submits or holds the key.
  const ladder = ladderWatchInfo(variants.ladder);
  if (!queued && variants && variants.standard) {
    try {
      startClaimWatch({
        txids: { standard: variants.standard.txid, shield: variants.shield ? variants.shield.txid : null, ...(ladder ? { ladder: ladder.txids } : {}) },
        ...(ladder ? { ladderRates: ladder.rates } : {}),
        // the inputs the claim actually spent (after any live refresh), not the original snapshot
        outpoints: claimUtxos.map((u) => ({ txid: u.txid, vout: u.vout })),
      }, variants.ladder);
    } catch (e) { terminalLog(`claim watch could not start: ${e.message}`); }
  }
  if (variants.ladder?.length) terminalLog(`claim higher-fee versions signed (not sent): ${variants.ladder.map((v) => `${v.feeRateSatPerVb} sat/vB`).join(", ")}`);

  // Surface the signed hexes too (the key was logged + persisted on entry).
  console.log("standard tx:", variants.standard.txid, variants.standard.hex);
  if (variants.shield) console.log("shield tx:", variants.shield.txid, variants.shield.hex);

  // The signed claim, for the box: what it pays and where, the transaction to submit by hand, and the pools that took it.
  // The amount is that of the transaction the pool took: Rebar Shield's variant pays its own fee.
  const claimFacts = () => ({
    address: destination, txHex: variants.standard.hex, txid: variants.standard.txid,
    sats: tier1.shield?.ok && !tier1.slipstream?.ok && variants.shield ? variants.shield.userAmount : variants.standard.userAmount,
    pools: [tier1.shield?.ok ? { name: "Rebar Shield", txid: tier1.shield.txid } : null,
      tier1.slipstream?.ok ? { name: "MARA Slipstream", txid: tier1.slipstream.txid } : null].filter(Boolean),
  });

  // a claim in progress: the main process retries it until a pool accepts (the queue below only carries the backup copy)
  if (report) {
    if (tier1.ok) await report.accepted(tier1);
    else await report.failed(tier1.error || tier1.reason || "no private pool accepted the claim", !navigator.onLine || tier1.reason === "offline");
  }

  // Offline: persist the queue entry; the auto-drain relays it on reconnect.
  if (queued && queueEntry) {
    // with a record, the pools are retried by the main process: queued then only for a backup copy to relay
    let kept = true;   // storage can refuse it (full, or off): the key and the transaction still have to reach the box
    try {
      if (!report) enqueueClaim(queueEntry);
      else if (queueEntry.wrap) enqueueClaim({ ...queueEntry, shieldSubmitted: true });
    } catch (e) { kept = false; console.warn("claim not queued:", e); }
    // the backup copy's state shows once a pool has taken the claim
    const backup = relay.off ? "The backup copy is switched off."
      : !queueEntry.wrap ? "The backup copy could not be built, which does not affect this claim."
        : kept ? "The backup copy is queued for your claim key and goes out at the next reconnect or restart."
          : "The backup copy could not be kept, which does not affect this claim.";
    boxNews({ ...(kept || report ? { state: "offline" }
      : { state: "waiting", reason: "you are offline, and the claim could not be kept to be sent later", retries: false }), backup, ...claimFacts() });
    return;
  }

  // Three outcomes, not two. relay.attempted is false only when the gift-wrap itself
  // could not be built (nostr-tools is fetched on demand and the fetch can fail), and
  // that must not read as a failed claim: it is the user's encrypted backup copy, and
  // whether a pool accepted the tx is reported separately below.
  const backup = relay.off
    ? "The backup copy is switched off."
    : relay.anyAccepted
      ? "Backup copy sent, encrypted to your claim key."
      : relay.attempted
        ? "The backup copy's relays did not confirm."
        : "The backup copy could not be built, which does not affect this claim.";

  // Which private pools took it. tier1.ok is "at least one", so name them.
  const pools = tier1.attempted
    ? [tier1.shield?.ok ? `Rebar Shield (${tier1.shield.txid})` : null,
       tier1.slipstream?.ok ? `MARA Slipstream (${tier1.slipstream.txid})` : null].filter(Boolean)
    : [];

  if (tier1.ok) {
    // Tier 1 succeeded: submitted privately. The box still carries the Slipstream-ready standard hex — Shield accepting a
    // tx does not mean a pool ever mines it (a dry run sat unconfirmed for 64 blocks after an accepted submission,
    // docs/claim-testing.md), and without the hex on screen the user has no way to act on that.
    boxNews({ state: "accepted", backup, ...claimFacts() });
  } else {
    // Tier 3: automatic path did not confirm. With no record, nothing sends it again: the finder submits it by hand.
    boxNews({ state: "waiting", reason: tier1.error || tier1.reason || "unknown", retries: !!report, backup, ...claimFacts() });
  }

  if (!report) try {
    alert(
      `Puzzle key found!\n\n` +
      `Private key (hex):\n0x${hex}\n\n` +
      `Standard tx: ${variants.standard.txid}\n` +
      // Name the pool(s) that actually took it. Hardcoding "Rebar Shield" here was
      // wrong once Slipstream became a parallel tier: either pool alone satisfies
      // tier1.ok, so a Slipstream-only success used to be announced as a Shield one.
      (tier1.ok
        ? `Submitted privately to ${pools.join(" and ")}\n` +
          `If it does not confirm, submit the standard tx hex (on the page) via ` +
          `slipstream.mara.com, never a public explorer\n`
        : `NOT auto-submitted — submit via slipstream.mara.com, never a public explorer\n`) +
      `Your payout: ${variants.standard.userAmount.toLocaleString()} sats`);
  } catch {}
};

// ---------------------------------------------------------------- claims in progress (desktop app, native engine)
// The main process keeps every claim in progress on disk and hands it to this page to run (claim:run) at once, after a
// restart, and again after a failure until a private pool accepts it. This page reports what happened. Each claim runs
// once at a time here too (single flight per id).
const claimApi = (typeof window !== "undefined" && window.puzzleboxClaims && typeof window.puzzleboxClaims.claimBegin === "function") ? window.puzzleboxClaims : null;
const claimRuns = new Map();
// The claim file panel (app/src/claim-file-panel.js): follows the claims the main process keeps.
const claimFilePanel = claimApi && !isBrowserMode() ? initClaimFilePanel({ api: claimApi }) : { refresh: async () => null };
const claimReporter = (record) => {
  const safe = (p) => p.catch((e) => console.warn("claim report failed:", e));
  const shown = (p) => p.finally(() => { claimFilePanel.refresh().catch(() => {}); });
  let standardTxid = null;   // the stored standard transaction, which the Shield variant must belong to
  return {
    // not "safe": if the signed transaction cannot be stored, nothing is submitted (the attempt fails and is retried)
    signed: (std, utxos) => { standardTxid = std.txid; return shown(claimApi.claimUpdate(record.id, {
      utxos: utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: Number(u.value), ...(u.prevTxHex ? { prevTxHex: u.prevTxHex } : {}) })),
      signed: { standardHex: std.hex, txid: std.txid, userAmount: Number(std.userAmount), fee: Number(std.fee), feeRateSatPerVb: Number(std.feeRateSatPerVb),
        ...(std.ladder?.length ? { ladder: std.ladder.map((v) => ({ hex: v.hex, txid: v.txid, fee: Number(v.fee), userAmount: Number(v.userAmount), feeRateSatPerVb: Number(v.feeRateSatPerVb) })) } : {}) },
    })); },
    // the Shield variant, kept before it is submitted (the claim file): failing to keep it never stops the submission
    shieldBuilt: (sh) => shown(safe(claimApi.claimUpdate(record.id, {
      shield: { hex: sh.hex, txid: sh.txid, standardTxid, userAmount: Number(sh.userAmount), shieldFee: Number(sh.shieldFee) },
    }))),
    accepted: (t) => shown(safe(claimApi.claimAccepted(record.id, {
      ...(t.shield && t.shield.ok && t.shield.txid ? { shield: { txid: t.shield.txid } } : {}),
      ...(t.slipstream && t.slipstream.ok && t.slipstream.txid ? { slipstream: { txid: t.slipstream.txid } } : {}),
    }))),
    failed: (error, offline) => shown(safe(claimApi.claimFailed(record.id, { error: String(error), offline: !!offline }))),
  };
};
// What a record holds of its signed transaction, as the found key's box takes it.
const signedFacts = (record) => (record.signed?.standardHex
  ? { address: record.payout, sats: record.signed.userAmount, txHex: record.signed.standardHex, txid: record.signed.txid } : {});
// The "not accepted yet" banner of each resent claim: taken down when the box takes that claim over.
const resentBanners = new Map();
// The key of each claim this page ran (the main process never sends it with claim:stopped), and the claims stopped.
const claimHex = new Map();
const stoppedClaims = new Set();
const dropResentBanner = (id) => {
  const old = resentBanners.get(id);
  try {
    if (old && $("result-banner").textContent === old) $("result-banner").hidden = true;
  } catch { /* the banner stays */ }
};
// The user stopped a claim from the tray: the box of its key says so. A claim this page never ran has no key here.
const onClaimStopped = ({ id, puzzle, payout, signed }) => {
  stoppedClaims.add(id);
  dropResentBanner(id);
  const hex = claimHex.get(id);
  if (hex) {
    const facts = signedFacts({ payout, signed });
    foundKey.claim({ puzzle, hex, retries: false, ...(facts.txHex
      ? { state: "waiting", reason: "you stopped retrying", pools: [], ...facts }
      : { state: "noclaim", reason: "you stopped this key's claim" }) });
  } else {
    setBanner(`You stopped retrying the claim for puzzle #${puzzle}. Its key stays in its FOUND-KEY file in the app's folder: submit the claim yourself, privately, via slipstream.mara.com.`, true, { claim: true });
  }
  claimFilePanel.refresh().catch(() => {});
};
// A claim whose transaction is already signed: send exactly it again to both pools (no key needed, no rebuild).
const resubmitSigned = async (record) => {
  const report = claimReporter(record);
  // The found key's box, if it shows this claim's key; otherwise (after a restart) the banner says how it went.
  const hex = BigInt("0x" + record.priv).toString(16).padStart(64, "0");
  const boxFacts = () => ({ puzzle: record.puzzle, hex, ...signedFacts(record) });
  const { shield, slipstream } = await submitHexToPools(record.signed.standardHex, { txid: record.signed.txid });
  terminalLog(`claim ${record.id}: resent ${record.signed.txid}: shield ${shield.ok ? "ok" : shield.error}; slipstream ${slipstream.ok ? "ok" : slipstream.error}`);
  if (shield.ok || slipstream.ok) {
    await report.accepted({ shield, slipstream });
    // signed while offline, or just before a crash: never watched, so its higher-fee versions would never go out
    const { txid, shield: variant, ladder: versions = [] } = record.signed;
    if (versions.length && record.utxos?.length && claimWatch?.snapshot()?.txids.standard !== txid) {
      const ladder = ladderWatchInfo(versions);
      try {
        startClaimWatch({ txids: { standard: txid, shield: variant?.txid || null, ladder: ladder.txids }, ladderRates: ladder.rates,
          outpoints: record.utxos.map((u) => ({ txid: u.txid, vout: u.vout })) }, versions);
      } catch (e) { terminalLog(`claim watch could not start: ${e.message}`); }
    }
    if (foundKey.holds(hex)) foundKey.claim({ ...boxFacts(), state: "accepted",
      pools: [shield.ok ? { name: "Rebar Shield", txid: shield.txid || record.signed.txid } : null,
        slipstream.ok ? { name: "MARA Slipstream", txid: slipstream.txid || record.signed.txid } : null].filter(Boolean) });
    else setBanner(`Claim for puzzle #${record.puzzle} accepted by a private pool (txid ${record.signed.txid}); it pays ${record.payout}.`, false, { claim: true });
  } else {
    await report.failed(`shield: ${shield.error}; slipstream: ${slipstream.error}`, !navigator.onLine);
    if (stoppedClaims.has(record.id)) return;   // stopped meanwhile: the app does not keep trying
    if (foundKey.holds(hex)) foundKey.claim({ ...boxFacts(), state: navigator.onLine ? "waiting" : "offline",
      reason: `shield: ${shield.error}; slipstream: ${slipstream.error}`, retries: true, pools: [] });
    else if (record.attempts === 0) {
      const text = `KEY FOUND for puzzle #${record.puzzle}: the claim was not accepted yet (${shield.error}); the app keeps trying. ` +
        `Standard tx hex, for a private submission at slipstream.mara.com only:\n\n${record.signed.standardHex}`;
      resentBanners.set(record.id, text);
      setBanner(text, true, { claim: true });
    }
  }
};
const runRecordClaim = (record) => {
  if (!claimApi || !record || !record.id || record.accepted) return null;   // a pool has it: nothing is sent again
  if (claimRuns.has(record.id)) return claimRuns.get(record.id);
  const run = (async () => {
    const priv = BigInt("0x" + record.priv);
    const hex = priv.toString(16).padStart(64, "0");
    claimHex.set(record.id, hex);
    if (record.state === "unverified") {
      // a key the worker reported before this page checked it (the app was restarted in between)
      const { privToAddress } = await import("./reference/address.js");
      if ((await privToAddress(priv)) !== record.address) {
        await claimApi.claimDismiss(record.id, "the key does not unlock the target address (independent check)").catch(() => {});
        terminalLog(`claim ${record.id}: the stored key failed the independent check; dismissed`);
        return;
      }
      record = await claimApi.claimUpdate(record.id, { verified: true });
    }
    ownClaims.add(record.puzzle);
    // a stored transaction is resent as it is; refused three times, it is built again (fresh fee and inputs)
    if (record.state === "signed" && record.signed && record.attempts < 3) return resubmitSigned(record);
    if (record.state === "signed") {
      // Before the stored transaction is dropped: after a restart the box is empty, and if the rebuild fails it must
      // not say "No claim was built". It takes over from the banner the resends left.
      const signed = signedFacts(record);
      if (signed.txHex) {
        foundKey.claim({ puzzle: record.puzzle, hex, state: "waiting", reason: record.lastError, pools: [], ...signed });
        dropResentBanner(record.id);
      }
      record = await claimApi.claimUpdate(record.id, { rebuild: true });
    }
    return runClaim({ priv, hex, addr: record.address, userPayoutAddress: record.payout, record });
  })().catch(async (e) => {
    console.error("claim run failed:", e);
    await claimApi.claimFailed(record.id, { error: `page: ${e.message}`, offline: !navigator.onLine }).catch(() => {});
  }).finally(() => claimRuns.delete(record.id));
  claimRuns.set(record.id, run);
  return run;
};
if (claimApi) claimApi.onClaimRun((r) => { claimFilePanel.refresh().catch(() => {}); runRecordClaim(r); });
if (claimApi) claimApi.onClaimStopped(onClaimStopped);
if (claimApi) ownClaims.load();
// a sealed key that cannot be opened here (a locked keyring, a reset Windows password): said once, with where it is (it
// is never run). The wording follows what sealed it (storage: "windows" or "keyring").
if (claimApi) claimApi.claimList().then((list) => {
  claimFilePanel.refresh().catch(() => {});
  const unopened = list.filter((r) => r.sealedUnopened);
  const stuck = unopened.map((r) => `puzzle #${r.puzzle} in ${r.file || "claims/claim-" + r.id + ".json"}`);
  const windows = unopened.some((r) => r.storage === "windows");
  const one = stuck.length === 1;
  if (stuck.length) setBanner(`${one ? "A found key is" : `${stuck.length} found keys are`} kept sealed in the app's folder (${stuck.join("; ")}), but ` +
    (windows
      ? `your Windows account could not open ${one ? "it" : "them"} (a sealed key opens only for the Windows user who found it, on this computer). Nothing was changed or deleted. Sign in as that user and restart the app; `
      : `your login keyring could not open ${one ? "it" : "them"}. Nothing was changed or deleted. Unlock the keyring and restart the app; `) +
    `the tray's "Show found key…" shows the ${one ? "file" : "files"}.`, true, { claim: true });
}).catch(() => {});

// Run the capability check (WGSL self-tests). The #tests section stays hidden
// while the run is in progress; it's only revealed if something fails. The
// Start button label is repurposed as the visible "we're working" indicator.
// Returns true on full pass.
//
// `includeDiagnostics` controls whether the off-path checks run at all. The automatic
// preflight leaves them OUT: they cannot affect a search, and on an RX 7800 XT one of them
// burns the full 25 s timeout and may leave the driver unhappy, so running them only to
// ignore the result is the worst of both. The manual "Run tests" button passes true, which
// keeps them available for exactly the driver-bug diagnosis they are good at.
const runCapabilityCheck = async ({ includeDiagnostics = false } = {}) => {
  const section = $("tests");
  // The progress bar now sits next to the (disabled) Start button; while the
  // check runs we show only that. The #tests detail panel (heading + results
  // table) stays hidden and is revealed only on failure or cancel.
  $("result-banner").hidden = true;   // clear any prior cancelled/failed banner from an earlier run
  $("tests-blurb").hidden = true;
  $("test-results").hidden = true;
  $("run-tests").hidden = true;
  section.hidden = true;
  $("tests-progress").hidden = false;

  // Let the user abort a bogged-down check and regain control of their system.
  const abort = new AbortController();
  const cancelBtn = $("cancel-tests");
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  const onCancel = () => { cancelBtn.disabled = true; abort.abort(); };
  cancelBtn.addEventListener("click", onCancel);

  const startBtn = $("start-search");
  const prevLabel = startBtn.textContent;
  startBtn.disabled = true;
  startBtn.textContent = "Checking capability of your processor…";

  // Get a live device BEFORE running anything. A device lost since the last check used to make
  // every test throw, so "Re-check GPU" reported broken hardware when the only thing wrong was
  // that Safari had reclaimed an idle device. Failing here is a genuine "cannot get a GPU" and is
  // reported as such rather than as a maths failure.
  let reacquired = false;
  try {
    const got = await ensureDevice();
    reacquired = got.reacquired;
    if (got.adapter) adapterRef = got.adapter;   // fingerprint must describe the CURRENT adapter
  } catch (e) {
    cancelBtn.removeEventListener("click", onCancel);
    cancelBtn.hidden = true;
    startBtn.textContent = prevLabel;
    $("tests-progress").hidden = true;
    showInitFailure(e);
    // Worth collecting here too, and for a different reason than the maths failure: this panel's
    // advice is platform-specific (enable Vulkan, use https, update the browser), so which OS and
    // which browser is the whole question. adapterRef may still name the adapter that was working
    // a moment ago, which is worth having; it may also be null, which the collector expects.
    void renderDiagnostics({ adapter: adapterRef });
    setBanner(`Could not get a WebGPU device for the capability check: ${e.message}`, true);
    terminalLog(`ERROR  could not get a WebGPU device for the capability check: ${e.message}`);
    return false;
  }

  let pass = 0, fail = 0, blockingFail = 0, diagnosticFail = 0, aborted = false, lastStarted = null, lastFailure = null;
  // Undefined against a stale cached tests.js, which isCompileFailure reads as "not a compile
  // phase", so an old pair degrades to the copy it already had rather than throwing.
  let lastFailurePhase = null;
  // Defaults false against a stale cached tests.js, so an old pair degrades to the copy it had.
  let lastFailureTimedOut = false;
  try {
    ({ pass, fail, blockingFail, diagnosticFail, aborted, lastStarted, lastFailure, lastFailurePhase, lastFailureTimedOut } =
      await runAllTests(abort.signal, { includeDiagnostics }));
  } finally {
    cancelBtn.removeEventListener("click", onCancel);
    cancelBtn.hidden = true;
    startBtn.textContent = prevLabel;
    $("tests-progress").hidden = true;
  }

  if (aborted) {
    // Cancelled by the user — not a pass, not a hardware failure. Let them retry.
    $("tests-heading").textContent = "Capability check cancelled";
    $("run-tests").hidden = false;
    section.hidden = false;
    setBanner(
      `Capability check cancelled — your system is free. Click "Re-run capability check" ` +
      `when ready; the search stays locked until the check passes.`,
      true
    );
    return false;
  }

  // Tolerate a STALE cached tests.js. A service worker or HTTP cache can serve an older
  // tests.js alongside this main.js, and the older one returns {pass, fail, aborted} with no
  // blockingFail. `undefined === 0` is false, so the gate then REFUSED A DEVICE ON WHICH EVERY
  // TEST HAD PASSED, and reported "Last test started: unknown" because the old runner never set
  // it. Reproduced exactly on Safari: a normal window failed while private browsing passed,
  // because private browsing has no cache to serve a stale module from.
  //
  // Falling back to `fail` is safe in the only direction that matters: it is the STRICTER
  // pre-change rule, so a mixed pair can over-block but never under-block. Second time this
  // session that a mixed old/new module pair has caused a confusing failure, so the rule is
  // worth stating: when a cross-module return shape changes, read it tolerantly.
  const blockingFailures = blockingFail ?? fail;
  if (blockingFail === undefined) {
    console.warn(
      "runAllTests() returned no blockingFail — a stale cached tests.js is being served against " +
      "this main.js. Falling back to the strict all-pass rule. A hard reload should fix it.",
    );
  }
  // Gate on BLOCKING failures only. A diagnostic failure means an off-path shader misbehaved
  // on this driver, which cannot affect a search, so refusing over it locks out working
  // hardware — confirmed on an RX 7800 XT and reproducible in two browsers.
  if (blockingFailures === 0 && pass > 0) {
    const fingerprint = await computeFingerprint(adapterRef);
    setStoredPreflight(fingerprint);
    if (diagnosticFail > 0) {
      // Worth telling them, and worth telling them it is harmless. Silence here would look
      // like we had not noticed; alarm would be wrong, because the production path passed.
      $("tests-blurb").hidden = false;
      $("test-results").hidden = false;
      $("run-tests").hidden = false;
      section.hidden = false;
      $("tests-heading").textContent =
        `Capability check passed (${diagnosticFail} off-path check${diagnosticFail === 1 ? "" : "s"} failed)`;
      setBanner(
        `Capability check PASSED. ${diagnosticFail} off-path diagnostic${diagnosticFail === 1 ? "" : "s"} ` +
        `failed on this driver; the search does not use ${diagnosticFail === 1 ? "it" : "them"}, so it is ` +
        `cleared to run. Details in the test panel.`,
        true
      );
    } else {
      section.hidden = true;   // clean pass — return to the clean state; search proceeds
    }
    // Put the refusal card away on a pass, because nothing else ever does and the footer's
    // "Re-check GPU" makes a fail-then-pass reachable. While that card is shown, the CSS rule
    // `.pane-right:has(> #gpu-status:not([hidden]))` hides EVERY sibling in the console: the Start
    // button, the payout field, the telemetry, the prize-split disclosure and the result banner.
    // So a re-check that passed used to enable a Start button the user could not see, announce it
    // in a banner the user could not read, and leave a card up saying the GPU had failed. Hiding
    // it here is what returns the console. First load is unaffected: it is already hidden.
    $("gpu-status").hidden = true;
    $("start-hint").hidden = true;   // the "enabled once the check passes" hint is now stale
    return true;
  }

  // Blocking failure: surface the section so the user can see which tests failed.
  $("tests-heading").textContent = `Capability check failed (${pass} pass, ${blockingFailures} blocking fail)`;
  $("tests-blurb").hidden = false;
  $("test-results").hidden = false;
  $("run-tests").hidden = false;
  section.hidden = false;
  // Name the adapter in the refusal. Every refusal report so far has cost a round trip to
  // establish which GPU was actually tested, and on hybrid-graphics machines the answer is
  // often the iGPU rather than the card the user has in mind.
  const info = adapterRef?.info || {};
  const adapterLine = info.description
    || [...new Set([info.vendor, info.architecture].filter(Boolean))].join(" · ")
    || "unknown";
  setGpuInfo(
    `GPU: ${adapterLine} · ${browserName() || "unknown browser"}\n` +
    `Failed test: ${lastStarted || (() => { try { return sessionStorage.getItem("puzzlecrack.lastStartedTest") || "none, it failed before any test ran"; } catch { return "unknown"; } })()}\n` +
    // The reason line is the most useful thing on this panel and it used to live only in the
    // results table, which is below the fold. Three reports arrived saying "it timed out" with
    // no way to tell a stuck compile from a stuck dispatch. Now it is the first thing they see.
    `Reason: ${lastFailure || "unknown"}`
  );
  // Three-way, and the order is load bearing. Device loss wins because a lost device can surface
  // as a compile error, and "your driver crashed" is the more urgent of the two true statements.
  // Compile is tested BEFORE timeout on purpose. A timeout that happened while the driver was
  // building the shader is still best described as a slow build, and the reload advice on that
  // copy is the right advice, so it must not be stolen by the generic stall story.
  const compileFailed = isCompileFailure(lastFailurePhase);
  // Narrows the compile story, rather than sitting beside it as a fifth branch: an Adreno failure
  // that is NOT a compile failure (a timeout, a lost device) still gets the story that fits it.
  // Substring on architecture because the reports read "adreno-7xx" and a future part will read
  // "adreno-8xx" or similar; vendor is checked too so a coincidence elsewhere cannot match.
  // Reuses the `info` already read above for the adapter line, rather than redeclaring it. The
  // syntax gate caught that; `node --check` on the .js would not have.
  const isAdreno = /adreno/i.test(String(info.architecture || "")) ||
                   /adreno/i.test(String(info.description || ""));
  setGpuStatus(deviceLostInfo()    ? GPU_STATUS_DEVICE_LOST
             : compileFailed && isAdreno ? GPU_STATUS_ADRENO
             : compileFailed       ? GPU_STATUS_COMPILE_FAILED
             : lastFailureTimedOut ? GPU_STATUS_TIMED_OUT
             : GPU_STATUS_CHECK_FAILED);
  $("gpu-status").hidden = false;
  // Deliberately not awaited. The panel is complete and readable at this point; the diagnostics
  // add to it a moment later, and the banner below must not wait on a GPU probe to be set.
  void renderDiagnostics({ adapter: adapterRef, coordinator });
  // A lost device is a driver crash, not broken maths, and saying so matters: the two need
  // completely different responses from the user. Updating the driver or closing whatever else
  // is hammering the GPU can fix the first and will never fix the second.
  const lost = deviceLostInfo();
  // If we had to re-acquire the device to run at all, say so. A driver that drops devices and
  // then fails the checks is a different story from one that simply computes wrong answers, and
  // the user can act on the first.
  const lostNote = reacquired
    ? ` The previous GPU device had been lost, so a fresh one was acquired for this check.`
    : ``;
  setBanner(
    lost
      ? `GPU DRIVER CRASHED during the capability check on ${adapterLine} (${lost.reason}). ` +
        `This is a driver or system fault rather than broken math. Reloading may work; so may ` +
        `updating the GPU driver or closing other GPU-heavy apps. See test panel.`
      : `Capability check FAILED (${pass} pass, ${blockingFailures} blocking fail) on ${adapterLine}.` +
        lostNote +
        // Same correction as the panel titles, and in the same order. Note this text is currently
        // unreachable: the `.pane-right:has(> #gpu-status:not([hidden]))` rule puts #result-banner
        // at display:none for the whole of a refusal, measured. Fixed anyway, on the bet that the
        // rule changes, and because leaving parallel strings lying is how they drift apart.
        (compileFailed
          ? ` Your graphics driver could not build the search code, so it will not run. See test panel.`
          : lastFailureTimedOut
            ? ` Your GPU stopped responding during the check, so it will not run. See test panel.`
            : ` Math the search depends on is broken here, so it will not run. See test panel.`),
    true
  );
  return false;
};

// Defensive double-check from the Start handler. Cheap when the fingerprint is
// already cached (the auto-run on load will normally have populated it).
const ensurePreflightPassed = async () => {
  if (NATIVE_ENGINE) return true;   // the worker ran its known-answer self-test before it said "ready"
  const fingerprint = await computeFingerprint(adapterRef);
  const stored = getStoredPreflight();
  if (preflightIsValid(stored, fingerprint)) return true;
  $("tests-heading").textContent = "Checking capability of your processor…";
  return runCapabilityCheck({ includeDiagnostics: false });
};

const wireSearch = () => {
  const startBtn = $("start-search");
  const stopBtn  = $("stop-search");

  const start = async () => {
    const rangeStart = RANGE_START;
    const rangeEnd   = RANGE_END;
    const targetAddress = TARGET_ADDRESS;
    $("user-payout-address").removeAttribute("aria-invalid");
    startBtn.disabled = true;
    stopBtn.disabled  = true;     // re-enabled after preflight finishes

    // A valid payout address is required: there is no built-in fallback. The address used at Start is kept for the claim.
    // (A plain browser claims nothing, so it asks for none.)
    if (!isBrowserMode()) {
      const pay = $("user-payout-address").value.trim();
      // checksum included: a typo is caught now, not when a key is found and the claim cannot be built to it
      if (!(await isValidBitcoinAddress(pay))) {
        payoutProblem(pay ? "This is not a valid Bitcoin address (a character is probably mistyped). Check it: the prize is paid to it and to nothing else."
                          : "Enter your payout address first: a found prize is paid to it, and to nothing else.");
        payoutSlot();
        startBtn.disabled = false;
        return;
      }
      searchPayout = pay;
    }
    claimSetup?.remind();   // no copy of the claim key saved yet: show the note again (the search still starts)
    refreshReady();
    if (KANGAROO && !NATIVE_ENGINE) {
      setBanner(`Puzzle #${PUZZLE_NUMBER} is searched with the kangaroo method, which needs the desktop app's native engine. Pick a puzzle up to #120 to search in the browser.`, true);
      startBtn.disabled = false;
      return;
    }
    // Preflight: silent if fingerprint matches; visible run otherwise.
    const ok = await ensurePreflightPassed();
    if (!ok) {
      startBtn.disabled = false;
      return;
    }

    if (!coordinator) {
      coordinator = NATIVE_ENGINE ? new NativeCoordinator() : new SearchCoordinator();
      try {
        await coordinator.setup();
      } catch (e) {
        setBanner("Search shader setup failed: " + e.message, true);
        coordinator = null;
        startBtn.disabled = false;
        return;
      }
    }

    stopBtn.disabled = false;
    $("result-banner").hidden = true;
    foundKey.clearPractice();   // a real key stays
    const idleLabel = startBtn.textContent;
    startBtn.textContent = "Searching…";
    startBtn.classList.add("searching");
    if (document.activeElement === startBtn) stopBtn.focus();   // one button slot: Start gives way to Stop, so keyboard focus follows it
    $("user-payout-address").disabled = true;   // the address used at Start is the one the claim uses: no editing it mid-search

    // Successful use: search is running and the user provided a valid payout
    // address. Don't surface the install CTA the instant cracking starts — it
    // reads as too sudden. The first such start arms it (revealed when the user
    // next returns to the tab); a second start reveals it right away.
    if (!isBrowserMode() && isLikelyBitcoinAddress($("user-payout-address").value.trim())) noteSearchStarted();

    coordinator.throttlePct = THROTTLE_PCT;
    if (THROTTLE_PCT < 100) terminalLog(`Throttle: GPU duty cycle ${THROTTLE_PCT}%`);
    const startTs = performance.now();
    let achNotedAt = 0;
    kangarooRunId++;
    terminalLog(`SEARCH START range=0x${rangeStart.toString(16)}..0x${rangeEnd.toString(16)} target=${targetAddress}`);
    searchOn = true;
    renderSearchState();
    lifetime.startSession();
    coverage.startSession();
    const readyTimer = setInterval(refreshReady, READY_REFRESH_MS);   // the pools and the prize, while it runs
    // (fee quotes are for the claim only)
    if (!PRACTICE) feeTracker.start();
    try {
      await coordinator.start({
        rangeStart, rangeEnd, targetAddress, puzzle: PUZZLE_NUMBER, payout: searchPayout,
        ...(KANGAROO ? { kangarooPuzzle: PUZZLE_NUMBER, onKangaroo: (st) => {
          kangarooPanel?.update(st, { still: staleSpeed() });
          if (performance.now() - achNotedAt >= 1000) {
            achNotedAt = performance.now();
            noteFact({ searching: true, puzzle: PUZZLE_NUMBER, method: "kangaroo", kangarooRun: kangarooRunId, jumpsSession: st.jumpsSession });
          }
        } } : {}),
        // a key from the native engine that came close to the target: checked again here (closest-call.js) before it is kept
        onClosest: async ({ priv, bits }) => {
          try {
            if (!closest) return;
            const gen = keyStream?.generation;   // a Stop while the key is being checked drops its stream line
            const r = await closest.offer({ priv, bits });
            if (!r.kept) return;
            showClosest(true);   // a runner-up that makes the top five is shown too, but only a new best is news
            if (!r.improved) return;
            keyStream?.addClosest(r.record, gen);
            // the practice puzzle keeps its closest call but it never counts toward achievements; a toast only when one unlocks
            if (!PRACTICE) noteFact({ puzzle: PUZZLE_NUMBER, closestBits: r.record.bits, closestTwin: matchChars(r.record.address, TARGET_ADDRESS) >= 4 });
          } catch (e) { console.warn("closest call:", e); }
        },
        onProgress: ({ totalChecked, rate, dispatchKeys, chunkPriv, chunkSpan, chunkThreads, chunkDone }) => {
          // rate is null until the first dispatch lands in the rolling window.
          // paused or stopped, a late update carries a stale speed: none is shown or counted on
          const still = staleSpeed();
          $("m-rate").textContent = still || rate === null ? "—" : fmtBig(Math.floor(rate));
          $("m-total").textContent = fmtBig(totalChecked);
          if (!KANGAROO) {
            lifetime.observe(totalChecked); showLifetime();
            if (!still && rate > 0) coverageRate = rate;
            coverage.observe({ sessionTotal: totalChecked, chunkStart: chunkPriv }); showCoverage();
            keyStream?.observe({ chunkPriv, chunkSpan, chunkThreads, chunkDone });
          }
          // Achievements, once a second at most: the practice range is too small for its share to mean anything, and
          // kangaroo jumps are not keys checked (onKangaroo reports them, for the milestones only)
          if (performance.now() - achNotedAt >= 1000) {
            achNotedAt = performance.now();
            noteFact({ searching: true, puzzle: PUZZLE_NUMBER, method: KANGAROO ? "kangaroo" : "scan",
              ...(KANGAROO ? {} : { lifetimeKeys: lifetime.value() }),
              ...(KANGAROO || PRACTICE ? {} : { share: coverage.stats().fraction }) });
          }
          $("m-range").textContent = "0x" + chunkPriv.toString(16);
          // no "This device" rung for kangaroo: its panel shows the time left
          if (!KANGAROO && !still) liveRung.update({ rate, rangeBig: rangeEnd - rangeStart });
          $("m-dispatch").textContent = fmt(dispatchKeys);
          noteDispatch();
          if (CONSOLE_MODE) {
            const now = performance.now();
            if (now - lastConsoleProgressAt >= CONSOLE_PROGRESS_INTERVAL_MS) {
              lastConsoleProgressAt = now;
              terminalLog(
                `CHECKED total=${totalChecked.toString()} keys, ` +
                `rate=${rate === null ? "—" : Math.floor(rate).toLocaleString() + " keys/s"}, ` +
                `chunk=0x${chunkPriv.toString(16)}`
              );
            }
          }
        },
        onHit: async ({ priv, addr, verified }) => {
          if (!verified) {
            terminalLog(`Spurious GPU hit rejected by CPU verification: priv=0x${priv.toString(16)}`);
            setBanner(`A key reported by the GPU failed the independent check (priv=0x${priv.toString(16)}); ignored, the search goes on.`, true);
            if (claimApi) {
              // the worker's record of it is set aside (only an unchecked key can be)
              try { const want = priv.toString(16); for (const r of await claimApi.claimList()) if (r.state === "unverified" && r.priv && r.priv.replace(/^0+/, "") === want) await claimApi.claimDismiss(r.id, "failed the independent check"); }
              catch (e) { console.warn("could not dismiss the claim record:", e); }
            }
            return;
          }
          const hex = priv.toString(16).padStart(64, "0");
          if (!PRACTICE) ownClaims.add(PUZZLE_NUMBER);   // this key's claim is ours, not "solved by someone else"
          // The key is shown on the Search tab: open it, whatever tab is showing (a failure here never stops the claim).
          try { showTab("puzzle"); } catch (e) { console.warn("could not open the Search tab:", e); }
          // A plain browser never stores, seals or claims a key: it is shown once, here, and that is all it does with it.
          // This stays above every path below that saves or sends (saveRecoveredKey, claimBegin, runClaim).
          if (isBrowserMode()) {
            showFoundKey({ hex, addr, puzzle: PUZZLE_NUMBER, secs: ((performance.now() - startTs) / 1000).toFixed(1) }, { setBanner });
            coordinator?.stop();   // a found key ends the search; the key's box stays
            return;
          }
          terminalLog(`HIT verified priv=0x${hex} address=${addr}`);
          // Always log the privkey first, before anything else can fail.
          console.log("=== PRIZE PRIVATE KEY (save this immediately) ===");
          console.log("priv hex:", hex);
          console.log("address:", addr);

          // The practice puzzle: the key is found, shown and saved like any other, but claiming is disabled.
          if (PRACTICE) {
            const saved = saveRecoveredKey({ privHex: hex, address: addr });
            foundKey.found({ puzzle: PUZZLE_NUMBER, hex, state: "practice", keyLost: !saved,
              keyNote: saved ? "The key is saved in this browser." : "The key could not be saved in this browser." });
            return;
          }

          // on screen at once: the claim fills in the rest as it goes
          foundKey.found({ puzzle: PUZZLE_NUMBER, hex, state: "found", address: searchPayout });

          if (claimApi) {
            // the main process already holds the record (with the payout address of this search); take it and run it
            try {
              const record = await claimApi.claimBegin({ priv: hex, puzzle: PUZZLE_NUMBER, payout: searchPayout, verified: true });
              if (record.id) claimHex.set(record.id, hex);
              // a claim that had ended, found again when the key's own file could not be written
              const unsaved = record.keyUnsaved ? { keyLost: true,
                keyNote: `WARNING: the key could not be saved to a file (${record.keyUnsaved}). COPY IT NOW: it is not kept anywhere else.` } : {};
              // accepted, also when its key's file could not be written yet: nothing is sent again
              if (record.state === "accepted" || record.accepted) { foundKey.claim({ puzzle: PUZZLE_NUMBER, hex, state: "earlier", ...signedFacts(record), ...unsaved }); return; }
              // stopped from the tray earlier: the receipt holds no key and nothing runs it, so nothing is sent
              if (record.state === "dismissed") {
                const signed = signedFacts(record);   // its receipt keeps a transaction that was already signed
                foundKey.claim({ puzzle: PUZZLE_NUMBER, hex, retries: false, ...(signed.txHex
                  ? { state: "waiting", reason: "you stopped this claim earlier", pools: [], ...signed }
                  : { state: "noclaim", reason: "you stopped this key's claim earlier" }), ...unsaved });
                return;
              }
              await runRecordClaim(record);
              return;
            } catch (e) { console.error("claim record unavailable, claiming directly:", e); }
          }
          // the payout address this search was started with (a later edit of the field does not move the prize)
          await runClaim({ priv, hex, addr, userPayoutAddress: searchPayout });
        },
        onDeviceLost: (info) => {
          const keys = info?.keysPerDispatch ? info.keysPerDispatch.toLocaleString() : null;
          if (info?.reacquiring) {
            // One line per re-acquire attempt, numbered, because only a screenshot from a Windows
            // machine can show this path working and the number is what makes it legible.
            setBanner(
              `GPU device lost. Reduced to ${keys} keys/dispatch; waiting for the GPU to come ` +
              `back (attempt ${info.attempt} of ${info.of})…`, true);
          } else if (info?.recovering) {
            // Neutral on the cause: the catch cannot tell a watchdog kill from a driver crash,
            // and the Intel report was the latter.
            setBanner(
              `GPU device lost, usually the OS watchdog interrupting an over-long dispatch. ` +
              `Reducing to ${keys} keys/dispatch and recovering (loss ${info.attempt} of ${info.of})…`, true);
          } else if (info?.reason === "acquire") {
            // Same advice as the refusal panel, because the user is about to reload into it.
            setBanner(
              `WebGPU device lost and the browser would not hand back a GPU` +
              (info.error ? ` (${info.error})` : "") +
              `. Quit the browser completely and open it again; a reload alone often keeps the ` +
              `dead device.`, true);
          } else if (info?.reason === "setup") {
            // A GPU came back; rebuilding the search on it failed. Quitting the browser is not
            // the fix for a compile or allocation error, so it is not the advice.
            setBanner(
              `WebGPU device recovered, but the search could not be rebuilt on it` +
              (info.error ? ` (${info.error})` : "") +
              `. Reload to try again. If it repeats, press Copy full report and send me what it copies.`, true);
          } else if (info?.reason === "watchdog") {
            setBanner(
              `WebGPU device lost ${info.of || 4}+ times in a row and could not recover` +
              (keys ? ` even at ${keys} keys/dispatch` : "") +
              `. This GPU's watchdog may be too aggressive for this workload. Reload to try again.`, true);
          } else {
            setBanner(
              `WebGPU device lost and could not recover` +
              (keys ? ` even at ${keys} keys/dispatch` : "") +
              `. Reload to try again.`, true);
          }
        },
      });
    } finally {
      feeTracker.stop();
      clearInterval(readyTimer);
      noteFact({ searching: false });
      keyStream?.stop();
      lifetime.flush();
      coverage.flush(); showCoverage(true);
      searchOn = false;
      if (!coordinator.refused) searchRan = true;   // a start the engine refused ran nothing: no "Stopped"
      renderSearchState();
      const refocusStart = document.activeElement === stopBtn;
      startBtn.disabled = false;
      stopBtn.disabled  = true;
      startBtn.textContent = idleLabel;
      startBtn.classList.remove("searching");
      if (refocusStart) startBtn.focus();
      $("user-payout-address").disabled = false;
      const elapsed = ((performance.now() - startTs) / 1000).toFixed(1);
      console.log(`search loop ended after ${elapsed}s`);
      terminalLog(`search loop ended after ${elapsed}s`);
    }
  };

  startBtn.addEventListener("click", start);
  stopBtn.addEventListener("click", () => coordinator?.stop());

  // Returns the start handler so the autostart path can fire it.
  return start;
};

// The desktop app says what it really does (no "your browser", no WebGPU): an element's data-desktop text replaces its
// text there. The browser page keeps the text in the HTML.
const DESKTOP_APP = typeof window !== "undefined" && !!window.puzzleboxApp;
const applyDesktopWording = () => {
  if (!DESKTOP_APP) return;
  for (const el of document.querySelectorAll("[data-desktop]")) el.textContent = el.dataset.desktop;
};

const main = async () => {
  applyDesktopWording();
  if (isBrowserMode()) hideNativeOnly();
  // The claim's third-party libraries: check them now (locally, no network, when vendored), not on the day a key is found.
  // A claim watch in progress when the app last closed continues here (read-only; nothing is re-submitted).
  if (!isBrowserMode()) try {
    const w = createClaimWatch({ storage: window.localStorage, onEvent: onClaimEvent });
    if (w.resume()) claimWatch = w;
    if (claimWatch) {
      const l = newLadder();
      if (l.resume()) { claimLadder = l; updateLadderButton(); }
    }
  } catch (e) { terminalLog(`claim watch could not resume: ${e.message}`); }

  ready?.set("ready-libs", libsLine(null));
  checkPayout();
  refreshReady();
  if (!isBrowserMode()) claimLibsPreflight().then((r) => {
    ready?.set("ready-libs", libsLine(r.mode));
    if (r.mode === "vendored") {
      terminalLog(`Claim libraries: vendored and verified (${Object.entries(r.versions || {}).map(([k, v]) => `${k} ${v}`).join(", ")})`);
    } else if (r.mode === "cdn") {
      terminalLog("WARNING claim libraries are not vendored: they would be fetched from esm.sh at the moment a key is found. Run: npm run vendor:claim");
      // Informational, so NOT in #result-banner (hard errors, and a found key's text if its box fails).
      setClaimStatus("The claim's libraries are not bundled yet: they would be downloaded from a CDN at the moment a key is found. " +
        "Run `npm run vendor:claim` once, then restart.", "warn");
    } else {
      terminalLog(`ERROR claim libraries: ${r.problems.join("; ")}`);
      setBanner(`Claim libraries problem: ${r.problems.join("; ")}. A claim could fail. ` +
        "Re-run `npm run vendor:claim`, or restore app/vendor from your repository.", true);
    }
  }).catch((e) => { ready?.set("ready-libs", libsLine("broken")); terminalLog(`ERROR claim libraries preflight: ${e.message}`); });


  // No service worker is registered: nothing is cached for offline use.
  showBuildVersion();

  // Capture (and suppress) the browser's install prompt now, so it's ready if
  // the user reaches a successful search start. Must be registered early — the
  // beforeinstallprompt event can fire before init finishes. Not in a plain
  // browser: its offer (an app that works offline) needs a service worker.
  if (!isBrowserMode()) wireInstallPrompt();

  // Tab-visibility notice. Registered early and always: the title and favicon
  // swap has to be armed before any search starts.
  wireTabVisibilityNotice();

  // Drain queued claims as soon as we're online (now or later). A hit is a
  // once-in-a-never event, so we don't surface live network/queue status — the
  // auto-drain quietly submits the queued tx to Shield's private RPC and relays
  // the encrypted backup copy (to the install's claim key) over Nostr when connectivity returns
  // (neither is a public-mempool broadcast).
  // Names whichever private pool(s) took the queued tx. `s.shield` / `s.slipstream`
  // are the per-pool results; `s.ok` is "at least one accepted".
  const submitNote = (s) => {
    if (!s) return "";
    if (s.alreadySubmitted) return " Already submitted earlier.";
    if (s.ok) {
      const pools = [s.shield?.ok ? "Rebar Shield" : null, s.slipstream?.ok ? "MARA Slipstream" : null]
        .filter(Boolean).join(" and ");
      return ` Submitted privately to ${pools || "a private pool"} (txid ${s.txid}).`;
    }
    return ` Both private submissions failed (${s.error}). Submit the tx hex yourself privately via slipstream.mara.com.`;
  };
  if (!isBrowserMode()) wireAutoDrain((result) => {   // (a plain browser has no queued claims)
    // The box of a key found while offline learns how its claim went, first: what it takes is not said again in a banner.
    // About the pools, only this drain's own submission counts: an entry kept for its backup copy alone is "ok" without
    // one. A refused claim is not "kept trying": the queue sends again only at the next reconnect or page load, if at all.
    const inBox = new Set();
    for (const q of [...result.relayed, ...(result.submitted ?? []), ...result.failed]) {
      const news = q.relayResult?.anyAccepted ? { backup: "Backup copy sent, encrypted to your claim key." } : {};
      if (q.submit?.ok && !q.submit.alreadySubmitted) {
        Object.assign(news, { state: "accepted", pools: [q.submit.shield?.ok ? { name: "Rebar Shield", txid: q.submit.shield.txid } : null,
          q.submit.slipstream?.ok ? { name: "MARA Slipstream", txid: q.submit.slipstream.txid } : null].filter(Boolean) });
      } else if (q.submit && !q.submit.ok) {
        Object.assign(news, { state: "waiting", reason: q.submit.error, retries: false, pools: [] });
      }
      if (foundKey.updateClaim(q.txid, news)) inBox.add(q.txid);
    }
    for (const b of result.relayed) {
      if (inBox.has(b.txid)) continue;
      const accepted = b.relayResult.perRelay.filter((r) => r.ok).length;
      setBanner(`Backup copy of queued claim ${b.txid} sent to your claim key (${accepted} relay${accepted === 1 ? "" : "s"} accepted); ${b.userAmount.toLocaleString()} sats → ${b.userAddress}.${submitNote(b.submit)}`, false, { claim: true });
    }
    for (const s of result.submitted ?? []) {
      if (inBox.has(s.txid)) continue;
      setBanner(`Queued claim ${s.txid}: ${s.userAmount.toLocaleString()} sats → ${s.userAddress}.${submitNote(s.submit)}`, false, { claim: true });
    }
    for (const f of result.failed) {
      if (inBox.has(f.txid)) continue;
      if (!f.wrap) { setBanner(`Queued claim ${f.txid} not submitted yet. Will retry on next online transition.${submitNote(f.submit)}`, true, { claim: true }); continue; }
      setBanner(`Queued claim ${f.txid} still not relayed: ${f.error}. Will retry on next online transition.${submitNote(f.submit)}`, true, { claim: true });
    }
  });

  // Claims in progress may run from here on: before the engine check, since a claim does not need the GPU at all.
  if (claimApi) claimApi.claimReady().catch((e) => console.warn("claim ready:", e));

  if (NATIVE_ENGINE) {
    // Surface engine messages (worker restarts, errors) in the page's banner.
    window.addEventListener("puzzlebox-native-message", (ev) => setBanner(ev.detail.msg, !!ev.detail.isError));
  }
  try {
    if (NATIVE_ENGINE) {
      const info = await window.puzzleboxNative.info();   // resolves once the worker passed its self-test
      // which workers run (electron/engine-pool.js: CUDA for NVIDIA, Vulkan for AMD and Intel)
      const backs = [...new Set((Array.isArray(info.gpus) ? info.gpus : []).filter((g) => g.enabled).map((g) => g.backend === "vulkan" ? "Vulkan" : "CUDA"))];
      const engineName = `native ${backs.length ? backs.join(" + ") : info.engine === "vulkan" ? "Vulkan" : "CUDA"}`;
      $("m-gpu").textContent = `${info.gpu} · ${engineName}`;
      terminalLog(`GPU adapter: ${info.gpu} (${engineName} engine, ${info.threads} threads)`);
      terminalLog(`Native self-test: ${info.selftest}`);
    } else {
    const { adapter, device } = await initWebGPU();
    adapterRef = adapter;
    // Surface which adapter is actually running: on dual-GPU machines the
    // high-performance hint can lose to the display-attached iGPU, and a rate
    // report is meaningless without knowing which silicon produced it.
    //
    // The browser is named too, because it matters as much as the silicon here
    // (Firefox measured 44% of Chromium on the same M3 Pro) and because Firefox
    // reports no vendor or architecture, which used to leave this tile saying only
    // "unknown". Keeping "unknown" alongside the browser is deliberate: it reports
    // that the GPU is unidentified AND explains why in the same breath.
    // Deduplicated because Safari reports vendor and architecture both as "apple",
    // and "apple · apple" reads like a bug. The kangaroo demo already did this; the
    // main page never did, and adding a third segment made it read worse still.
    const info = adapter.info || {};
    const gpuPart = info.description ||
      [...new Set([info.vendor, info.architecture].filter(Boolean))].join(" · ");
    $("m-gpu").textContent =
      [gpuPart || "unknown", browserName()].filter(Boolean).join(" · ");
    console.log("WebGPU adapter ready.", {
      features: [...adapter.features],
      maxComputeWorkgroupSizeX: adapter.limits.maxComputeWorkgroupSizeX,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxComputeInvocationsPerWorkgroup: adapter.limits.maxComputeInvocationsPerWorkgroup,
    });
    // Headless Chrome with no usable Vulkan silently falls back to SwiftShader, a CPU renderer.
    // It is orders of magnitude too slow for the search and its GPU process crashes on the
    // search kernel, so in console mode stop here and say why.
    const adapterText = [info.vendor, info.architecture, info.device, info.description].join(" ").trim();
    if (CONSOLE_MODE && /swiftshader|llvmpipe|software/i.test(adapterText)) {
      terminalLog(`ERROR  Chrome is using a SOFTWARE renderer (SwiftShader), not your GPU (${adapterText}). ` +
        "Search not started. Run without --headless so Chrome opens a normal window on your GPU.");
      return;
    }
    terminalLog(`GPU adapter: ${adapterText || "unknown"}`);
    }
  } catch (e) {
    terminalLog(`ERROR  WebGPU unavailable, capability check cannot run: ${e.message}`);
    showInitFailure(e);
    // Worth collecting here too, and for a different reason than the maths failure: this panel's
    // advice is platform-specific (enable Vulkan, use https, update the browser), so which OS and
    // which browser is the whole question. There is no adapter, and the collector expects that.
    void renderDiagnostics({ adapter: null });
    return;
  }

  const startHandler = wireSearch();
  $("start-search").disabled = true;     // re-enabled after capability check passes

  // Pre-fill the form from link params NOW, before the (possibly multi-second) capability check.
  // All share values were strictly validated by
  // parseShareParams (regex character-class + length), so we only see safe
  // strings; we assign via .value/.checked, never .innerHTML.
  // Restore the last-typed payout address so a returning visitor can press
  // Start without re-entering it. An explicit ?pay= share param wins for this
  // load (the share mechanic), but doesn't overwrite the stored value.
  if (!isBrowserMode()) try {
    const savedPay = localStorage.getItem(PAYOUT_KEY);
    if (savedPay) $("user-payout-address").value = savedPay;
  } catch { /* storage unavailable — start with an empty field */ }
  const share = parseShareParams();
  if (share.pay) $("user-payout-address").value = share.pay;
  payoutSlot();   // filled by code: no input event
  checkPayout();

  // Capability check: auto-run inline on first visit (or after code/driver
  // change). When cached for this (adapter, shader-source) combo, the section
  // stays hidden and Start is enabled immediately.
  const fingerprint = NATIVE_ENGINE ? "native" : await computeFingerprint(adapterRef);
  const stored = getStoredPreflight();
  // --console mode always runs the real suite on app start. A cached pass is ignored so the
  // terminal gets a live PASS/FAIL stream and a DONE summary on every launch.
  let consoleCheckFailed = false;
  if (NATIVE_ENGINE) {
    // Same lines the tray app's status parser expects from the WebGPU path.
    terminalLog("Console mode: starting capability check on app start");
    try { navigator.locks?.request("puzzlebox-background", () => new Promise(() => {})); } catch { /* optional */ }
    terminalLog("RESULT capability check PASSED");
    $("start-search").disabled = false;
    $("start-hint").hidden = true;
  } else if (CONSOLE_MODE) {
    terminalLog("Console mode: starting capability check on app start");
    // Holding a Web Lock marks the page as doing real work, so Chrome does not freeze it while
    // the window is minimized or hidden. Held for the life of the page.
    try { navigator.locks?.request("puzzlebox-background", () => new Promise(() => {})); }
    catch { /* not available: the search still runs, only the freeze protection is lost */ }
    $("tests-heading").textContent = "Checking capability of your processor…";
    const ok = await runCapabilityCheck({ includeDiagnostics: false });
    terminalLog(ok ? "RESULT capability check PASSED" : "RESULT capability check FAILED");
    if (ok) $("start-search").disabled = false;
    else consoleCheckFailed = true;
  } else if (preflightIsValid(stored, fingerprint)) {
    console.log(`capability check cached, last passed ${stored.passedAt}`);
    $("start-search").disabled = false;
    $("start-hint").hidden = true;   // already passed (cached) — the hint is stale
  } else {
    $("tests-heading").textContent = "Checking capability of your processor…";
    const ok = await runCapabilityCheck({ includeDiagnostics: false });
    if (ok) $("start-search").disabled = false;
  }

  // Runs LAST, and only if nothing else has claimed the panel. A refusal has already filled it
  // with something strictly more useful, and overwriting a real failure with a requested report
  // would be a poor trade.
  if (diagRequested() && $("gpu-status").hidden) {
    setGpuStatus(GPU_STATUS_DIAGNOSTIC);
    // The card's illustration is a sad puzzle piece with a piece missing, which is right for the
    // four failure stories and a lie above the words "Nothing is wrong".
    const face = document.querySelector(".gpu-sad");
    if (face) face.hidden = true;
    const info = adapterRef?.info || {};
    setGpuInfo(
      `GPU: ${info.description
        || [...new Set([info.vendor, info.architecture].filter(Boolean))].join(" · ")
        || "unknown"} · ${browserName() || "unknown browser"}\n` +
      `Capability check: passed`
    );
    $("gpu-status").hidden = false;
    void renderDiagnostics({ adapter: adapterRef, coordinator });
  }

  // Manual re-check from the footer link and the in-section button.
  const triggerRecheck = async (e) => {
    if (e) e.preventDefault();
    $("tests-heading").textContent = "Re-checking capability of your processor…";
    $("start-search").disabled = true;
    const ok = await runCapabilityCheck({ includeDiagnostics: true });
    if (ok) $("start-search").disabled = false;
  };
  $("run-tests").addEventListener("click", triggerRecheck);
  $("recheck-capability")?.addEventListener("click", triggerRecheck);   // footer control; the footer is gone since 4.20

  // Parse share params and pre-fill the form. All values were strictly
  // validated by parseShareParams (regex character-class + length) before
  // returning, so we only ever see safe strings here. We assign via .value
  // (the input element doesn't interpret HTML), never .innerHTML.
  // Populate the read-only target + range display from config.js.
  if ($("cfg-target")) $("cfg-target").textContent = TARGET_ADDRESS;
  if ($("cfg-range")) $("cfg-range").textContent =
    "0x" + RANGE_START.toString(16) + "  →  0x" + RANGE_END.toString(16);

  // Autostart: fire the start handler once the WebGPU adapter is ready.
  // The preflight (test-suite gate) is owned by startHandler itself; if tests
  // need to run they will, blocking until they pass.
  if (share.autostart && share.pay && consoleCheckFailed) {
    terminalLog("Autostart skipped: capability check failed, search will not run.");
  } else if (share.autostart && share.pay) {
    setBanner(`Autostart requested. Payout address: ${share.pay}. Starting…`);
    terminalLog(`Autostart: starting search, payout address ${share.pay}`);
    // Defer one tick so the UI paints the banner before the modal blocking
    // alert() that may pop on hit.
    setTimeout(() => startHandler(), 50);
  }
};

main();
