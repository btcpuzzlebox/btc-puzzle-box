// Entry point. Initialises WebGPU, wires the test runner, and wires the search
// start/stop buttons. Tests run as a silent preflight on Start when the
// (adapter + shader source) fingerprint matches the last successful run; only
// re-validation due to a code/driver change blocks Start with a visible run.

import { initWebGPU, describeWebGPUFailure, browserName, deviceLostInfo, ensureDevice, isDeviceRefusal } from "./webgpu.js";
import { runAllTests, isCompileFailure } from "./tests.js";
import { SearchCoordinator } from "./coordinator.js";
import { NativeCoordinator } from "./native-engine.js";
import { PUZZLE_UTXOS } from "./puzzle-utxos.js";
import { enqueue as enqueueClaim, wireAutoDrain, saveRecoveredKey, submitHexToPools } from "./claim-queue.js";
import { claimLibsPreflight } from "./claim-libs.js";
import { createClaimWatch } from "./claim-watch.js";
import { createFeeTracker, decideClaimFee } from "./claim-fee.js";
import { parseShareParams, isLikelyBitcoinAddress, isValidBitcoinAddress } from "./share.js";
import { TARGET_ADDRESS, RANGE_START, RANGE_END } from "./config.js";
import { claimRecipient } from "./claim-relay.js";
import { initClaimSetup } from "./claim-setup.js";

import { testBigintWGSL }    from "./shaders/test_bigint.js";
import { testSha256WGSL }    from "./shaders/test_sha256.js";
import { testRipemd160WGSL } from "./shaders/test_ripemd160.js";
import { testSecp256k1WGSL } from "./shaders/test_secp256k1.js";
import { testPipelineWGSL }  from "./shaders/test_pipeline.js";
import { searchWGSL }        from "./shaders/search.js";
import { createLifetimeCounter } from "./lifetime.js";
import { initGpuPanel } from "./gpu-panel.js";
import { initPuzzlePicker } from "./puzzle-picker.js";
import { createSolvedWatch } from "./solved-watch.js";
import { cachedUtxos } from "./puzzle-select.js";
import { createCoverage, describeChance, chanceWithin, DAY_S, YEAR_S, COVERAGE_BUCKETS } from "./coverage.js";
import { PUZZLE_NUMBER, SEARCH_METHOD } from "./config.js";
import { initKangarooPanel } from "./kangaroo-panel.js";

const PREFLIGHT_KEY = "puzzlecrack.preflight";
const PAYOUT_KEY = "puzzlecrack.payout";
const INSTALL_DISMISSED_KEY = "puzzlecrack.installDismissed";
const TAB_NOTICE_DISMISSED_KEY = "puzzlecrack.tabNoticeDismissed";

// Background gaps shorter than this are ordinary tab switching and not worth a
// word. See docs/tab-visibility-notice.md for the measurement behind all of it:
// a five-minute hidden tab produced zero dispatches, so "paused" is literal.
const TAB_PAUSE_MIN_MS = 30_000;
const PAUSED_TITLE = "Paused - BTC Puzzle Box";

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
    fetch("/__puzzlebox_log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ line: `[PuzzleBox] ${line}` }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
};

// The #gpu-status panel is shown for TWO different failures and its copy is hardcoded for only
// one of them. Reusing it for a capability failure told @Lokuyow "Your browser can't reach
// WebGPU" while the adapter line directly beneath said nvidia / lovelace / chrome, and then
// advised him to use Chrome on a desktop, which is what he was already on. Wrong panel, wrong
// advice, and it made a real bug report harder to act on rather than easier.
//
// So the story is set explicitly on both paths. Never rely on the markup default: a session can
// hit one failure and then the other, and stale copy is how this happened in the first place.
// Null-safe on purpose. These three ids are NEW, so a cached index.html lacking them paired with
// a fresh main.js would throw a TypeError inside the very failure path that exists to explain the
// failure, turning a diagnosable refusal into a blank panel. Degrading to the markup's built-in
// copy is worse than the right copy and far better than that. Fourth time this session that
// reading tolerantly across a cache boundary has been the difference.
const setGpuStatus = ({ title, lede, help }) => {
  const set = (id, text) => {
    const el = $(id);
    if (el && text !== undefined) el.textContent = text;
  };
  set("gpu-status-title", title);
  set("gpu-status-lede", lede);
  set("gpu-status-help", help);
};

// Desktop app only: its own GPU engine (native CUDA) did not start. Not a browser problem, so no browser advice.
const GPU_STATUS_NATIVE_FAILED = {
  title: "The GPU engine didn't start",
  lede: "BTC Puzzle Box searches on an NVIDIA graphics card, and its engine could not start on this computer. " +
        "Nothing can be searched until it does.",
  help: "If this computer has an NVIDIA card, install or update its driver (on Ubuntu: sudo ubuntu-drivers install), " +
        "restart the computer, then press the button below. Without an NVIDIA card this app cannot search.",
};
// Desktop app, running its fallback engine (WebGPU) because the NVIDIA engine failed at start, and that failed too.
const GPU_STATUS_DESKTOP_NO_GPU = {
  title: "No usable graphics card was found",
  lede: "The NVIDIA engine did not start on this computer, and the fallback engine could not use the graphics card either.",
  help: "BTC Puzzle Box needs an NVIDIA graphics card with its driver installed (on Ubuntu: sudo ubuntu-drivers install). " +
        "After installing it, restart the computer and press the button below.",
};

const GPU_STATUS_NO_WEBGPU = {
  title: "Your browser can't reach WebGPU",
  lede: "The search runs on your GPU through WebGPU, and this browser or device can't get to it " +
        "right now. It's not you, and there's often a quick fix.",
  help: "Chrome or Edge on a desktop give the smoothest run. Either way, you can still read how " +
        "BTC Puzzle Box works below.",
};

// An adapter that WAS returned and then refused requestDevice is not "can't reach WebGPU": the
// browser reached it and found the card. An Intel Xe-LP ran the search for 38 minutes, lost its
// D3D12 device, and after a reload was told its browser could not reach WebGPU, with the footer
// about Chrome 113+ and https. Fourth time a distinct failure has worn copy written for a
// different one. Selected by PHASE (isDeviceRefusal reads the tag initWebGPU puts on the error),
// never by matching the driver's text.
//
// The copy is cause-neutral and platform-neutral ON PURPOSE. With no requiredLimits and no
// requiredFeatures the request cannot fail validation, but it can still be refused for a reset
// driver, a crashed browser GPU process, a stale adapter (Safari reclaims idle devices readily),
// out-of-memory or too many live devices. All share one property, found the card and could not
// open it, and one piece of advice, restart the browser. Naming Windows or a driver reset as THE
// cause would be wrong on macOS and Linux and wrong for half that list. "Quit" rather than "close
// every window", because on macOS closing windows does not quit.
const GPU_STATUS_DEVICE_REFUSED = {
  title: "Your GPU was found, but the browser couldn't open it",
  lede:
    "WebGPU is working and your graphics card was detected. When the browser asked for a device " +
    "on it, the request was refused. That happens after the graphics driver has been reset or the " +
    "browser's own GPU process has crashed, and the browser can keep hold of the dead device " +
    "until it is restarted.",
  help:
    "Quit the browser completely and open it again. A reload is often not enough. If it still " +
    "fails after that, check for system and graphics driver updates. Please press Copy full " +
    "report and send me what it copies.",
};

// A driver crash is not a maths failure, and the panel used to claim it was. The banner below
// already says "GPU DRIVER CRASHED", so a title reading "your GPU works, but it failed the maths
// check" directly contradicted it. Different cause, different action, so different copy.
const GPU_STATUS_DEVICE_LOST = {
  title: "Your GPU driver crashed during the check",
  lede:
    "WebGPU started and your card was detected, then the driver stopped responding and the " +
    "device was lost. That points at a driver or system fault rather than anything wrong with " +
    "your hardware.",
  help:
    "Reloading often works. So can updating the graphics driver, or closing other GPU-heavy " +
    "apps and trying again.",
};

// A driver that could not BUILD the shader is not a GPU that computed the wrong answer, and the
// maths copy told the first person it happened to exactly that. The Adreno 740 in the first
// production diagnostics report failed test 1 with `CreateComputePipelines failed with
// VK_ERROR_UNKNOWN`: the pipeline never existed, so nothing ran and nothing was computed. Third
// time a distinct failure has worn copy written for a different one, after the no-WebGPU panel
// being reused for a capability failure and the device-lost case claiming broken maths.
//
// The action differs too, which is the real argument for splitting it. A driver update fixes this
// class and cannot fix wrong arithmetic.
const GPU_STATUS_COMPILE_FAILED = {
  title: "Your GPU driver could not build the search code",
  lede:
    "WebGPU started and your card was detected. Your graphics driver then failed to compile one " +
    "of the programs the check needs, so that program never ran and never produced a wrong " +
    "answer. This is a driver problem rather than a sign that your hardware is broken or too slow.",
  help:
    "This happens on some Android and some Windows graphics drivers. Updating the driver is the " +
    "fix that works most often. If it says a test timed out rather than failed, reload and try " +
    "again a couple of times, because some drivers are slow to compile this the first time and " +
    "then keep the result. Please press Copy full report and send me what it copies.",
};

// A GPU that never answered did not answer wrongly, and the catch-all copy told an RTX 4060 owner
// it had failed a maths check when the truth was that a trivial 256-bit add was sent to the card
// and never came back. Reported by @Lokuyow 2026-08-29, with the diagnostics naming the phase as
// mapAsync, which is what made the distinction visible at all.
//
// The browser suggestion is evidence-backed rather than a shrug: on the RX 7800 XT, Brave passed
// after two reloads while Chrome stayed stuck and Firefox got further before stopping. The engines
// use different graphics backends, so the same card genuinely gets different distances.
const GPU_STATUS_TIMED_OUT = {
  title: "Your GPU stopped responding during the check",
  lede:
    "WebGPU started and your card was detected, then one of the checks was sent to your GPU and " +
    "never came back, so the check gave up waiting. Nothing here gave a wrong answer. The answer " +
    "never arrived at all. The search stays locked because a card that stalls on a check this " +
    "small would stall on the real search too.",
  help:
    "Reload and run it again first, because this does not always happen twice. If it keeps " +
    "happening, try a different browser: Chrome, Firefox, Brave and Edge each talk to your " +
    "graphics card differently, and the same card often gets further on one than on another. " +
    "Your card can also stay busy until the browser is closed completely, so close it fully " +
    "before the next try. If none of that helps, please press Copy full report and send me what " +
    "it copies.",
};

// ?diag=1 renders the report on a device that is working perfectly.
//
// WHY IT EXISTS. The collector only ever ran from a failure path, so it had never executed on
// WebKit or Gecko at all: every real report so far has been Chromium, on Windows or Android.
// Safari has no userAgentData, no getHighEntropyValues and no deviceMemory, and its Cache API
// throws in Private Browsing. Those are exactly the branches written defensively and never met by
// a real browser. The structural problem is that a report only exists when a device FAILS, while
// the devices worth verifying on are the ones that pass.
const GPU_STATUS_DIAGNOSTIC = {
  title: "Diagnostics",
  lede:
    "Nothing is wrong. You asked for this report, so it describes your browser, your machine and " +
    "your graphics card. None of it is sent anywhere. Copy full report puts it on your clipboard " +
    "and nowhere else.",
  help: "Remove ?diag=1 from the address to go back to the search.",
};

// Adreno gets its own copy, because the generic compile story above gives it three pieces of
// advice that are all now known to be false for it. "Updating the driver is the fix that works
// most often" is wrong across three devices on two driver lines; "reload and try again" is wrong
// because the failure is deterministic across four reports and three of our builds; and the
// neighbouring timeout copy's "try a different browser" is wrong because Android is Chromium-only
// in practice. Every flag combination has been tried too (#enable-unsafe-webgpu widened the
// feature set, #enable-vulkan flipped Chrome's Vulkan line) and neither changed a thing.
//
// So the honest thing is to stop these users spending time on fixes that cannot work. It says
// "how the browser builds GPU code" rather than "browser bug" ON PURPOSE: three drivers and two
// GPU generations point at Dawn, but a Qualcomm driver bug that Dawn trips over fits the evidence
// equally well, and we do not know which. Naming where it fails is checkable from the error;
// naming whose fault it is would not be.
const GPU_STATUS_ADRENO = {
  title: "Android phones can't run this yet",
  lede:
    "WebGPU started and your GPU was detected, then the browser could not build the search code " +
    "for it. Nothing was computed, so nothing gave a wrong answer. Every Qualcomm Adreno phone " +
    "reported so far fails at exactly this point, which makes it a known problem rather than " +
    "something particular to your phone.",
  help:
    "It's a known problem in how the browser builds GPU code, and nothing you change on your " +
    "phone will fix it. Driver updates, reloading and browser flags have all been tried on the " +
    "affected phones and none of them helped, so please don't spend time on those. A desktop or " +
    "laptop will work. If you'd like to help me chase it, press Copy full report and send me " +
    "what it copies.",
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
  setGpuStatus(refused ? GPU_STATUS_DEVICE_REFUSED : GPU_STATUS_NO_WEBGPU);
  $("gpu-status").hidden = false;
  setGpuInfo(refused ? `FAILED: ${e.message}` : describeWebGPUFailure(e.message));
};

const GPU_STATUS_CHECK_FAILED = {
  title: "Your GPU works, but it failed the maths check",
  lede:
    "WebGPU started fine and your card was detected, so this is not a browser or hardware " +
    "support problem. One of the correctness checks did not give the answer it should, and the " +
    "search stays locked because a GPU that computes the wrong answer would burn electricity " +
    "forever without ever finding anything.",
  // Reloading is real advice here, not a shrug. Some drivers need longer than our budget to
  // compile this shader the first time, and because a WebGPU compile cannot be cancelled the
  // driver finishes and caches it anyway, so the next attempt gets further. One reporter's card
  // passed on the third try for exactly this reason.
  help:
    "If this says a test timed out, try reloading and running it again, up to a couple of times. " +
    "Some graphics drivers are slow to compile this shader the first time and then keep the " +
    "result, so a second or third attempt often gets through. This is more likely my bug than " +
    "yours, so if it keeps failing, please press Copy full report and send me what it copies.",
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

const setBanner = (text, fail = false) => {
  const el = $("result-banner");
  el.hidden = false;
  el.classList.toggle("fail", fail);
  el.textContent = text;
};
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
let coverageDrawnAt = 0;
let coverageRate = 0;   // keys/s of the running (or last) search, for the per-day / per-year chance
const showCoverage = (force = false) => {
  const t = performance.now();
  if (!force && t - coverageDrawnAt < 1000) return;
  coverageDrawnAt = t;
  const s = coverage.stats(), ch = describeChance(s.fraction);
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  // this puzzle only, since its record began (the "all puzzles" total under the session counter includes other puzzles)
  const since = new Date(s.since).toLocaleDateString(undefined, { day: "numeric", month: "short", year: new Date(s.since).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  set("coverage-puzzle", `Puzzle ${PUZZLE_NUMBER} only, since ${since}, every session on this computer`);
  set("cov-keys", fmtBig(s.keys));
  set("cov-frac", ch.percent);
  set("cov-chance", ch.oneIn);
  // what this computer's real speed buys: the plain answer to "what are my chances?"
  if (coverageRate > 0) {
    const day = describeChance(chanceWithin(coverageRate, DAY_S, s.size)), year = describeChance(chanceWithin(coverageRate, YEAR_S, s.size));
    set("cov-day", day.oneIn); set("cov-year", year.oneIn);
  }
  set("cov-axis-lo", "0x" + RANGE_START.toString(16));
  set("cov-target", TARGET_ADDRESS);
  set("cov-axis-hi", "0x" + RANGE_END.toString(16));
  const cv = document.getElementById("cov-map");
  const g = cv && cv.getContext && cv.getContext("2d");
  if (!g) return;
  // Draw at the screen's real pixel size so each searched slot is a crisp hairline, not a stretched column.
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(1, Math.round((cv.clientWidth || cv.width) * dpr)), H = Math.max(1, Math.round((cv.clientHeight || cv.height) * dpr));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  g.clearRect(0, 0, W, H);
  const max = Math.max(1, ...s.buckets), w = W / COVERAGE_BUCKETS, line = Math.max(1, Math.round(dpr));
  const rgb = (getComputedStyle(cv).getPropertyValue("--map-rgb") || "").trim() || "240, 180, 60";   // theme colour (plum.css)
  s.buckets.forEach((n, i) => {
    if (!n) return;
    const a = 0.35 + 0.65 * Math.log(1 + n) / Math.log(1 + max);   // log scale: one chunk is already visible
    g.fillStyle = `rgba(${rgb}, ${a.toFixed(3)})`;
    g.fillRect(Math.floor(i * w + w / 2), 0, line, H);
  });
};
showCoverage(true);
addEventListener("resize", () => showCoverage(true));   // redraw the map at the new width
// Public-key puzzles run Pollard's kangaroo: its own panel instead of the search record (jumps are not keys checked).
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
// the address too, so the watch is silenced once a claim starts (claimStarted).
let claimStarted = false;
const nextOpenPuzzle = () => {
  const b = picker ? picker.balances() : new Map();
  const open = [...b].filter(([n, sats]) => n !== PUZZLE_NUMBER && typeof sats === "bigint" && sats > 0n).map(([n]) => n).sort((x, y) => x - y);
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
  const solvedWatch = createSolvedWatch({ address: TARGET_ADDRESS, isOurs: () => claimStarted, onEvent: onSolved });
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

// Surface which cached build is live. The service-worker cache name embeds
// sw.js's VERSION (`puzzlecrack-<VERSION>`) and `activate` deletes all others,
// so reading it back tells you at a glance whether a device is on the latest
// deploy — useful when a test device is serving a stale cache.
const showBuildVersion = async () => {
  const el = $("build-version");
  if (!el || !("caches" in window)) return;
  try {
    const keys = await caches.keys();
    const c = keys.find((k) => k.startsWith("puzzlecrack-"));
    if (c) el.textContent = `build ${c.replace("puzzlecrack-", "")}`;
  } catch { /* Cache API unavailable — leave blank */ }
};

// Median time to find the key at the current rate, in human-readable units.
//
// ln(2), NOT one half. Half a full sweep is the median for a search that never revisits a key: a
// shuffle of all N keys scanned once, or a cyclic sweep from a random start. This search is
// neither. Every dispatch picks a fresh CSPRNG start and nothing is remembered between them, so it
// samples WITH REPLACEMENT forever, hits are geometric rather than uniform, and the median is
// N*ln(2). That is 1.386x longer than what this used to display, which made every ETA on the site
// optimistic in the one direction a project selling odds-honesty cannot afford.
//
// The label matters as much as the number. "random search" reads as a shuffle to anyone who knows
// the distinction, and a shuffle is exactly the search for which N/2 would have been right.
// Derivation, Monte Carlo and the objections that were checked: docs/eta-median-correction.md.
const formatEta = (rangeBig, rate) => {
  if (rate <= 0) return "—";
  const fullSec = Number(rangeBig) / rate;
  if (!isFinite(fullSec)) return "—";
  return `${prettyDuration(fullSec * Math.LN2)} (random sampling with replacement)`;
};

// Word-scale names for the enormous year counts this workload produces.
const YEAR_SCALES = [
  [1e24, "septillion"], [1e21, "sextillion"], [1e18, "quintillion"],
  [1e15, "quadrillion"], [1e12, "trillion"], [1e9, "billion"],
  [1e6, "million"], [1e3, "thousand"],
];

const prettyDuration = (sec) => {
  if (sec < 60) return `${sec.toFixed(1)} s`;
  if (sec < 3600) return `${(sec / 60).toFixed(1)} min`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)} h`;
  const days = sec / 86400;
  if (days < 365) return `${days.toFixed(1)} days`;
  const years = days / 365.25;
  if (years < 1000) return `${Math.round(years).toLocaleString()} years`;
  for (const [v, name] of YEAR_SCALES) {
    if (years >= v) {
      const q = years / v;
      return `${q < 10 ? q.toFixed(1) : Math.round(q).toLocaleString()} ${name} years`;
    }
  }
  return `${Math.round(years).toLocaleString()} years`;
};

// Ladder-short ETA for the odds race ("~360K yrs", "~4 months", "~3 days"),
// distinct from formatEta above, which returns the long telemetry string.
const formatEtaLadder = (rangeBig, rate) => {
  if (!rate || rate <= 0) return "—";
  const medianSec = (Number(rangeBig) / rate) * Math.LN2;
  if (!isFinite(medianSec) || medianSec <= 0) return "—";
  const days = medianSec / 86400;
  if (days < 1)   return `~${Math.max(1, Math.round(medianSec / 3600))} h`;
  if (days < 60)  return `~${Math.round(days)} days`;
  const months = days / 30.44;
  if (months < 22) return `~${Math.round(months)} months`;
  const years = days / 365.25;
  if (years < 1000) return `~${Math.round(years)} yrs`;
  for (const [v, u] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (years >= v) { const q = years / v; return `~${q < 10 ? q.toFixed(1) : Math.round(q)}${u} yrs`; }
  }
  return `~${Math.round(years)} yrs`;
};

// The live "This device" rung in the odds ladder (design handoff
// design_handoff_odds_ladder_live_rung). Created on the first search start,
// updated each dispatch, frozen grey on stop, re-keyed and re-sorted among the
// static rungs by ETA. It is display only; nothing here touches the search.
const liveRung = (() => {
  const raceEl = () => document.querySelector("#odds .race");
  // The static widths are ~log scale: about 10.2% of track per tenfold in years.
  const widthPct = (years) => 22 + (Math.log10(years) + 2.086) * 10.2;
  const compact = (r) =>
    r >= 1e9 ? (r / 1e9).toFixed(1) + "B" :
    r >= 1e6 ? (r / 1e6).toFixed(1) + "M" :
    r >= 1e3 ? (r / 1e3).toFixed(1) + "K" : String(Math.round(r));

  const ensure = () => {
    let row = $("race-live");
    if (!row) {
      const race = raceEl();
      if (!race) return null;
      row = document.createElement("div");
      row.className = "race-row race-live";
      row.id = "race-live";
      row.innerHTML =
        '<span class="race-label"><span class="race-live-name">This device</span>' +
        '<span class="race-live-sub" id="race-live-sub">—</span></span>' +
        '<div class="race-track"><div class="race-fill race-fill-live" id="race-live-fill"></div></div>' +
        '<span class="race-val" id="race-live-val">—</span>';
      race.appendChild(row);
      // One-shot: let race-in play once, then drop the class so a later re-sort
      // (which moves the node) cannot restart the entrance animation.
      row.classList.add("race-live-enter");
      setTimeout(() => row.classList.remove("race-live-enter"), 450);
    }
    return row;
  };

  // Recompute every rung's width from its data-years, normalised so the longest
  // of {live, 3070} is 100%, then place the live row by ETA (longest at the top).
  const rescale = (liveYears) => {
    const race = raceEl();
    if (!race) return;
    const fills = [...race.querySelectorAll(".race-fill")];
    const ws = fills.map((f) => {
      const y = parseFloat(f.dataset.years);
      return isFinite(y) && y > 0 ? widthPct(y) : 0;
    });
    const maxW = Math.max(0, ...ws);
    fills.forEach((f, i) => { f.style.width = (maxW > 0 ? ws[i] / maxW * 100 : 100).toFixed(1) + "%"; });
    const live = $("race-live");
    // Target slot, with a 3% deadband: a device whose ETA is within 3% of a rung
    // (notably a ~3070 sitting on the reference row's own boundary) counts as tied
    // and keeps its current side, so 5-second rate wobble can't flip the order 4x/s.
    let before = null;
    for (const r of race.querySelectorAll(".race-row")) {
      if (r === live) continue;
      const y = parseFloat(r.querySelector(".race-fill")?.dataset.years);
      if (!isFinite(y)) continue;
      if (liveYears > y * 1.03) { before = r; break; }        // clearly slower → above r
      if (liveYears >= y * 0.97) {                             // tie → hold current side
        const liveAbove = (live.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        if (liveAbove) { before = r; break; }
      }                                                        // clearly faster → below r
    }
    // Move only when the slot truly changes: rescale() runs ~4x/s, and an
    // unconditional insert re-adds the node every frame.
    if (live.nextElementSibling !== before) {
      if (before) race.insertBefore(live, before); else race.appendChild(live);
    }
  };

  const update = ({ rate, rangeBig }) => {
    // Wait for a real rate before the row exists: creating it on the first (rate
    // null) dispatch would show a full-width unsorted bar for one frame.
    if (rate == null) return;
    const row = ensure();
    if (!row) return;
    row.classList.remove("is-paused");
    row.querySelector(".race-live-name").textContent = "This device";
    const gpuBrowser = $("m-gpu")?.textContent || "unknown";
    $("race-live-sub").textContent = `${gpuBrowser} · ${compact(rate)} keys/s`;
    $("race-live-val").textContent = formatEtaLadder(rangeBig, rate);
    const years = (Number(rangeBig) / rate * Math.LN2) / (86400 * 365.25);
    $("race-live-fill").dataset.years = String(years);
    rescale(years);
  };

  const resume = () => {
    const row = $("race-live");
    if (!row) return;
    row.classList.remove("is-paused");
    row.querySelector(".race-live-name").textContent = "This device";
    // Clear the paused sub/val so the dark animated bar isn't contradicted by
    // "… checked" text until the first dispatch of the resumed run lands.
    const gpuBrowser = $("m-gpu")?.textContent || "unknown";
    $("race-live-sub").textContent = `${gpuBrowser} · resuming…`;
    $("race-live-val").textContent = "—";
  };

  const pause = () => {
    const row = $("race-live");
    if (!row) return;
    row.classList.add("is-paused");
    row.querySelector(".race-live-name").textContent = "This device · paused";
    // Identity only: the running keys/s would read as still-live, and the checked
    // total is a long comma number that overflows the label column.
    $("race-live-sub").textContent = $("m-gpu")?.textContent || "unknown";
  };

  return { update, resume, pause };
})();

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
const GATE_VERSION = 3;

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
if (NATIVE_ENGINE) initGpuPanel().catch((e) => console.warn("GPU panel:", e));
let claimSetup = null;   // this install's claim key: the backup copy's recipient, and the reminder to copy the key
initClaimSetup().then((c) => { claimSetup = c; }).catch((e) => console.warn("claim key setup:", e));
// Claim drill: the real claim code run offline in the main process (electron/claim-drill.js), result shown here.
if (NATIVE_ENGINE && typeof window.puzzleboxNative.claimDrill === "function") {
  const box = document.getElementById("drill"), btn = document.getElementById("drill-run"), res = document.getElementById("drill-result"), rep = document.getElementById("drill-report");
  if (box) box.hidden = false;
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
    } catch (e) { res.className = "drill-result bad"; res.textContent = `The drill could not run: ${e.message}`; }
    finally { btn.disabled = false; }
  });
  rep?.addEventListener("click", () => { if (report) window.puzzleboxNative.openDrillReport(report).catch(() => {}); });
}
let coordinator = null;

// Install-to-home-screen: we suppress the browser's own (aggressive) default
// prompt and stash the event, then surface our own in-app CTA only after the
// user has actually used the app (valid payout + search started). `null` until
// the browser fires beforeinstallprompt; nulled again once used or installed.
let deferredInstallPrompt = null;

// The install CTA is deliberately delayed past the FIRST search start — showing
// it the instant cracking begins is too abrupt. The first successful start
// (valid payout) only "arms" it; it then surfaces on the next natural beat:
// either when the user navigates back to the tab, or on a second successful
// start. `true` once armed.
let installCtaArmed = false;

// Reveal the in-app install CTA — but only if the browser has offered a prompt,
// the user hasn't already dismissed it, and the app isn't already installed
// (running standalone). Called after a real search start, never on page load.
const maybeShowInstallCTA = () => {
  const cta = $("install-cta");
  if (!cta || !deferredInstallPrompt) return;
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  if (standalone) return;
  try { if (localStorage.getItem(INSTALL_DISMISSED_KEY)) return; } catch { /* storage off — show it */ }
  cta.hidden = false;
};

// Once the CTA is armed on the first start, reveal it the next time the user
// returns to the tab. Self-removing: it only needs to fire once.
const onVisibleShowInstallCTA = () => {
  if (document.visibilityState !== "visible") return;
  document.removeEventListener("visibilitychange", onVisibleShowInstallCTA);
  maybeShowInstallCTA();
};

// Wire the beforeinstallprompt capture + the CTA's own buttons. Registered once
// at startup; the CTA itself stays hidden until maybeShowInstallCTA() reveals it.
const wireInstallPrompt = () => {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();            // suppress the browser's default install banner
    deferredInstallPrompt = e;     // stash it for our own CTA button
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    const cta = $("install-cta");
    if (cta) cta.hidden = true;
  });

  const cta = $("install-cta");
  const installBtn = $("install-app");
  const dismissBtn = $("install-dismiss");
  if (!cta || !installBtn || !dismissBtn) return;

  installBtn.addEventListener("click", async () => {
    if (!deferredInstallPrompt) { cta.hidden = true; return; }
    const prompt = deferredInstallPrompt;
    deferredInstallPrompt = null;  // a prompt event can only be used once
    cta.hidden = true;
    try { await prompt.prompt(); } catch { /* user dismissed the native prompt */ }
  });

  dismissBtn.addEventListener("click", () => {
    cta.hidden = true;
    try { localStorage.setItem(INSTALL_DISMISSED_KEY, "1"); } catch { /* storage off — dismissal just isn't remembered */ }
  });
};

// On a verified hit: build the tx variants and submit PRIVATELY (three tiers),
// never to the public mempool (that exposes the pubkey and gets it front-run).
// Always surface the privkey + signed hex first so the finder can recover by
// hand. Orchestration lives in claim-orchestrator.js; see docs/claim-privacy.md.
// ---- claim status panel and the read-only claim watch ----------------------------------------------------------------
// Separate from #result-banner (reserved for found keys and hard errors). Everything shown here is public information:
// txids, block heights, confirmation counts, prize outpoints. It never shows the private key or a signed transaction.
const CLAIM_LEVEL_CLASS = { success: "success", warn: "warn", critical: "critical", info: "" };
const setClaimStatus = (text, level = "info") => {
  const el = $("claim-status");
  el.hidden = false;
  el.className = CLAIM_LEVEL_CLASS[level] ?? "";
  $("claim-status-text").textContent = text;
};
let claimWatch = null;
// One handler for live and resumed watches. A critical event is never overwritten by a later informational one.
const onClaimEvent = (e) => {
  if (claimStatusLevelRank(e.level) >= claimStatusLevelRank(lastClaimLevel) || e.kind === "started") {
    lastClaimLevel = e.level || "info";
    setClaimStatus(e.message, e.level || "info");
  }
  // Machine-readable for the tray app, which turns warn/critical/success into desktop notifications (the window is
  // usually hidden): CLAIM <level> <kind> <message>. Public information only (txids, heights, outpoints).
  terminalLog(`CLAIM ${e.level || "info"} ${e.kind} ${e.message}`);
};
const startClaimWatch = (info) => {
  try { claimWatch?.stop(); } catch { /* ignore */ }
  claimWatch = createClaimWatch({ storage: window.localStorage, onEvent: onClaimEvent });
  claimWatch.start(info);
};
let lastClaimLevel = "info";
const claimStatusLevelRank = (l) => ({ info: 0, success: 1, warn: 2, critical: 3 })[l ?? "info"] ?? 0;

// The payout address problem, said right under the field (not in the banner further down the page); null clears it.
const PAYOUT_HELP = "Where the prize lands if you win. No wallet? Any wallet app gives you one free.";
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
  claimStarted = true;   // our own claim spends the prize: the solved watch must not report it
  // FIRST, before anything that can fail: log and persist the key. Every path
  // below (missing snapshot, build error, offline, submit failure) can lose the
  // tx and still be recovered from the key alone, so the key must outlive them.
  console.log("private key (hex): 0x" + hex);
  const keySaved = saveRecoveredKey({ privHex: hex, address: addr });
  const keyNote = keySaved
    ? `The key is saved in this browser (localStorage "puzzlecrack.recoveredKeys") — copy it somewhere safe now.`
    : `WARNING: could not save the key to this browser. COPY IT NOW, it exists nowhere else.`;

  // Shared by the TWO paths that hand the finder a key and no transaction: a missing
  // UTXO snapshot, and a claim build that failed. That is the most dangerous state this
  // app can produce, because the obvious way to spend a recovered puzzle key is the way
  // that loses it. A puzzle key sits in a narrow range, so any public broadcast reveals
  // a pubkey that falls to Pollard's kangaroo in minutes; that is how 66 and 69 were
  // taken. Defined once so the two banners cannot drift apart.
  const manualClaimWarning =
    `You have to build and sign the spend yourself. Never share this private key with ` +
    `anyone and never paste it into a website. Once you have a signed transaction, submit ` +
    `THAT privately via slipstream.mara.com. Do NOT send it to a public explorer, a public ` +
    `node, or any online service that broadcasts, or it will be front-run and stolen ` +
    `before it confirms.`;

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
    setBanner(
      `KEY FOUND: priv=0x${hex} for ${addr}, but no UTXO snapshot was captured for this ` +
      `address. ${manualClaimWarning} ${keyNote}`, true);
    return;
  }

  // The whole prize (one output, minus the fee) goes to the payout address the search was started with. There is no
  // built-in fallback address: Start refuses to run without a valid one, so this cannot fail; if it ever did, the key is
  // already saved and shown, and nothing is built rather than paying anyone else.
  if (!isLikelyBitcoinAddress(userPayoutAddress)) {
    setBanner(`KEY FOUND: priv=0x${hex}. ${keyNote}\n\nNo valid payout address: no claim was built.`, true);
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
    // submitted, no banner, and a finder staring at an idle page. With it, the
    // failure becomes the manual-claim banner below, which carries the key and the
    // do-not-broadcast warning. Generous, because this is the prize path.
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
    result = await orchestrateClaim({
      priv, privHex: hex, addr, destination, fellBackToDev, utxos: claimUtxos,
      feeRateSatPerVb: feeDecision.rate, puzzle: record ? record.puzzle : PUZZLE_NUMBER,
      backup: !!claimRecipient(),   // an encrypted backup copy to this install's own claim key, unless there is none or it is off
      online: navigator.onLine,
    }, report ? { onBuilt: (std) => report.signed(std, claimUtxos) } : {});
  } catch (e) {
    if (report) await report.failed(`claim pipeline: ${e.message}`, !navigator.onLine);
    // This catch had no anti-front-running warning, which made it the most dangerous
    // banner in the app: it hands over a key with no transaction and no guidance.
    //
    // It is also the likeliest shape of a hit years from now. prize-claim.js pulls
    // @scure/btc-signer from esm.sh and is only imported on a hit, so if that CDN is
    // gone the tx cannot be built at all and none of the three tiers can run. The key
    // still survives, because it is saved above before anything here can fail.
    //
    // Deliberately says "did not produce a usable signed transaction" rather than "no
    // transaction was built". This catch is broader than the failed-import case: it also
    // covers a throw from orchestrateClaim, which can happen after the standard variant
    // has been built (buildClaimPayload is not inside its own try). Claiming nothing was
    // built could talk a finder out of a signed tx that does exist, so the wording
    // states only what is certain, that nothing usable reached this banner.
    setBanner(
      `KEY FOUND: priv=0x${hex} for ${addr}, but the automatic claim pipeline failed: ` +
      `${e.message}. It did not produce a usable signed transaction, so the prize is ` +
      `claimable from this key alone. ${manualClaimWarning} ${keyNote}`, true);
    console.error("claim build failed:", e);
    return;
  }

  const { variants, tier1, relay, queued, queueEntry, destination } = result;

  // Follow the claim on public explorers (read-only). Started only for a claim that was actually submitted; a queued
  // (offline) claim is watched once it is relayed. The watch never signs, submits or holds the key.
  if (!queued && variants && variants.standard) {
    startClaimWatch({
      txids: { standard: variants.standard.txid, shield: variants.shield ? variants.shield.txid : null },
      // the inputs the claim actually spent (after any live refresh), not the original snapshot
      outpoints: claimUtxos.map((u) => ({ txid: u.txid, vout: u.vout })),
    });
  }

  // Surface the signed hexes too (the key was logged + persisted on entry).
  console.log("standard tx:", variants.standard.txid, variants.standard.hex);
  if (variants.shield) console.log("shield tx:", variants.shield.txid, variants.shield.hex);

  const payoutLine = `${variants.standard.userAmount.toLocaleString()} sats → ${destination}.`;

  // a claim in progress: the main process retries it until a pool accepts (the queue below only carries the backup copy)
  if (report) {
    if (tier1.ok) await report.accepted(tier1);
    else await report.failed(tier1.error || tier1.reason || "no private pool accepted the claim", !navigator.onLine || tier1.reason === "offline");
  }

  // Offline: persist the queue entry; the auto-drain relays it on reconnect.
  if (queued && queueEntry) {
    enqueueClaim(report ? { ...queueEntry, shieldSubmitted: true } : queueEntry);   // with a record, the pools are retried by the main process
    setBanner(
      `KEY FOUND: priv=0x${hex}. TX built and signed but you're OFFLINE — the backup copy is queued for ` +
      `your claim key and goes out when connectivity returns. Once you are back online you can also submit it ` +
      `yourself PRIVATELY via slipstream.mara.com. Do NOT paste this into a public explorer ` +
      `or node. ${keyNote}\n\nStandard tx hex (also saved in this browser):\n\n${variants.standard.hex}`, true);
    return;
  }

  // Three outcomes, not two. relay.attempted is false only when the gift-wrap itself
  // could not be built (nostr-tools is fetched on demand and the fetch can fail), and
  // that must not read as a failed claim: it is the developer's backup copy, and
  // whether a pool accepted the tx is reported separately below.
  const relayNote = relay.off
    ? "the backup copy is switched off"
    : relay.anyAccepted
      ? "backup copy sent, encrypted to your claim key"
      : relay.attempted
        ? "the backup copy's relays did not confirm"
        : "the backup copy could not be built, which does not affect this claim";

  // Which private pools took it. tier1.ok is "at least one", so name them.
  const pools = tier1.attempted
    ? [tier1.shield?.ok ? `Rebar Shield (${tier1.shield.txid})` : null,
       tier1.slipstream?.ok ? `MARA Slipstream (${tier1.slipstream.txid})` : null].filter(Boolean)
    : [];

  if (tier1.ok) {
    // Tier 1 succeeded: submitted privately via Rebar Shield. Still surface the
    // Slipstream-ready standard hex — Shield accepting a tx does not mean a pool
    // ever mines it (a dry run sat unconfirmed for 64 blocks after an accepted
    // submission, docs/claim-testing.md), and without the hex on screen the user
    // has no way to act on that.
    setBanner(
      `🎉 KEY FOUND! Submitted privately to ${pools.join(" and ")}; ${relayNote}. ${payoutLine}\n\n` +
      `priv=0x${hex}\n${keyNote}\n\n` +
      `If it has not confirmed within a few hours, submit it yourself PRIVATELY via ` +
      `slipstream.mara.com — do NOT paste it into a public explorer or node, or it will be ` +
      `front-run and stolen. Standard tx hex:\n\n${variants.standard.hex}`);
  } else {
    // Tier 3: automatic path did not confirm — instruct manual private submission.
    setBanner(
      `KEY FOUND: priv=0x${hex}. Automatic private submission did not confirm ` +
      `(${tier1.error || tier1.reason || "unknown"}); ${relayNote}. SUBMIT IT YOURSELF ` +
      `PRIVATELY via slipstream.mara.com — do NOT paste it into a public explorer or node, ` +
      `or it will be front-run and stolen. ${keyNote}\n\n` +
      `Standard tx hex:\n\n${variants.standard.hex}`, true);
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
const claimReporter = (record) => {
  const safe = (p) => p.catch((e) => console.warn("claim report failed:", e));
  return {
    // not "safe": if the signed transaction cannot be stored, nothing is submitted (the attempt fails and is retried)
    signed: (std, utxos) => (claimApi.claimUpdate(record.id, {
      utxos: utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: Number(u.value), ...(u.prevTxHex ? { prevTxHex: u.prevTxHex } : {}) })),
      signed: { standardHex: std.hex, txid: std.txid, userAmount: Number(std.userAmount) },
    })),
    accepted: (t) => safe(claimApi.claimAccepted(record.id, {
      ...(t.shield && t.shield.ok && t.shield.txid ? { shield: { txid: t.shield.txid } } : {}),
      ...(t.slipstream && t.slipstream.ok && t.slipstream.txid ? { slipstream: { txid: t.slipstream.txid } } : {}),
    })),
    failed: (error, offline) => safe(claimApi.claimFailed(record.id, { error: String(error), offline: !!offline })),
  };
};
// A claim whose transaction is already signed: send exactly it again to both pools (no key needed, no rebuild).
const resubmitSigned = async (record) => {
  const report = claimReporter(record);
  const { shield, slipstream } = await submitHexToPools(record.signed.standardHex, { txid: record.signed.txid });
  terminalLog(`claim ${record.id}: resent ${record.signed.txid}: shield ${shield.ok ? "ok" : shield.error}; slipstream ${slipstream.ok ? "ok" : slipstream.error}`);
  if (shield.ok || slipstream.ok) {
    await report.accepted({ shield, slipstream });
    setBanner(`Claim for puzzle #${record.puzzle} accepted by a private pool (txid ${record.signed.txid}); it pays ${record.payout}.`);
  } else {
    await report.failed(`shield: ${shield.error}; slipstream: ${slipstream.error}`, !navigator.onLine);
    if (record.attempts === 0) setBanner(`KEY FOUND for puzzle #${record.puzzle}: the claim was not accepted yet (${shield.error}); the app keeps trying. ` +
      `Standard tx hex, for a private submission at slipstream.mara.com only:\n\n${record.signed.standardHex}`, true);
  }
};
const runRecordClaim = (record) => {
  if (!claimApi || !record || !record.id) return null;
  if (claimRuns.has(record.id)) return claimRuns.get(record.id);
  const run = (async () => {
    const priv = BigInt("0x" + record.priv);
    const hex = priv.toString(16).padStart(64, "0");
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
    // a stored transaction is resent as it is; refused three times, it is built again (fresh fee and inputs)
    if (record.state === "signed" && record.signed && record.attempts < 3) return resubmitSigned(record);
    if (record.state === "signed") record = await claimApi.claimUpdate(record.id, { rebuild: true });
    return runClaim({ priv, hex, addr: record.address, userPayoutAddress: record.payout, record });
  })().catch(async (e) => {
    console.error("claim run failed:", e);
    await claimApi.claimFailed(record.id, { error: `page: ${e.message}`, offline: !navigator.onLine }).catch(() => {});
  }).finally(() => claimRuns.delete(record.id));
  claimRuns.set(record.id, run);
  return run;
};
if (claimApi) claimApi.onClaimRun((r) => { runRecordClaim(r); });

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
    {
      const pay = $("user-payout-address").value.trim();
      // checksum included: a typo is caught now, not when a key is found and the claim cannot be built to it
      if (!(await isValidBitcoinAddress(pay))) {
        payoutProblem(pay ? "This is not a valid Bitcoin address (a character is probably mistyped). Check it: the prize is paid to it and to nothing else."
                          : "Enter your payout address first: a found prize is paid to it, and to nothing else.");
        startBtn.disabled = false;
        return;
      }
      searchPayout = pay;
    }
    claimSetup?.remind();   // no copy of the claim key saved yet: show the note again (the search still starts)
    if (KANGAROO && !NATIVE_ENGINE) {
      setBanner(`Puzzle #${PUZZLE_NUMBER} is searched with the kangaroo method, which needs the desktop app's native CUDA engine. Pick a puzzle up to #120 to search in the browser.`, true);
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
    const idleLabel = startBtn.textContent;
    startBtn.textContent = "Searching…";
    startBtn.classList.add("searching");

    // Successful use: search is running and the user provided a valid payout
    // address. Don't surface the install CTA the instant cracking starts — it
    // reads as too sudden. The first such start arms it (revealed when the user
    // next returns to the tab); a second start reveals it right away.
    if (isLikelyBitcoinAddress($("user-payout-address").value.trim())) {
      if (installCtaArmed) {
        maybeShowInstallCTA();
      } else {
        installCtaArmed = true;
        document.addEventListener("visibilitychange", onVisibleShowInstallCTA);
      }
    }

    coordinator.throttlePct = THROTTLE_PCT;
    if (THROTTLE_PCT < 100) terminalLog(`Throttle: GPU duty cycle ${THROTTLE_PCT}%`);
    const startTs = performance.now();
    terminalLog(`SEARCH START range=0x${rangeStart.toString(16)}..0x${rangeEnd.toString(16)} target=${targetAddress}`);
    liveRung.resume();
    lifetime.startSession();
    coverage.startSession();
    feeTracker.start();
    try {
      await coordinator.start({
        rangeStart, rangeEnd, targetAddress, puzzle: PUZZLE_NUMBER, payout: searchPayout,
        ...(KANGAROO ? { kangarooPuzzle: PUZZLE_NUMBER, onKangaroo: (st) => { kangarooPanel?.update(st); if (st.rate > 0) $("m-eta").textContent = document.getElementById("kg-eta")?.textContent || "—"; } } : {}),
        onProgress: ({ totalChecked, rate, dispatchKeys, chunkPriv, chunkSpan }) => {
          // rate is null until the first dispatch lands in the rolling window.
          $("m-rate").textContent = rate === null ? "—" : fmtBig(Math.floor(rate));
          $("m-total").textContent = fmtBig(totalChecked);
          if (!KANGAROO) {
            lifetime.observe(totalChecked); showLifetime();
            if (rate > 0) coverageRate = rate;
            coverage.observe({ sessionTotal: totalChecked, chunkStart: chunkPriv }); showCoverage();
          }
          $("m-range").textContent = "0x" + chunkPriv.toString(16) + "  +" + chunkSpan;
          if (!KANGAROO) $("m-eta").textContent = formatEta(rangeEnd - rangeStart, rate);
          liveRung.update({ rate, rangeBig: rangeEnd - rangeStart });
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
              try { const want = priv.toString(16); for (const r of await claimApi.claimList()) if (r.state === "unverified" && r.priv.replace(/^0+/, "") === want) await claimApi.claimDismiss(r.id, "failed the independent check"); }
              catch (e) { console.warn("could not dismiss the claim record:", e); }
            }
            return;
          }
          const hex = priv.toString(16).padStart(64, "0");
          terminalLog(`HIT verified priv=0x${hex} address=${addr}`);
          // Always log the privkey first, before anything else can fail.
          console.log("=== PRIZE PRIVATE KEY (save this immediately) ===");
          console.log("priv hex:", hex);
          console.log("address:", addr);

          if (claimApi) {
            // the main process already holds the record (with the payout address of this search); take it and run it
            try {
              const record = await claimApi.claimBegin({ priv: hex, puzzle: PUZZLE_NUMBER, payout: searchPayout, verified: true });
              if (record.state === "accepted") { setBanner(`This key's claim was already accepted by a private pool.`); return; }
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
      lifetime.flush();
      coverage.flush(); showCoverage(true);
      liveRung.pause();
      startBtn.disabled = false;
      stopBtn.disabled  = true;
      startBtn.textContent = idleLabel;
      startBtn.classList.remove("searching");
      const elapsed = ((performance.now() - startTs) / 1000).toFixed(1);
      console.log(`search loop ended after ${elapsed}s`);
      terminalLog(`search loop ended after ${elapsed}s`);
    }
  };

  startBtn.addEventListener("click", start);
  stopBtn.addEventListener("click", () => coordinator?.stop());

  $("user-payout-address").addEventListener("input", () => {
    // Clear a stale invalid flag as soon as the user edits, so the red
    // border/text doesn't stick after they start fixing the address.
    $("user-payout-address").removeAttribute("aria-invalid");
    payoutProblem(null);
    // Persist what the user types (link-param prefills assign .value and so
    // never fire this — only the device owner's own typing updates storage).
    const typed = $("user-payout-address").value.trim();
    try {
      if (typed) localStorage.setItem(PAYOUT_KEY, typed);
      else localStorage.removeItem(PAYOUT_KEY);
    } catch { /* storage unavailable (private mode) — field still works */ }
  });
  // Returns the start handler so the autostart path can fire it.
  return start;
};

// ---------------------------------------------------------------------------
// Tab-visibility notice
//
// Two signals with different jobs, per docs/tab-visibility-notice.md:
//   visibility  triggers the tab-strip change (title + favicon), immediately.
//   dispatch gap measures what the pause actually cost, on return.
//
// The gap is the gate for the in-page line rather than visibilitychange alone,
// because a screen lock or an occluded window may never report as hidden but
// still stalls dispatches. Requiring BOTH a hidden period and a long gap keeps
// a device-loss recovery pause (also a long gap) from triggering it.
// ---------------------------------------------------------------------------

// The live icon at reduced opacity. Geometry and colours are byte-identical to
// the <link rel="icon"> in index.html: in a crowded tab strip the favicon is
// how someone finds this tab again, and they scan for the saffron before the shape,
// so fading it reads as inactive without removing the thing being scanned for.
const PAUSED_ICON = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><g opacity="0.45"><defs><radialGradient id="glow1" cx="0.2" cy="0" r="0.9"><stop offset="0" stop-color="#4a2c52"/><stop offset="1" stop-color="#4a2c52" stop-opacity="0"/></radialGradient><radialGradient id="glow2" cx="1" cy="0.85" r="0.8"><stop offset="0" stop-color="#5a2a46"/><stop offset="1" stop-color="#5a2a46" stop-opacity="0"/></radialGradient><radialGradient id="core" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#f0b43c" stop-opacity="0.55"/><stop offset="1" stop-color="#f0b43c" stop-opacity="0"/></radialGradient><linearGradient id="hero" gradientUnits="userSpaceOnUse" x1="200" y1="190" x2="312" y2="372"><stop offset="0" stop-color="#fbe3a6"/><stop offset="0.55" stop-color="#f7cf74"/><stop offset="1" stop-color="#f0b43c"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="#2a1b2e"/><rect width="512" height="512" rx="112" fill="url(#glow1)"/><rect width="512" height="512" rx="112" fill="url(#glow2)"/><rect x="1.5" y="1.5" width="509" height="509" rx="110.5" fill="none" stroke="#fff" stroke-opacity="0.08" stroke-width="3"/><g transform="translate(256 262) scale(1.25) translate(-256 -262)"><ellipse cx="256" cy="428" rx="128" ry="12" fill="#000" opacity="0.4"/><g fill="none" stroke="#e2c8dc" stroke-opacity="0.3" stroke-width="4"><polyline points="126,345 256,270 386,345"/><line x1="256" y1="120" x2="256" y2="270"/></g><circle cx="256" cy="282" r="112" fill="url(#core)"/><g fill="url(#hero)" transform="translate(256 282) scale(0.7) translate(-266 -276)"><path fill-rule="evenodd" d="M196 196H284A37 37 0 0 1 284 270H196ZM236 220H280A16 16 0 0 1 280 252H236Z M196 270H292A43 43 0 0 1 292 356H196ZM236 290H292A21 21 0 0 1 292 332H236Z"/><rect x="212" y="170" width="16" height="30"/><rect x="250" y="170" width="16" height="30"/><rect x="212" y="352" width="16" height="30"/><rect x="250" y="352" width="16" height="30"/></g><polygon points="126,195 256,270 256,420 126,345" fill="#b98ab3" fill-opacity="0.16"/><polygon points="256,270 386,195 386,345 256,420" fill="#8a5f86" fill-opacity="0.12"/><polygon points="256,120 386,195 256,270 126,195" fill="#f3e9f0" fill-opacity="0.22"/><g fill="none" stroke="#f3e9f0" stroke-width="7" stroke-linejoin="round"><polygon points="256,120 386,195 386,345 256,420 126,345 126,195"/><polyline points="126,195 256,270 386,195"/><line x1="256" y1="270" x2="256" y2="420"/></g></g></g></svg>'
);

let tabNoticeShown = false;   // once per session
let sawHidden = false;        // tab went hidden since the last dispatch
let lastDispatchAt = 0;       // performance.now() of the last progress report
let stashedTitle = "";
let stashedIcons = [];
let pausedIconLink = null;

// A search is running exactly when Stop is available. Read from the DOM rather
// than tracked separately so this cannot drift out of sync with the real state.
const isSearching = () => {
  const btn = $("stop-search");
  return !!btn && !btn.disabled;
};

// Swap every icon link, not just one: index.html ships an SVG, an .ico and a
// PNG, and the browser picks. Detaching them all and appending a single paused
// link is the only way to be sure the tab strip shows the paused mark.
const setPausedIcon = (on) => {
  if (on) {
    if (pausedIconLink) return;
    stashedIcons = Array.from(document.head.querySelectorAll('link[rel~="icon"]'));
    stashedIcons.forEach((link) => link.remove());
    pausedIconLink = document.createElement("link");
    pausedIconLink.rel = "icon";
    pausedIconLink.type = "image/svg+xml";
    pausedIconLink.href = PAUSED_ICON;
    document.head.appendChild(pausedIconLink);
  } else {
    if (pausedIconLink) { pausedIconLink.remove(); pausedIconLink = null; }
    stashedIcons.forEach((link) => document.head.appendChild(link));
    stashedIcons = [];
  }
};

// Rounded on purpose. The user wants to know why their total did not move, not
// the pause to the second, and precision here reads as surveillance.
const formatPause = (ms) => {
  const mins = Math.round(ms / 60_000);
  if (mins >= 120) return `about ${Math.round(mins / 60)} hours`;
  if (mins >= 60) return "about an hour";
  if (mins >= 2) return `about ${mins} minutes`;
  return "about a minute";
};

const showTabPauseNotice = (ms) => {
  if (tabNoticeShown) return;
  const el = $("tab-pause-notice");
  if (!el) return;
  try { if (localStorage.getItem(TAB_NOTICE_DISMISSED_KEY)) return; }
  catch { /* storage off — show it */ }

  const text = $("tab-pause-text");
  if (text) {
    text.textContent = Number.isFinite(ms)
      ? `Running again. The search paused for ${formatPause(ms)} while this tab ` +
        `was in the background. Nothing was lost.`
      : `Running again. The search paused while this tab was in the background. ` +
        `Nothing was lost.`;
  }
  el.hidden = false;
  tabNoticeShown = true;
};

// Called from onProgress. Every completed dispatch reports the wall-clock gap
// since the previous one; a long gap that coincides with a hidden period is a
// background pause.
const noteDispatch = () => {
  // Guarded because this runs inside onProgress, which the dispatch loop calls
  // on every progress report. An exception here would propagate into that loop
  // and could stop a running search. The search is the one thing on this page
  // that must not break, and nothing in a cosmetic notice is worth that risk.
  try {
    const now = performance.now();
    const gap = lastDispatchAt ? now - lastDispatchAt : 0;
    lastDispatchAt = now;
    if (sawHidden && gap >= TAB_PAUSE_MIN_MS) showTabPauseNotice(gap);
    if (document.visibilityState === "visible") sawHidden = false;
  } catch (e) {
    console.warn("tab-pause notice failed, search unaffected:", e);
  }
};

const wireTabVisibilityNotice = () => {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      // Only claim "Paused" when something was actually running.
      if (!isSearching()) return;
      sawHidden = true;
      if (!stashedTitle) stashedTitle = document.title;
      document.title = PAUSED_TITLE;
      setPausedIcon(true);
    } else {
      if (stashedTitle) { document.title = stashedTitle; stashedTitle = ""; }
      setPausedIcon(false);
    }
  });

  const dismiss = $("tab-pause-dismiss");
  if (dismiss) {
    dismiss.addEventListener("click", () => {
      const el = $("tab-pause-notice");
      if (el) el.hidden = true;
      try { localStorage.setItem(TAB_NOTICE_DISMISSED_KEY, "1"); }
      catch { /* storage off — dismissal just isn't remembered */ }
    });
  }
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
  // The claim's third-party libraries: check them now (locally, no network, when vendored), not on the day a key is found.
  // A claim watch in progress when the app last closed continues here (read-only; nothing is re-submitted).
  try {
    const w = createClaimWatch({ storage: window.localStorage, onEvent: onClaimEvent });
    if (w.resume()) claimWatch = w;
  } catch (e) { terminalLog(`claim watch could not resume: ${e.message}`); }

  claimLibsPreflight().then((r) => {
    if (r.mode === "vendored") {
      terminalLog(`Claim libraries: vendored and verified (${Object.entries(r.versions || {}).map(([k, v]) => `${k} ${v}`).join(", ")})`);
    } else if (r.mode === "cdn") {
      terminalLog("WARNING claim libraries are not vendored: they would be fetched from esm.sh at the moment a key is found. Run: npm run vendor:claim");
      // Informational, so NOT in #result-banner (reserved for found keys and hard errors).
      setClaimStatus("The claim's libraries are not bundled yet: they would be downloaded from a CDN at the moment a key is found. " +
        "Run `npm run vendor:claim` once, then restart.", "warn");
    } else {
      terminalLog(`ERROR claim libraries: ${r.problems.join("; ")}`);
      setBanner(`Claim libraries problem: ${r.problems.join("; ")}. A claim could fail. ` +
        "Re-run `npm run vendor:claim`, or restore app/vendor from your repository.", true);
    }
  }).catch((e) => terminalLog(`ERROR claim libraries preflight: ${e.message}`));


  // Register the service worker so the app shell + esm.sh modules are cached
  // for offline use. First visit must be online to populate the cache.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch((e) => console.warn("SW registration failed:", e));
    // Refresh the build badge once the SW is active (the cache exists by then).
    navigator.serviceWorker.ready.then(showBuildVersion).catch(() => {});
  }
  showBuildVersion();

  // Capture (and suppress) the browser's install prompt now, so it's ready if
  // the user reaches a successful search start. Must be registered early — the
  // beforeinstallprompt event can fire before init finishes.
  wireInstallPrompt();

  // Tab-visibility notice. Registered early and always: the title and favicon
  // swap has to be armed before any search starts.
  wireTabVisibilityNotice();

  // Drain queued claims as soon as we're online (now or later). A hit is a
  // once-in-a-never event, so we don't surface live network/queue status — the
  // auto-drain quietly submits the queued tx to Shield's private RPC and relays
  // the encrypted copy to the developer over Nostr when connectivity returns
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
  wireAutoDrain((result) => {
    for (const b of result.relayed) {
      const accepted = b.relayResult.perRelay.filter((r) => r.ok).length;
      setBanner(`Queued claim ${b.txid} relayed to the developer (${accepted} relay${accepted === 1 ? "" : "s"} accepted); ${b.userAmount.toLocaleString()} sats → ${b.userAddress}.${submitNote(b.submit)}`);
    }
    for (const f of result.failed) {
      setBanner(`Queued claim ${f.txid} still not relayed: ${f.error}. Will retry on next online transition.${submitNote(f.submit)}`, true);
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
      $("m-gpu").textContent = `${info.gpu} · native CUDA`;
      terminalLog(`GPU adapter: ${info.gpu} (native CUDA engine, ${info.threads} threads)`);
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
  try {
    const savedPay = localStorage.getItem(PAYOUT_KEY);
    if (savedPay) $("user-payout-address").value = savedPay;
  } catch { /* storage unavailable — start with an empty field */ }
  const share = parseShareParams();
  if (share.pay) $("user-payout-address").value = share.pay;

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
