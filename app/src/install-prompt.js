// Install-to-home-screen (the browser version): the browser's own install prompt is held back, and the page's own
// "Install" card appears only after the app has been used (wireInstallPrompt, noteSearchStarted).

const $ = (id) => document.getElementById(id);
const INSTALL_DISMISSED_KEY = "puzzlecrack.installDismissed";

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
export const wireInstallPrompt = () => {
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

// A search started with a valid payout address. Don't surface the install CTA the instant cracking starts: it reads
// as too sudden. The first such start arms it (revealed when the user next returns to the tab); a second start
// reveals it right away.
export const noteSearchStarted = () => {
  if (installCtaArmed) {
    maybeShowInstallCTA();
  } else {
    installCtaArmed = true;
    document.addEventListener("visibilitychange", onVisibleShowInstallCTA);
  }
};
