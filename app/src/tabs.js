// Tabs at the top of the window: Puzzle, Vanity, Achievements, Options, About. One page, five panels; the URL hash names the open
// panel (#puzzle, #vanity, #achievements, #options, #about) so the tray can open a tab by setting it. Switching never stops a search: each keeps
// running, and a dot on its tab says so (data-running, set by markRunning: main.js for Search, vanity.js for Vanity).

export const TABS = ["puzzle", "vanity", "achievements", "options", "about"];
const DEFAULT = "puzzle";

const tabEl = (name) => document.getElementById(`tab-${name}`);
const panelEl = (name) => document.getElementById(`panel-${name}`);
const fromHash = () => { const h = String(location.hash || "").replace(/^#/, ""); return TABS.includes(h) ? h : DEFAULT; };

let current = null;
export const currentTab = () => current;

export function showTab(name, { focus = false } = {}) {
  if (!TABS.includes(name)) name = DEFAULT;
  for (const t of TABS) {
    const on = t === name, tab = tabEl(t), panel = panelEl(t);
    if (tab) { tab.setAttribute("aria-selected", on ? "true" : "false"); tab.tabIndex = on ? 0 : -1; }
    if (panel) panel.hidden = !on;
  }
  if (focus) tabEl(name)?.focus();
  if (current === name) return;
  const first = current === null;
  current = name;
  if (fromHash() !== name) history.replaceState(null, "", `#${name}`);
  // panels measured while hidden (the search map's canvas) redraw at their real size now
  window.dispatchEvent(new Event("resize"));
  window.dispatchEvent(new CustomEvent("tabchange", { detail: { tab: name } }));
  // a new tab opens at its top (a reload keeps its place); a caller that scrolls to a field does so after this
  if (!first) window.scrollTo(0, 0);
}

// A running search on a tab that is not open: a dot on the tab, and its name for screen readers. A paused one has
// data-running="paused" and says so.
export function markRunning(name, on, { paused = false } = {}) {
  const tab = tabEl(name);
  if (!tab) return;
  // the value is set every time: toggleAttribute would leave "paused" on a search that carried on
  if (on) tab.setAttribute("data-running", paused ? "paused" : ""); else tab.removeAttribute("data-running");
  const label = tab.textContent.trim();
  if (on) tab.setAttribute("aria-label", `${label}, search ${paused ? "paused" : "running"}`); else tab.removeAttribute("aria-label");
}

function init() {
  const list = document.querySelector('[role="tablist"]');
  if (!list) return;
  for (const t of TABS) tabEl(t)?.addEventListener("click", () => showTab(t));
  // arrow keys move between tabs (and open them), Home/End jump to the ends
  list.addEventListener("keydown", (e) => {
    const i = TABS.indexOf(current);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    showTab(TABS[(to + TABS.length) % TABS.length], { focus: true });
  });
  addEventListener("hashchange", () => showTab(fromHash()));
  showTab(fromHash());
}
init();
