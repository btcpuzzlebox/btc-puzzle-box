// The page opened in a plain browser (the project's web page serves it at /app/) rather than in the desktop app.
// The desktop app is the one with window.puzzleboxApp (electron/preload.js). In a browser the WebGPU scan runs, and
// that is all: nothing is stored, signed or claimed, and the app's own local-server calls are not made, because on
// GitHub Pages they would only be 404s. Everything here takes the window as a parameter so it can be tested without one.

export const RELEASES_URL = "https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest";

export const isDesktopApp = (w = globalThis.window) => !!(w && w.puzzleboxApp);
// False outside a page at all (Node scripts, tests), which is how they have always seen the app.
export const isBrowserMode = (w = globalThis.window) => !!w && !w.puzzleboxApp;

// The app's own local server (/__puzzlebox_log, /__install.json) exists only in the desktop app. Anywhere else the
// call is refused here, before it becomes a request; callers already treat a failed fetch as "nothing to report".
export const desktopFetch = (url, opts, { win = globalThis.window, fetchFn = (...a) => fetch(...a) } = {}) =>
  isDesktopApp(win) ? fetchFn(url, opts) : Promise.reject(new Error("desktop app only"));

// What a browser cannot do, hidden. Most of these are already hidden until the desktop app fills them in; this makes
// sure they stay that way, and takes away the install card, whose promise (offline, like an app) needs a service worker.
export const NATIVE_ONLY_IDS = [
  "kangaroo-panel", "gpu-panel", "closest-call",
  "claim-checks", "claim-manage", "ckey", "ckey-setup", "cfile", "drill", "install-cta", "about-version",
];

export const hideNativeOnly = (doc = document) => {
  for (const id of NATIVE_ONLY_IDS) { const el = doc.getElementById(id); if (el) el.hidden = true; }
  for (const el of doc.querySelectorAll ? doc.querySelectorAll("[data-native-only]") : []) el.hidden = true;
  for (const el of doc.querySelectorAll ? doc.querySelectorAll("[data-browser-only]") : []) el.hidden = false;
  for (const el of doc.querySelectorAll ? doc.querySelectorAll("[data-releases]") : []) el.href = RELEASES_URL;   // pages that name no URL themselves
};

// A key found in a browser: shown once, in the page, with what to do next. Nothing is stored, sealed, queued or sent.
// It lives in its own box (#browser-key), not only the result banner, because later banners overwrite the banner; nothing
// hides or clears the box, so the key stays on screen until the page is reloaded.
export const KEY_FOUND_TEXT = ({ puzzle, secs }) =>
  `Puzzle #${puzzle}, after ${secs} s. Copy the key now: this page does not save it, and it is gone when you close or reload the tab. ` +
  `This browser version does not claim prizes. Claim it by hand (build and sign the spend yourself, and submit it privately via ` +
  `slipstream.mara.com, never a public explorer), or use the desktop app. Never share the key or paste it into a website.`;

export const showFoundKey = (info, { setBanner, doc = globalThis.document, clipboard = globalThis.navigator && globalThis.navigator.clipboard } = {}) => {
  const box = doc && doc.getElementById("browser-key");
  if (box) {
    const val = doc.getElementById("browser-key-value"), txt = doc.getElementById("browser-key-text");
    const copy = doc.getElementById("browser-key-copy"), done = doc.getElementById("browser-key-copied");
    const key = `0x${info.hex}`;
    if (val) val.textContent = `${key}\n${info.addr}`;
    if (txt) txt.textContent = KEY_FOUND_TEXT(info);
    if (done) done.textContent = "";
    if (copy) copy.onclick = async () => {   // (assigned, not added: a second key replaces the first one's handler)
      try { await clipboard.writeText(key); if (done) done.textContent = "Copied."; }
      catch { if (done) done.textContent = "Could not copy: select the key above and copy it by hand."; }
    };
    box.hidden = false;
  }
  if (setBanner) setBanner(`KEY FOUND for puzzle #${info.puzzle}: it is in the box on this page. Copy it now.`, true);
};

// A software renderer (SwiftShader, llvmpipe) is not a GPU. Chrome can offer one with isFallbackAdapter false, so the
// adapter's own words are checked too. Takes the adapter's info (and the flag), so it can be tested without a GPU.
export const isSoftwareAdapter = (info, isFallbackAdapter = false) =>
  Boolean(isFallbackAdapter) ||
  /swiftshader|llvmpipe|software/i.test([info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(" "));

export const NO_WEBGPU_TEXT = "This browser can't run the search: it has no WebGPU, or no graphics adapter is available. Use a recent Chrome or Edge, or get the desktop app.";

// The plain message for a browser without WebGPU (or without an adapter): its own element, so it never depends on the
// longer failure card. For a software adapter it adds the Linux hint. Returns whether it was shown.
export const NO_WEBGPU_SOFTWARE_HINT = "On Linux, open chrome://flags, enable #enable-vulkan and #enable-unsafe-webgpu, relaunch, and check chrome://gpu shows WebGPU: Hardware accelerated.";

export const showNoWebGpu = (doc = document, win = globalThis.window, { software = false } = {}) => {
  if (!isBrowserMode(win)) return false;
  const el = doc.getElementById("browser-nogpu");
  if (!el) return false;
  const text = doc.getElementById("browser-nogpu-text");
  if (text) text.textContent = software ? `${NO_WEBGPU_TEXT} ${NO_WEBGPU_SOFTWARE_HINT}` : NO_WEBGPU_TEXT;
  el.hidden = false;
  return true;
};
