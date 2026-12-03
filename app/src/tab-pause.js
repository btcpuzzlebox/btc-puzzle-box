// The browser version's tab-visibility notice: a hidden tab pauses the search (browsers stop its GPU work), so the
// tab title and icon say "Paused", and on return a line says how long the search paused. See
// docs/tab-visibility-notice.md.

const $ = (id) => document.getElementById(id);
const TAB_NOTICE_DISMISSED_KEY = "puzzlecrack.tabNoticeDismissed";
// Background gaps shorter than this are ordinary tab switching and not worth a
// word. See docs/tab-visibility-notice.md for the measurement behind all of it:
// a five-minute hidden tab produced zero dispatches, so "paused" is literal.
const TAB_PAUSE_MIN_MS = 30_000;
const PAUSED_TITLE = "Paused - BTC Puzzle Box";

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
export const noteDispatch = () => {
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

export const wireTabVisibilityNotice = () => {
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
