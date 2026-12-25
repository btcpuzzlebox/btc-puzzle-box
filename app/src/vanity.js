// Vanity tab of the main window. All work happens in the native worker; this panel takes the wish, shows the estimate,
// drives Start/Stop and lists the keys (which the app has already saved to files).
import { buildPlan, estimate, fmtDuration } from "./vanity-pattern.js";
import { describePattern, matchSpans, parsePattern } from "./vanity-check.js";
import { markRunning } from "./tabs.js";
import { noteFact } from "./achievements.js";

const api = typeof window !== "undefined" ? window.puzzleboxVanity : undefined;
const $ = (id) => document.getElementById(id);
// Keys/s of a prefix search: the last search's speed over its plan's `speed` (each plan says how fast it runs against a
// prefix search), so one measured number estimates every kind of pattern.
const RATE_KEY = "puzzlebox.vanity.prefixRate";
// Each address found costs the worker a fresh base (one address per base), time its 15 s rate window counts as searching:
// the speed is kept only after a stretch with none found, or an easy pattern would keep a fraction of the real speed.
const RATE_QUIET_MS = 20000;
const DEFAULT_RATE = 4e8;     // typical for a laptop RTX 4050 until this machine has been measured

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage may be unavailable */ } },
};
let measuredRate = Number(store.get(RATE_KEY)) || 0;

const fmtBig = (n) => {
  if (!Number.isFinite(n)) return "–";
  if (n < 1e4) return String(Math.round(n));
  const u = [[1e18, "E"], [1e15, "P"], [1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"]];
  for (const [v, s] of u) if (n >= v) return `${(n / v).toFixed(n / v >= 100 ? 0 : 1)}${s}`;
  return String(Math.round(n));
};
const fmtRate = (r) => (r > 0 ? `${(r / 1e6).toFixed(0)} Mkeys/s` : "–");
const fmtOdds = (p) => `1 in ${fmtBig(1 / p)}`;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

const state = { phase: "idle", plan: null, startedAt: 0, total: 0, rate: 0, found: 0, foundAt: 0, timer: null, puzzleBusy: false, ready: false };

// ---------------------------------------------------------------- the wish and its estimate
// Each kind's own fields; the address type, How many and ignore-case (ends and regexp) are shared.
const FIELDS = { ends: ["prefix", "suffix"], only: ["only-cls", "only-except"], repeat: ["rep-run", "rep-char"], regexp: ["regexp"] };
const KINDS = Object.keys(FIELDS);
const KIND_INPUTS = [...KINDS.map((k) => `kind-${k}`), ...FIELDS.only, ...FIELDS.repeat, ...FIELDS.regexp];   // prefix, suffix: below
// What each class can use, in words: 0, O, I and l look alike on the screen.
const CLASS_CHARS = {
  p2pkh: { digits: "digits are 1 to 9, base58 has no zero", letters: "base58 has no capital I or O and no small L", capitals: "base58 has no I or O", small: "base58 has no small L" },
  p2wpkh: { digits: "digits are 0 and 2 to 9, bech32 has no 1", letters: "bech32 has no b, i or o", small: "bech32 has no b, i or o" },
};
const KIND_HELP = {
  only: (b32, w) => `Counted after the ${b32 ? "bc1q" : "1"} at the start${CLASS_CHARS[w.type][w.cls] ? `: ${CLASS_CHARS[w.type][w.cls]}` : ""}. ` +
    "Each other character allowed makes it much easier.",
  repeat: (b32) => `Anywhere after the ${b32 ? "bc1q" : "1"} at the start. Leave the character empty for any one, such as 77777777 or ${b32 ? "qqqqqqqq" : "zzzzzzzz"}.`,
  regexp: (b32) => `Tested on the whole address, with its ${b32 ? "bc1q" : "1"} at the start${b32 ? " (bc1q addresses have one case)" : ""}.`,
};
const EASIER = { ends: "Try a shorter pattern.", only: "Allow more other characters.", repeat: "Try fewer times in a row.", regexp: "Try a shorter or looser expression." };
const readType = () => ($("type-p2wpkh").checked ? "p2wpkh" : "p2pkh");
const readKind = () => KINDS.find((k) => $(`kind-${k}`).checked) || "ends";
const readWish = () => {
  const type = readType();
  return { type, kind: readKind(), prefix: $("prefix").value.trim(), suffix: $("suffix").value.trim(), want: Number($("want").value), ignoreCase: type === "p2pkh" && $("ignore-case").checked,
           cls: $("only-cls").value, except: Number($("only-except").value), run: Number($("rep-run").value), char: $("rep-char").value.trim(), source: $("regexp").value.trim() };
};

// A long regular expression takes a tenth of a second to compile, so the regexp field waits for a pause in typing.
let wishTimer = 0;
const renderSoon = () => { clearTimeout(wishTimer); wishTimer = setTimeout(renderWish, 150); };

function renderWish() {
  clearTimeout(wishTimer); wishTimer = 0;
  const w = readWish(), b32 = w.type === "p2wpkh", fixed = b32 ? "bc1q" : "1";
  const empty = w.kind === "ends" ? !w.prefix && !w.suffix : w.kind === "regexp" && !w.source;
  const plan = empty ? null : buildPlan(w);
  const err = plan && plan.error ? plan.error : "";
  $("pattern-error").hidden = !err; $("pattern-error").textContent = err;
  for (const k of KINDS) {
    $(`k-${k}`).hidden = k !== w.kind;
    for (const id of FIELDS[k]) $(id).setAttribute("aria-invalid", err && k === w.kind ? "true" : "false");
  }
  $("fixed").textContent = fixed;
  $("cls-capitals").disabled = b32;   // bech32 has one case
  $("ignore-case").closest("label").hidden = w.kind === "only" || w.kind === "repeat";
  $("ignore-case").closest("label").classList.toggle("is-off", b32);
  $("chars-box").hidden = w.kind !== "ends"; $("chars-help").hidden = b32; $("chars-help-b32").hidden = !b32;
  $("regexp-box").hidden = w.kind !== "regexp";
  $("kind-help").hidden = !KIND_HELP[w.kind]; $("kind-help").textContent = KIND_HELP[w.kind] ? KIND_HELP[w.kind](b32, w) : "";
  const good = plan && !plan.error ? plan : null;
  if (w.kind === "ends") {
    $("preview-label").textContent = "Looks like:"; $("preview-what").textContent = "";
    $("preview").textContent = b32 ? `bc1q${w.prefix.toLowerCase().replace(/^bc1q/, "")}…${w.suffix.toLowerCase()}` : `1${w.prefix.replace(/^1/, "")}…${w.suffix}`;
  } else {
    $("preview-label").textContent = "Looks for:"; $("preview").textContent = `${fixed}…`;
    $("preview-what").textContent = good ? describePattern(good.pattern) : "";
  }
  $("est-empty").textContent = `Enter ${w.kind === "regexp" ? "a regular expression" : "a prefix or suffix"} to see how long it takes.`;
  $("est-empty").hidden = !!good || !!err; $("est").hidden = !good;
  if (good) {
    const prefixRate = measuredRate || DEFAULT_RATE, rate = prefixRate * good.speed, e = estimate(good, rate);
    const where = measuredRate ? "measured here" : "a typical laptop GPU until your first run";
    $("est-odds").textContent = fmtOdds(good.probability);
    $("est-median").textContent = fmtDuration(e.median);
    $("est-p90").textContent = fmtDuration(e.p90);
    $("est-note").textContent = (good.speed > 0.95 ? `At ${fmtRate(rate)}, ${where}. `
      : `At ${fmtRate(rate)}: this pattern takes more work per key, ${Math.round(good.speed * 100)}% of the ${fmtRate(prefixRate)} of a prefix search (${where}). `) +
      (w.kind === "ends" ? `Each extra character: about ${b32 ? 32 : 58}× longer${w.ignoreCase ? " (half that per letter, case ignored)" : ""}. ` : "") + "A chance, not a promise.";
    const hours = e.median / 3600;
    $("est-warn").hidden = hours < 24;
    if (hours >= 24) $("est-warn").textContent = hours > 24 * 365 ? `This would take years. ${EASIER[w.kind]}` : "This is a long search (days). You can leave it running in the background.";
  }
  state.plan = good;
  syncButtons();
}

// ---------------------------------------------------------------- buttons and status
// Start and Stop share one place. Focus that was on the one that gives way goes to the one that takes its place; a
// disabled button can drop the focus to the page on the way, so it is remembered until then.
let buttonFocus = false;
function syncButtons() {
  const running = state.phase === "running" || state.phase === "stopping";
  const focused = document.activeElement;
  if (focused && (focused === $("start") || focused === $("stop"))) buttonFocus = true;
  else if (focused && focused !== document.body) buttonFocus = false;
  $("start").disabled = !(state.ready && state.phase === "idle" && state.plan && !state.puzzleBusy);
  $("stop").disabled = !(state.phase === "running");
  $("start").hidden = running; $("stop").hidden = !running;
  const shown = $(running ? "stop" : "start");
  if (buttonFocus && !shown.disabled) { buttonFocus = false; shown.focus({ preventScroll: true }); }
  for (const id of ["prefix", "suffix", "want", "type-p2pkh", "type-p2wpkh"]) $(id).disabled = running;
  $("ignore-case").disabled = running || readType() === "p2wpkh";   // bech32 has one case
  $("busy-puzzle").hidden = !state.puzzleBusy;
  for (const id of KIND_INPUTS) $(id).disabled = running;
  markRunning("vanity", running);
}
const say = (t, bad = false) => { const m = $("message"); m.textContent = t; m.style.color = bad ? "var(--fail)" : ""; };

function tick() {
  const secs = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
  $("p-elapsed").textContent = fmtDuration(secs).replace("under a second", "0s");
  $("p-total").textContent = fmtBig(state.total);
  $("p-rate").textContent = fmtRate(state.rate);
  $("p-found").textContent = `${state.found} of ${state.plan ? state.plan.want : "?"}`;
  const p = state.runPlan && state.runPlan.probability;
  if (p && state.total > 0) {
    const chance = 1 - Math.exp(-state.total * p);   // chance that at least one address would have turned up by now
    $("p-luck").textContent = `Chance of having found at least one by now: ${chance < 0.001 ? "under 0.1" : (chance * 100).toFixed(chance > 0.99 ? 2 : 1)}%.` +
      (state.rate > 0 ? ` Expected time per address at this speed: ${fmtDuration(1 / p / state.rate)}.` : "");
  }
}

function setRunning(on) {
  clearInterval(state.timer); state.timer = null;
  $("progress").hidden = !on && state.total === 0;
  $("estimate").hidden = on;   // the live figures take its place
  if (on) { state.timer = setInterval(tick, 1000); tick(); }
}

// ---------------------------------------------------------------- found keys
const listEl = $("found-list");
function renderEntry(e, isNew) {
  const li = el("li", "v-item" + (isNew ? " is-new" : ""));
  const a = el("div", "v-addr");
  // text nodes only; the marks are where the pattern (app/src/vanity-check.js) matched this address
  let at = 0;
  for (const s of e.pattern ? matchSpans(e.addr, e.pattern) : []) {
    if (s.at < at) continue;
    a.append(document.createTextNode(e.addr.slice(at, s.at)), el(s.what === "match" ? "mark" : "span", s.what === "match" ? "" : "v-other", e.addr.slice(s.at, s.at + s.len)));
    at = s.at + s.len;
  }
  a.append(document.createTextNode(e.addr.slice(at)));
  li.append(a);
  const what = e.pattern ? describePattern(e.pattern) : "";
  if (what) li.append(el("div", "v-what", what[0].toUpperCase() + what.slice(1)));
  const row = el("div", "v-row");
  const key = el("div", "v-key", "Private key hidden");
  let shown = false;
  const reveal = el("button", "btn-ghost", "Show key");
  reveal.type = "button";
  reveal.onclick = () => { shown = !shown; key.textContent = shown ? e.wif : "Private key hidden"; reveal.textContent = shown ? "Hide key" : "Show key"; };
  const copyAddr = el("button", "btn-ghost", "Copy address"); copyAddr.type = "button";
  const copyKey = el("button", "btn-ghost", "Copy key"); copyKey.type = "button";
  const copy = (text, btn, label) => {
    const done = (ok) => { btn.textContent = ok ? "Copied" : "Copy failed"; setTimeout(() => { btn.textContent = label; }, 1500); };
    try { navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); } catch { done(false); }
  };
  copyAddr.onclick = () => copy(e.addr, copyAddr, "Copy address");
  copyKey.onclick = () => copy(e.wif, copyKey, "Copy key");
  row.append(key, reveal, copyKey, copyAddr);
  if (e.file && api && typeof api.remove === "function") {
    // the app asks first (it shows the address and what losing the key means) and moves the file to the trash
    const del = el("button", "btn-ghost v-del", "Delete"); del.type = "button";
    del.onclick = async () => {
      del.disabled = true;
      try {
        if (await api.remove(e.file)) { li.remove(); $("found-empty").hidden = listEl.childElementCount > 0; }
        else del.disabled = false;
      } catch (err) { del.disabled = false; li.append(el("div", "v-file bad", `Not deleted: ${String(err && err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`)); }
    };
    row.append(del);
  }
  li.append(row);
  if (e.fileError) li.append(el("div", "v-file bad", `COULD NOT SAVE A FILE (${e.fileError}). Copy the key now.`));
  else if (e.file) li.append(el("div", "v-file", `Saved: ${e.file}`));
  return li;
}
function addEntry(e, isNew) { listEl.prepend(renderEntry(e, isNew)); $("found-empty").hidden = true; }

async function loadSaved() {
  try {
    const items = await api.list();
    listEl.textContent = "";
    for (const it of [...items].reverse()) addEntry({ addr: it.addr, wif: it.wif, file: it.file, pattern: parsePattern(it.pattern) }, false);
    $("found-empty").hidden = items.length > 0;
  } catch { /* no saved list available */ }
}

// ---------------------------------------------------------------- worker events
function onEvent(m) {
  switch (m.ev) {
    case "progress":
      if (m.kind !== "vanity") break;
      if (Number(m.found) > state.found) state.foundAt = Date.now();
      state.total = Number(m.total) || 0; state.rate = Number(m.rate) || 0; state.found = Number(m.found) || state.found;
      // as a prefix search's speed; not known when the page came back to a search that was already running
      if (state.rate > 0 && state.runPlan && state.runPlan.speed > 0 && Date.now() - state.foundAt > RATE_QUIET_MS) { measuredRate = state.rate / state.runPlan.speed; store.set(RATE_KEY, String(Math.round(measuredRate))); }
      tick();
      break;
    case "vfound":
      state.found = m.n; state.foundAt = Date.now();
      noteFact({ vanityFound: m.n });
      addEntry({ addr: m.addr, wif: m.wif, file: m.file, fileError: m.fileError, pattern: parsePattern(m.pattern) }, true);
      say(`Found ${m.addr}${m.file ? " (key saved to a file)" : ""}.`);
      tick();
      break;
    case "stopped":
      if (m.kind !== "vanity") break;
      state.phase = "idle"; setRunning(false);
      if (m.total) state.total = Number(m.total);
      say(m.reason === "refused" ? m.msg : m.reason === "done" ? `Done: ${m.found} address${m.found === 1 ? "" : "es"} found.` : `Stopped. ${m.found || state.found} found so far.`, m.reason === "refused");
      renderWish();
      break;
    case "reject": say(m.msg, true); break;
    case "status": say(m.msg, true); break;
    case "error": say(`Search error: ${m.msg}`, true); break;
    case "fatal":
      say(`The GPU engine failed: ${m.msg}`, true);
      if (m.permanent) { state.ready = false; state.phase = "idle"; setRunning(false); $("engine-line").textContent = "GPU engine unavailable"; syncButtons(); }
      break;
    default: break;
  }
}

async function start() {
  if (wishTimer) renderWish();   // typing in the regexp field just now
  if (!state.plan) return;
  const w = readWish();
  state.phase = "starting"; syncButtons(); say("Starting…");
  try {
    const r = await api.start(w);
    state.runPlan = { ...state.plan, prefix: r.prefix, suffix: r.suffix };
    state.phase = "running"; state.startedAt = Date.now(); state.total = 0; state.rate = 0; state.found = 0;
    $("p-luck").textContent = "";   // the chance shown was the last search's
    $("progress").hidden = false; setRunning(true);
    say("Searching. Keys are saved to files as they are found.");
  } catch (e) {
    state.phase = "idle";
    const msg = String(e && e.message || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");
    if (/puzzle search is running/i.test(msg)) state.puzzleBusy = true;
    say(msg, true);
  }
  syncButtons();
}
async function stop() {
  state.phase = "stopping"; syncButtons(); say("Stopping…");
  try { await api.stop(); } catch (e) { say(String(e && e.message || e), true); state.phase = "running"; syncButtons(); }
}

// ---------------------------------------------------------------- the GPU is busy with the puzzle search
// Asks the app whether the puzzle (or kangaroo) search holds the GPU. Run when the tab opens, since it can start meanwhile.
async function refreshBusy() {
  if (!api || !state.ready) return;
  try { const info = await api.info(); state.puzzleBusy = !!info.puzzleRunning; syncButtons(); } catch { /* engine news arrives as events */ }
}
// Stop puzzle search: presses the Search tab's own Stop (its normal stop path), then waits for the GPU to be free.
async function stopPuzzle() {
  const btn = $("stop-puzzle"), puzzleStop = document.getElementById("stop-search");
  btn.disabled = true; btn.textContent = "Stopping puzzle search…";
  if (puzzleStop && !puzzleStop.disabled) puzzleStop.click();
  for (let i = 0; i < 40 && state.puzzleBusy; i++) { await new Promise((r) => setTimeout(r, 500)); await refreshBusy(); }
  btn.disabled = false; btn.textContent = "Stop puzzle search";
  if (state.puzzleBusy) say("The puzzle search did not stop. Stop it on the Search tab, then try again.", true);
  else say("Puzzle search stopped. The GPU is free for a vanity search.");
}

// ---------------------------------------------------------------- boot
async function boot() {
  for (const id of KIND_INPUTS) if (id !== "regexp") $(id).addEventListener("input", renderWish);
  $("regexp").addEventListener("input", renderSoon);
  for (const id of ["prefix", "suffix", "want", "ignore-case", "type-p2pkh", "type-p2wpkh"]) $(id).addEventListener("input", renderWish);
  // Start and Stop share one place: the second click of a double-click, or a held Enter, would land on the other one.
  // (button.click() from code has detail 0.)
  for (const [id, act] of [["start", start], ["stop", stop]]) {
    $(id).addEventListener("click", (e) => { if (!(e && e.detail > 1)) return act(); });
    $(id).addEventListener("keydown", (e) => { if (e.repeat) e.preventDefault(); });
  }
  $("open-folder").addEventListener("click", () => { api.openFolder().catch(() => {}); });
  $("stop-puzzle").addEventListener("click", stopPuzzle);
  addEventListener("tabchange", (e) => { if (e.detail && e.detail.tab === "vanity") refreshBusy(); });
  renderWish();
  if (!api) { $("no-api").hidden = false; $("engine-line").hidden = true; $("open-folder").disabled = true; $("found-empty").textContent = "Found addresses appear here in the desktop app."; return; }
  api.on(onEvent);
  loadSaved();
  try {
    const info = await api.info();
    state.ready = true; state.puzzleBusy = !!info.puzzleRunning;
    $("engine-line").textContent = `${info.gpu}, self-test passed`;
    if (info.running) { state.phase = "running"; state.startedAt = Date.now(); $("progress").hidden = false; setRunning(true); say("A vanity search is already running."); }
  } catch (e) {
    $("engine-line").textContent = "GPU engine unavailable";
    say(`The GPU engine is not available: ${String(e && e.message || e)}`, true);
  }
  syncButtons();
}
boot();
