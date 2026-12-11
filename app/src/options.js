// Options tab: the desktop app's settings (electron/main.js, settingsState / changeSetting), read and changed through
// window.puzzleboxSettings. Each change is saved at once and the main process answers with the new state, which this
// page then shows. Engine and GPU mode (and GPU load with the WebGPU engine) apply after a restart: a bar says so, with
// "Restart to apply". In a plain browser there are no settings, and the tab says so.

import { isValidBitcoinAddress } from "./share.js";
import { showTab } from "./tabs.js";
import { noteFact } from "./achievements.js";

const api = typeof window !== "undefined" ? window.puzzleboxSettings : undefined;
const $ = (id) => document.getElementById(id);
const PAYOUT_KEY = "puzzlecrack.payout";
const CHECKS = ["autoStartSearch", "startHidden", "launchAtLogin", "keepAwake", "pauseOnBattery"];
const RESTART_NAMES = { engine: "The engine change", gpuMode: "The GPU mode change", gpuLoad: "The new GPU load" };
const ENGINE_NAMES = { native: "native", webgpu: "WebGPU" };

let state = null;
let busy = false;
let pending = null;   // [key, value]: the latest change made while another was being saved, sent once it is done

function message(text) {
  const m = $("opts-msg");
  m.textContent = text || "";
  m.hidden = !text;
}

async function payoutValid() {
  let v = "";
  try { v = (localStorage.getItem(PAYOUT_KEY) || "").trim(); } catch { /* storage unavailable */ }
  return v ? isValidBitcoinAddress(v) : false;
}

function buildGpuLoad(s) {
  const box = $("opt-gpuLoad");
  if (box.childElementCount) return;
  for (const n of s.gpuLoads) {
    const id = `opt-gpuLoad-${n}`;
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "gpuLoad", id, value: String(n) });
    const label = Object.assign(document.createElement("label"), { htmlFor: id, textContent: `${n}%` });
    input.addEventListener("change", () => { if (input.checked) change("gpuLoad", n); });
    box.append(input, label);
  }
}

function buildTempLimits(s) {
  const box = $("opt-tempLimit");
  if (box.childElementCount || !Array.isArray(s.tempLimits)) return;
  for (const n of [...s.tempLimits, 0]) {
    const id = `opt-tempLimit-${n}`;
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "tempLimit", id, value: String(n) });
    const label = Object.assign(document.createElement("label"), { htmlFor: id, textContent: n ? `${n} °C` : "Off" });
    input.addEventListener("change", () => { if (input.checked) change("tempLimit", n); });
    box.append(input, label);
  }
}

function buildSmoothTargets(s) {
  const box = $("opt-smoothTarget");
  if (box.childElementCount || !Array.isArray(s.smoothTargets)) return;
  for (const n of [...s.smoothTargets, 0]) {
    const id = `opt-smoothTarget-${n}`;
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "smoothTarget", id, value: String(n) });
    const label = Object.assign(document.createElement("label"), { htmlFor: id, textContent: n ? `${n} °C` : "Off" });
    input.addEventListener("change", () => { if (input.checked) change("smoothTarget", n); });
    box.append(input, label);
  }
}

// ---- benchmark: a 5-minute run on every GPU (electron/benchmark.js); while it runs the tab reads its progress every 2 s
const fmtKeys = (r) => (r >= 1e9 ? `${(r / 1e9).toFixed(2)} G/s` : r >= 1e6 ? `${Math.round(r / 1e6)} M/s` : r > 0 ? `${Math.round(r / 1e3)} k/s` : "—");
const fmtClock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
let benchPoll = null;

function renderBench(b) {
  $("opts-bench").hidden = !b;
  if (!b) return;
  if (b.at) noteFact({ benchmarked: true });   // a finished run is saved with its time
  $("bench-start").hidden = b.running;
  $("bench-start").disabled = busy || state?.searching || state?.claimBusy;
  $("bench-cancel").hidden = !b.running;
  const idle = !b.running && !state?.searching;
  const canApply = idle && b.at && b.target && !b.applied && (state?.smoothTarget === b.target || !state?.smoothTarget);
  $("bench-apply").hidden = !canApply;
  $("bench-apply").disabled = busy;
  $("bench-apply").textContent = b.suggestTarget && b.suggestTarget !== b.target ? `Apply: Smooth mode at ${b.suggestTarget} °C` : "Apply to Smooth mode";
  const rows = b.running ? b.live.map((g) => [g.name, fmtKeys(g.rate), "…", `${g.load}%`, g.tempC != null ? `${g.tempC} °C` : "—"])
    : b.results.map((r) => [r.name, fmtKeys(r.coldRate), fmtKeys(r.sustainedRate), `${r.load}%`,
      r.tempEnd != null ? `${r.tempEnd} °C${r.tempMax != null && r.tempMax > r.tempEnd ? ` (peak ${r.tempMax})` : ""}` : "—"]);
  const body = $("bench-rows");
  body.replaceChildren(...rows.map((cells) => {
    const tr = document.createElement("tr");
    for (const c of cells) tr.append(Object.assign(document.createElement("td"), { textContent: c }));
    return tr;
  }));
  $("bench-table").hidden = !rows.length;
  $("bench-now").textContent = b.running ? (b.elapsedMs ? `Running: ${fmtClock(b.elapsedMs)} of ${fmtClock(b.durationMs)}` : "Starting the GPUs…")
    : b.stopped ? `The last benchmark stopped early: ${b.stopped}.`
    : state?.searching ? "Stop the search to run it." : b.at ? `Last run ${new Date(b.at).toLocaleString()}${b.applied ? ", applied to Smooth mode" : ""}.` : "";
  const unsettled = !b.running && b.results.filter((r) => b.target && !r.settled);
  $("bench-note").hidden = !(unsettled && unsettled.length);
  if (unsettled && unsettled.length) $("bench-note").textContent = `${unsettled.map((r) => r.name).join(", ")} did not settle at ${b.target} °C even at a low load: more airflow, or a higher Smooth mode temperature, helps.`;
  // GPUs the table leaves out (electron/benchmark.js skipped()): say why, or a switched-off GPU just looks missing
  const skip = b.skipped || [], names = (why) => skip.filter((g) => g.why === why).map((g) => g.name).join(", ");
  const off = names("off"), notReady = names("not-ready"), fresh = names("new");
  const lines = [
    off && `${off}: switched off in the GPU panel, so the benchmark ${b.running ? "is not running on it" : "leaves it out"}. Switch it on there to include it.`,
    notReady && `${notReady}: not ready, so the benchmark ${b.running ? "is not running on it" : "leaves it out"}.`,
    fresh && `${fresh}: not in the last run. Run the benchmark again to include it.`,
  ].filter(Boolean);
  $("bench-skip").hidden = !lines.length;
  $("bench-skip").textContent = lines.join(" ");
  if (b.running && !benchPoll) benchPoll = setInterval(refresh, 2000);
  if (!b.running && benchPoll) { clearInterval(benchPoll); benchPoll = null; }
}

async function bench(call) {
  if (!api || busy) return;
  message("");
  try { await render(await api[call]()); }
  catch (e) { message(String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")); }
}

function buildAwayMinutes(s) {
  const box = $("opt-awayMinutes");
  if (box.childElementCount || !Array.isArray(s.awayChoices)) return;
  for (const n of s.awayChoices) {
    const id = `opt-awayMinutes-${n}`;
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "awayMinutes", id, value: String(n) });
    const label = Object.assign(document.createElement("label"), { htmlFor: id, textContent: `${n} min` });
    input.addEventListener("change", () => { if (input.checked) change("awayMinutes", n); });
    box.append(input, label);
  }
}

function buildGpuModes(s) {
  const sel = $("opt-gpuMode");
  if (sel.options.length || !s.gpuModes.length) return;
  sel.append(new Option("Automatic (recommended)", "auto"));
  for (const m of s.gpuModes) sel.append(new Option(m, m));
}

async function render(s) {
  state = s;
  buildGpuLoad(s);
  buildGpuModes(s);
  buildTempLimits(s);
  buildAwayMinutes(s);
  buildSmoothTargets(s);
  for (const k of CHECKS) $(`opt-${k}`).checked = !!s[k];

  // the power guard: native engine only; what it is holding back right now, in one line
  $("opt-guard-battery").hidden = $("opt-guard-heat").hidden = $("opt-guard-when").hidden = $("opt-guard-smooth").hidden = !s.guardAvailable;
  for (const r of document.querySelectorAll('input[name="smoothTarget"]')) { r.checked = Number(r.value) === s.smoothTarget; r.disabled = busy; }
  renderBench(s.bench);
  $("opt-pauseOnBattery").disabled = busy;
  for (const r of document.querySelectorAll('input[name="tempLimit"]')) { r.checked = Number(r.value) === s.tempLimit; r.disabled = busy; }
  for (const r of document.querySelectorAll('input[name="searchWhen"]')) { r.checked = r.value === s.searchWhen; r.disabled = busy; }
  for (const r of document.querySelectorAll('input[name="awayMinutes"]')) { r.checked = Number(r.value) === s.awayMinutes; r.disabled = busy; }
  $("opt-away").hidden = s.searchWhen !== "away";
  $("opt-hours").hidden = $("opt-hours-help").hidden = s.searchWhen !== "hours";
  for (const k of ["hoursFrom", "hoursTo"]) {
    const f = $(`opt-${k}`);
    if (document.activeElement !== f) f.value = s[k] || "";   // never under the user's typing
    f.disabled = busy;
  }
  $("opt-guard-now").hidden = !(s.guardAvailable && s.guardNote);
  $("opt-guard-now").textContent = s.guardNote ? `Right now: ${s.guardNote}.` : "";

  // auto-start pays the payout address, so it cannot be turned on without a valid one
  const okPay = await payoutValid();
  const auto = $("opt-autoStartSearch");
  auto.disabled = busy || (!s.autoStartSearch && !okPay);
  $("opt-autoStartSearch-problem").hidden = s.autoStartSearch || okPay;

  for (const r of document.querySelectorAll('input[name="gpuLoad"]')) r.checked = Number(r.value) === s.gpuLoad;
  $("opt-gpuLoad-later").hidden = s.gpuLoadLive;

  for (const r of document.querySelectorAll('input[name="engine"]')) { r.checked = r.value === s.engine; r.disabled = busy || s.engineFixed; }
  $("opt-engine-native").disabled = busy || s.engineFixed || !s.nativeAvailable;
  $("opt-engine-now").textContent = `Running now: ${ENGINE_NAMES[s.engineRunning]}.`
    + (s.nativeFailed ? " The native engine did not start, so this run uses WebGPU." : "")
    + (!s.nativeAvailable ? " The native engine is not part of this build." : "")
    + (s.engineFixed ? " Set by PUZZLEBOX_ENGINE, so it cannot be changed here." : "");

  // which GPU the search runs on; on Windows, how to move it to the faster GPU of a laptop with two
  $("opt-gpu-now").hidden = !s.gpuName;
  $("opt-gpu-now").textContent = s.gpuName ? `GPU in use: ${s.gpuName}` : "";
  $("opt-gpu-tip").hidden = !(s.platform === "win32" && s.engineRunning === "webgpu");
  $("opt-webgpu").hidden = s.engineRunning !== "webgpu";
  $("opt-gpuMode-box").hidden = !s.gpuModes.length;
  if (s.gpuModes.length) { $("opt-gpuMode").value = s.gpuMode; $("opt-gpuMode").disabled = busy || s.gpuModeFixed; }

  const bar = $("opts-restart");
  bar.hidden = !s.restartNeeded.length;
  if (s.restartNeeded.length) {
    const names = s.restartNeeded.map((k) => RESTART_NAMES[k]);
    $("opts-restart-what").textContent = names.length > 1 ? "These changes apply after a restart." : `${names[0]} applies after a restart.`;
    $("opts-restart-note").textContent = s.claimBusy ? "The restart waits until the prize claim is accepted."
      : s.searching ? "Restarting stops the search; it starts again if automatic start is on." : "";
  }
}

async function change(key, value) {
  if (!api) return;
  if (busy) { pending = [key, value]; return; }
  busy = true;
  message("");
  try {
    const r = await api.set(key, value);
    if (!r.ok) message(r.reason || "That setting could not be changed.");
    busy = false;
    await render(r.state);
  } catch (e) {
    busy = false;
    message(`Not saved: ${String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`);
    await refresh();
  }
  if (pending) { const [k, v] = pending; pending = null; await change(k, v); }
}

async function refresh() {
  if (!api) return;
  try { await render(await api.get()); } catch (e) { message(`Settings could not be read: ${e && e.message || e}`); }
}

function init() {
  if (!$("opts-form")) return;
  if (!api) return;   // a plain browser: the "desktop app only" line stays
  $("opts-browser").hidden = true;
  $("opts-form").hidden = false;
  $("opts-form").addEventListener("submit", (e) => e.preventDefault());
  for (const k of CHECKS) $(`opt-${k}`).addEventListener("change", (e) => change(k, e.target.checked));
  for (const r of document.querySelectorAll('input[name="engine"]')) r.addEventListener("change", () => { if (r.checked) change("engine", r.value); });
  for (const r of document.querySelectorAll('input[name="searchWhen"]')) r.addEventListener("change", () => { if (r.checked) change("searchWhen", r.value); });
  // a time field fires "change" on every typed digit (Chromium), so it is saved only once it is left or Enter is
  // pressed, and only a complete time: "07" typed over 23:00 must not save 00:00 on the way
  const saveTime = (k) => { const v = $(`opt-${k}`).value; if (/^\d\d:\d\d$/.test(v) && v !== state?.[k]) change(k, v); };
  for (const k of ["hoursFrom", "hoursTo"]) {
    $(`opt-${k}`).addEventListener("blur", () => saveTime(k));
    $(`opt-${k}`).addEventListener("keydown", (e) => { if (e.key === "Enter") saveTime(k); });
  }
  $("opt-gpuMode").addEventListener("change", (e) => change("gpuMode", e.target.value));
  $("bench-start").addEventListener("click", () => bench("benchStart"));
  $("bench-apply").addEventListener("click", () => bench("benchApply"));
  $("bench-cancel").addEventListener("click", () => bench("benchCancel"));
  $("opt-openData").addEventListener("click", () => api.openDataFolder().catch((e) => message(`Could not open the folder: ${e && e.message || e}`)));
  $("opt-reset").addEventListener("click", async () => {
    const btn = $("opt-reset"), note = $("opt-reset-note");
    btn.disabled = true; note.textContent = ""; message("");
    try {
      const r = await api.reset();
      if (r.cancelled) { await render(r.state); return; }
      await render(r.state);
      note.textContent = r.failed.length ? "" : "Options reset.";
      if (r.failed.length) message(`Some options could not be reset: ${r.failed.join("; ")}`);
    } catch (e) { message(`Not reset: ${String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`); await refresh(); }
    finally { btn.disabled = false; }
  });
  $("opt-gpuDiagnostics").addEventListener("click", () => api.gpuDiagnostics().catch((e) => message(String(e && e.message || e))));
  $("opt-go-payout").addEventListener("click", () => {
    showTab("puzzle");
    const f = $("user-payout-address");
    if (f) { f.scrollIntoView({ block: "center" }); f.focus(); }
  });
  $("opts-restart-btn").addEventListener("click", async () => {
    const btn = $("opts-restart-btn");
    btn.disabled = true;
    try {
      const r = await window.puzzleboxApp.restart();
      if (r === "deferred") btn.textContent = "Restarts once the prize claim is accepted";
    } catch (e) { btn.disabled = false; message(`Could not restart: ${e && e.message || e}`); }
  });
  // the settings can change outside this tab (the payout address, a search starting): read them each time it opens
  addEventListener("tabchange", (e) => { if (e.detail && e.detail.tab === "options") refresh(); });
  refresh();
}
init();
