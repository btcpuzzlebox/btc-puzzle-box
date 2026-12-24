// The browser version at /app/ on the project's web page: the Pages workflow copies app/ there, the page links to it,
// and a page opened without the desktop app (window.puzzleboxApp) makes no local-server calls, registers no service
// worker, stores and claims no key, hides what needs the desktop app, and says so plainly without WebGPU.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { isBrowserMode, isDesktopApp, desktopFetch, hideNativeOnly, showFoundKey, showNoWebGpu, isSoftwareAdapter, NATIVE_ONLY_IDS, NO_WEBGPU_TEXT, NO_WEBGPU_SOFTWARE_HINT } from "../app/src/browser-mode.js";
import { initWebGPU, isSoftwareAdapterFailure } from "../app/src/webgpu.js";

const root = path.join(import.meta.dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const main = read("app/src/main.js"), html = read("app/index.html");

// a small fake page: elements by id, plus the marked elements hideNativeOnly looks for
const fakeDoc = (ids, nativeOnly = 0, browserOnly = 0) => {
  const els = new Map(ids.map((id) => [id, { id, hidden: false, textContent: "" }]));
  const native = Array.from({ length: nativeOnly }, () => ({ hidden: false }));
  const browser = Array.from({ length: browserOnly }, () => ({ hidden: true }));
  return {
    els, native, browser,
    getElementById: (id) => els.get(id) || null,
    querySelectorAll: (sel) => (sel === "[data-native-only]" ? native : sel === "[data-browser-only]" ? browser : []),
  };
};

test("pages: the workflow copies app/ to site/app and redeploys on app changes; site/app is never committed", () => {
  const wf = read(".github/workflows/pages.yml");
  assert.match(wf, /^\s+cp -r app site\/app$/m);
  assert.ok(wf.indexOf("cp -r app site/app") < wf.indexOf("upload-pages-artifact"), "copied before the upload");
  assert.match(wf, /test -f "\$f"[\s\S]*site\/app\/index\.html site\/app\/src\/main\.js|site\/app\/index\.html site\/app\/src\/main\.js[\s\S]*test -f "\$f"/, "the copy is checked");
  assert.match(wf, /rm -f site\/app\/package\.json/);
  assert.doesNotMatch(html, /package\.json/, "nothing the page loads needs app/package.json");
  assert.match(wf, /paths: \[[^\]]*"app\/\*\*"/);
  assert.match(read(".gitignore"), /^site\/app\/$/m);
});

test("pages: the landing page links to app/ with one honest line", () => {
  const site = read("site/index.html");
  assert.match(site, /<a class="btn btn-secondary" href="app\/"[^>]*>Try it in your browser<\/a>/);
  assert.match(site, /much slower than the desktop app[^<]*WebGPU[^<]*does not claim them/);
});

test("pages: app/index.html references only relative paths that exist", () => {
  const refs = [...html.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1])
    .filter((r) => !/^(https?:|data:|mailto:|#)/.test(r));
  assert.ok(refs.length > 5);
  for (const r of refs) {
    assert.ok(!r.startsWith("/"), `root-absolute path would break under /app/: ${r}`);
    assert.ok(fs.existsSync(path.join(root, "app", r.split(/[?#]/)[0])), `missing: ${r}`);
  }
});

test("pages: no module fetches a local-server path directly, only through desktopFetch", () => {
  for (const f of fs.readdirSync(path.join(root, "app/src")).filter((n) => n.endsWith(".js"))) {
    assert.doesNotMatch(read(`app/src/${f}`), /[^\w.]fetch\(\s*["'`]\/__/, `${f} fetches a local-server path directly`);
  }
});

test("browser mode: no window.puzzleboxApp means no local-server request", async () => {
  let calls = 0;
  const fetchFn = () => { calls++; return Promise.resolve({ ok: true }); };
  const win = {};
  assert.equal(isBrowserMode(win), true);
  for (const url of ["/__puzzlebox_log", "/__install.json"]) {
    await assert.rejects(desktopFetch(url, { method: "POST" }, { win, fetchFn }), /desktop app only/);
  }
  assert.equal(calls, 0);
  assert.equal(isBrowserMode(undefined), false, "outside a page at all (Node) it is not browser mode");
});

test("browser mode: no service worker is registered and the install prompt is not wired", () => {
  assert.doesNotMatch(main, /serviceWorker\s*\.\s*register|sw\.js/);
  assert.match(main, /if \(!isBrowserMode\(\)\) wireInstallPrompt\(\)/);
  assert.match(main, /if \(!isBrowserMode\(\) && isLikelyBitcoinAddress\(.*\) noteSearchStarted\(\)/);
  assert.ok(NATIVE_ONLY_IDS.includes("install-cta"));
  assert.ok(NATIVE_ONLY_IDS.includes("cfile"));
});

// a fake page for the key box: its elements, and a banner that later messages overwrite
const keyDoc = () => {
  const ids = ["browser-key", "browser-key-value", "browser-key-text", "browser-key-copy", "browser-key-copied"];
  const els = new Map(ids.map((id) => [id, { id, hidden: true, textContent: "", onclick: null }]));
  return { els, getElementById: (id) => els.get(id) || null };
};

test("browser mode: a found key gets its own box, which later banners cannot remove, and nothing is written or sent", async () => {
  const writes = [];
  const store = { setItem: (...a) => writes.push(a), getItem: () => null, removeItem: (...a) => writes.push(a) };
  const origFetch = globalThis.fetch, hadStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let fetched = 0;
  globalThis.fetch = () => { fetched++; return Promise.reject(new Error("no")); };
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  const doc = keyDoc(), banner = { text: "", hidden: true };
  const setBanner = (t) => { banner.text = t; banner.hidden = false; };
  const copied = [];
  try {
    showFoundKey({ hex: "ab".repeat(32), addr: "1Abc", puzzle: 71, secs: "3.0" }, { setBanner, doc, clipboard: { writeText: async (t) => { copied.push(t); } } });
    setBanner("GPU device lost, reducing keys/dispatch");   // a later banner overwrites the banner...
    await doc.els.get("browser-key-copy").onclick();
  } finally {
    globalThis.fetch = origFetch;
    if (hadStorage) Object.defineProperty(globalThis, "localStorage", hadStorage); else delete globalThis.localStorage;
  }
  const box = doc.els.get("browser-key");
  assert.equal(box.hidden, false, "...but not the key's box");
  assert.match(doc.els.get("browser-key-value").textContent, /^0x(ab){32}\n1Abc$/);
  assert.match(doc.els.get("browser-key-text").textContent, /Claim it by hand[\s\S]*desktop app/);
  assert.deepEqual(copied, ["0x" + "ab".repeat(32)], "the Copy button copies the key");
  assert.equal(doc.els.get("browser-key-copied").textContent, "Copied.");
  assert.deepEqual(writes, [], "no localStorage write");
  assert.equal(fetched, 0, "nothing sent");
  // nothing else in main.js can touch the box
  assert.doesNotMatch(main.replace(/showFoundKey/g, ""), /browser-key/);
  assert.match(html, /<section id="browser-key"[^>]*hidden>/);
  // main.js takes this path before any code that saves, seals or claims, stops the search, and leaves the hit handler there
  const hit = main.slice(main.indexOf("onHit: async"));
  const gate = hit.indexOf("if (isBrowserMode())");
  assert.ok(gate > 0);
  for (const later of ["saveRecoveredKey(", "claimBegin(", "await runClaim("]) assert.ok(hit.indexOf(later) > gate, `${later} comes before the browser gate`);
  // the Search tab, where the box is, opens before it (after the key check)
  const tab = hit.indexOf('showTab("puzzle")');
  assert.ok(tab > hit.indexOf("if (!verified)") && tab < gate);
  const branch = hit.slice(gate, hit.indexOf("terminalLog(`HIT verified"));
  assert.ok(branch.includes("coordinator?.stop()") && branch.includes("return;"));
});

test("browser mode: no payout address is asked for, stored or shown; the desktop app still does", () => {
  assert.match(main, /if \(!isBrowserMode\(\)\) \{\s*\n\s*const pay = \$\("user-payout-address"\)/);
  assert.match(main, /if \(!isBrowserMode\(\)\) try \{\s*\n\s*if \(typed\)|if \(!isBrowserMode\(\)\) try \{\s*\n\s*if \(typed\) localStorage/);
  assert.match(main, /if \(!isBrowserMode\(\)\) try \{\s*\n\s*const savedPay = localStorage\.getItem\(PAYOUT_KEY\)/);
  // the field, its label and its help carry data-native-only, which hideNativeOnly hides in a browser and never in the app
  for (const m of [/<label[^>]*for="user-payout-address"[^>]*data-native-only/, /<div class="input-wrap" data-native-only>\s*<input id="user-payout-address"/, /<p id="payout-help"[^>]*data-native-only/])
    assert.match(html, m);
  const doc = fakeDoc([], 3, 0);
  hideNativeOnly(doc);
  assert.ok(doc.native.every((e) => e.hidden));
  assert.match(main, /if \(isBrowserMode\(\)\) hideNativeOnly\(\)/, "only in a browser");
  // desktop: the requirement and its storage are exactly as before (the else side of each guard is the old code)
  assert.match(main, /Enter your payout address first/);
  assert.equal(isBrowserMode({ puzzleboxApp: {} }), false);
});

test("browser mode: the search's line stays in the page, and takes no room while empty", () => {
  assert.doesNotMatch(html.match(/<p id="search-state"[^>]*>/)[0], /data-native-only|hidden/);
  const css = read("app/plum.css");
  assert.match(css, /#search-state:empty \{ margin: 0; \}/);
  assert.match(css, /\.pay-row:has\(> \.pay-note\[hidden\]\) ~ #search-state \{ min-height:/, "only beside no browser note (the app) does it keep a line");
});

test("the releases URL has one source: page links get it from RELEASES_URL", () => {
  assert.doesNotMatch(html.replace(/<section id="about-version"[\s\S]*?<\/section>/, ""), /<a (?![^>]*data-releases)[^>]*releases\/latest/);
  const links = [...html.matchAll(/<a [^>]*data-releases[^>]*>/g)];
  assert.ok(links.length >= 3);
  for (const l of links) assert.doesNotMatch(l[0], /https?:/);
});

test("browser mode: the native-only panels are hidden, the browser-only notes shown", () => {
  const doc = fakeDoc(NATIVE_ONLY_IDS, 2, 1);
  hideNativeOnly(doc);
  for (const el of doc.els.values()) assert.equal(el.hidden, true, el.id);
  for (const el of doc.native) assert.equal(el.hidden, true);
  for (const el of doc.browser) assert.equal(el.hidden, false);
  assert.match(main, /if \(isBrowserMode\(\)\) hideNativeOnly\(\)/);
  assert.match(main, /if \(!isBrowserMode\(\)\) claimLibsPreflight/);
  assert.match(main, /if \(!isBrowserMode\(\)\) wireAutoDrain/);
  assert.match(main, /if \(!isBrowserMode\(\)\) initClaimSetup/);
  // every id it names is in the page, so a rename cannot silently leave a panel showing
  for (const id of NATIVE_ONLY_IDS) assert.ok(html.includes(`id="${id}"`), `#${id} is not in app/index.html`);
});

test("browser mode: kangaroo puzzles are disabled in the picker and never the stored choice", () => {
  assert.match(read("app/src/puzzle-picker.js"), /isBrowserMode\(\) && PUZZLES\.get\(n\)\.method === "kangaroo"\) o\.disabled = true/);
  assert.match(read("app/src/config.js"), /isBrowserMode\(\) && PUZZLES\.get\(n\)\.method === "kangaroo"/);
});

test("desktop regression: with window.puzzleboxApp the local-server calls still happen", async () => {
  const seen = [];
  const fetchFn = (u, o) => { seen.push([u, o && o.method]); return Promise.resolve({ ok: true }); };
  const win = { puzzleboxApp: {} };
  assert.equal(isDesktopApp(win), true);
  assert.equal(isBrowserMode(win), false);
  await desktopFetch("/__puzzlebox_log", { method: "POST" }, { win, fetchFn });
  await desktopFetch("/__install.json", { cache: "no-store" }, { win, fetchFn });
  assert.deepEqual(seen, [["/__puzzlebox_log", "POST"], ["/__install.json", undefined]]);
  const doc = fakeDoc(["browser-nogpu", "browser-nogpu-text"]);
  doc.els.get("browser-nogpu").hidden = true;
  assert.equal(showNoWebGpu(doc, win), false);
  assert.equal(doc.els.get("browser-nogpu").hidden, true, "the browser message never shows in the app");
  assert.match(main, /desktopFetch\("\/__puzzlebox_log"/);
  assert.match(main, /desktopFetch\("\/__install\.json"/);
});

test("no WebGPU: the plain message shows in a browser, with a link to the desktop app", () => {
  const doc = fakeDoc(["browser-nogpu", "browser-nogpu-text"]);
  doc.els.get("browser-nogpu").hidden = true;
  assert.equal(showNoWebGpu(doc, {}), true);
  assert.equal(doc.els.get("browser-nogpu").hidden, false);
  assert.equal(doc.els.get("browser-nogpu-text").textContent, NO_WEBGPU_TEXT);
  assert.match(NO_WEBGPU_TEXT, /Use a recent Chrome or Edge, or get the desktop app/);
  assert.match(html, /<div id="browser-nogpu"[^>]*hidden>[\s\S]*data-releases/);
  const fail = main.slice(main.indexOf("const showInitFailure"), main.indexOf("// Fill in the machine half"));
  assert.match(fail, /showNoWebGpu\(document, window, \{ software: isSoftwareAdapterFailure\(e\) \}\)/);
});

test("software adapter: SwiftShader, llvmpipe and fallback adapters are not a GPU; real ones are", () => {
  assert.equal(isSoftwareAdapter({ vendor: "google", architecture: "swiftshader", device: "", description: "" }, false), true);
  assert.equal(isSoftwareAdapter({ vendor: "mesa", architecture: "", device: "llvmpipe (LLVM 15)", description: "" }), true);
  assert.equal(isSoftwareAdapter({ vendor: "x", description: "Google SwiftShader Device" }), true);
  assert.equal(isSoftwareAdapter({ vendor: "nvidia", architecture: "ada" }, true), true);
  assert.equal(isSoftwareAdapter(undefined, true), true);
  assert.equal(isSoftwareAdapter({ vendor: "nvidia", architecture: "ada lovelace", device: "", description: "NVIDIA GeForce RTX 4060" }, false), false);
  assert.equal(isSoftwareAdapter({ vendor: "amd", architecture: "rdna-3", description: "AMD Radeon RX 7800 XT" }), false);
  assert.equal(isSoftwareAdapter({ vendor: "intel", architecture: "gen-12lp", description: "Intel(R) UHD Graphics" }), false);
  assert.equal(isSoftwareAdapter(undefined), false);
});

test("software adapter: the Linux hint is added to the plain message for this case only", () => {
  const doc = fakeDoc(["browser-nogpu", "browser-nogpu-text"]);
  assert.equal(showNoWebGpu(doc, {}, { software: true }), true);
  const t = doc.els.get("browser-nogpu-text").textContent;
  assert.ok(t.startsWith(NO_WEBGPU_TEXT) && t.endsWith(NO_WEBGPU_SOFTWARE_HINT));
  assert.match(NO_WEBGPU_SOFTWARE_HINT, /chrome:\/\/flags, enable #enable-vulkan and #enable-unsafe-webgpu, relaunch, and check chrome:\/\/gpu shows WebGPU: Hardware accelerated\./);
  assert.equal(showNoWebGpu(doc, {}), true);
  assert.equal(doc.els.get("browser-nogpu-text").textContent, NO_WEBGPU_TEXT);
});

test("software adapter: initWebGPU rejects it in a browser, before any device, and not in the desktop app", async () => {
  const swift = () => {
    const calls = { device: 0 };
    return { calls, adapter: { isFallbackAdapter: false, info: { vendor: "google", architecture: "swiftshader", device: "", description: "" },
      requestDevice: async () => { calls.device++; throw new Error("stop here"); } } };
  };
  const keep = { navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), window: Object.getOwnPropertyDescriptor(globalThis, "window") };
  const set = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  const restore = () => { for (const k of ["navigator", "window"]) keep[k] ? Object.defineProperty(globalThis, k, keep[k]) : delete globalThis[k]; };
  try {
    let s = swift();
    set("navigator", { gpu: { requestAdapter: async () => s.adapter } }); set("window", {});
    await assert.rejects(initWebGPU(), (e) => isSoftwareAdapterFailure(e) && /software renderer/.test(e.message));
    assert.equal(s.calls.device, 0, "no device is requested from a software adapter");
    s = swift(); set("window", { puzzleboxApp: {} });
    await assert.rejects(initWebGPU(), (e) => !isSoftwareAdapterFailure(e));
    assert.equal(s.calls.device, 1, "the desktop app's behaviour is unchanged");
  } finally { restore(); }
});

test("browser mode: the payout note and the prize card have browser and desktop variants", () => {
  const note = html.match(/<div class="pay-note"([^>]*)>([\s\S]*?)<\/div>/);
  assert.ok(note && /data-browser-only/.test(note[1]) && /\bhidden\b/.test(note[1]), "payout note is browser-only");
  assert.match(note[2], /No payout address here/);
  assert.match(note[2], /never claims a prize[\s\S]*data-releases/);
  const card = html.slice(html.indexOf('<section id="disclosure">'), html.indexOf("<!-- What is already taken care of"));
  assert.match(card, /<h2 class="disc-title" data-browser-only hidden>If a key is found<\/h2>/);
  assert.match(card, /data-browser-only hidden><span>You get<\/span><strong>The key, shown once on this page<\/strong>/);
  assert.match(card, /data-browser-only hidden>Nothing is signed or sent from this page\. Copy the key and claim with the desktop app\./);
  assert.match(card, /<h2 class="disc-title" data-native-only>Where the prize goes<\/h2>/);
  assert.match(card, /<div class="disc-row" data-native-only><span>You get<\/span><strong data-practice=/);
  assert.match(card, /<p class="disc-fine" data-native-only data-practice=/);
});
