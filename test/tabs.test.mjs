// The header tabs (app/src/tabs.js): a newly opened tab starts at its top, while the first load and reopening the
// current tab leave the scroll where it is. The dot of a running or paused search, one left edge for every tab. And two looks: links are saffron, a switched-off device is muted, not faded.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const css = fs.readFileSync(path.join(import.meta.dirname, "..", "app/plum.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// a small fake page that records tab changes and scrolls in the order they happen; tabs.js starts at import, so each
// test imports its own copy
let copy = 0;
const load = async (hash = "") => {
  const log = [], on = {};
  const els = new Map();
  const el = () => ({ attrs: {}, hidden: false, textContent: "Search", setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
    toggleAttribute(k, on) { if (on) this.attrs[k] ??= ""; else delete this.attrs[k]; }, addEventListener() {}, focus() {} });
  const list = el();
  globalThis.document = {
    querySelector: () => list,
    getElementById: (id) => {
      if (!/^(tab|panel)-/.test(id)) return null;
      if (!els.has(id)) els.set(id, el());
      return els.get(id);
    },
  };
  globalThis.location = { hash };
  globalThis.history = { replaceState: (s, t, url) => { location.hash = url; } };
  globalThis.addEventListener = (type, fn) => { on[type] = fn; };
  globalThis.window = {
    dispatchEvent: (e) => { if (e.type === "tabchange") log.push(`tabchange ${e.detail.tab}`); },
    scrollTo: (x, y) => log.push(`scroll ${x},${y}`),
  };
  const tabs = await import(`../app/src/tabs.js?copy=${++copy}`);
  // what the tray does: set the hash
  const openHash = (h) => { location.hash = h; on.hashchange(); };
  return { tabs, log, openHash, tab: (name) => globalThis.document.getElementById(`tab-${name}`) };
};

test("tabs: the first load does not scroll, so a reload keeps its place", async () => {
  const { tabs, log } = await load("#options");
  assert.strictEqual(tabs.currentTab(), "options");
  assert.deepStrictEqual(log, ["tabchange options"]);
  tabs.showTab("about");
  assert.deepStrictEqual(log.slice(1), ["tabchange about", "scroll 0,0"], "the next switch does");
});

test("tabs: switching opens the new tab at the top, after tabchange", async () => {
  const { tabs, log, openHash } = await load();
  log.length = 0;
  tabs.showTab("vanity", { focus: true });
  openHash("#achievements");
  assert.deepStrictEqual(log, ["tabchange vanity", "scroll 0,0", "tabchange achievements", "scroll 0,0"]);
});

test("tabs: reopening the current tab does not move it", async () => {
  const { tabs, log, openHash } = await load();
  tabs.showTab("vanity");
  log.length = 0;
  tabs.showTab("vanity");
  openHash("#vanity");
  assert.deepStrictEqual(log, []);
  openHash("#puzzle");
  assert.deepStrictEqual(log, ["tabchange puzzle", "scroll 0,0"]);
});

test("tabs: an unknown hash opens the Search tab, at the top when coming from another", async () => {
  const { tabs, log, openHash } = await load("#nowhere");
  assert.strictEqual(tabs.currentTab(), "puzzle");
  assert.deepStrictEqual(log, ["tabchange puzzle"]);
  tabs.showTab("about");
  log.length = 0;
  openHash("#nowhere");
  assert.deepStrictEqual(log, ["tabchange puzzle", "scroll 0,0"]);
});

test("styles: a link with no colour of its own is saffron", () => {
  assert.match(css, /(^|\})\s*a\s*\{[^}]*color:\s*var\(--accent\)/);
});

test("styles: a switched-off device is muted, not faded", () => {
  const off = [...css.matchAll(/([^{}]*\.gpu-row\.is-off[^{}]*)\{([^}]*)\}/g)];
  for (const [, sel, body] of off) assert.doesNotMatch(body, /opacity/, sel.trim());
  for (const part of [".gpu-name", ".gpu-rate"]) {
    assert.ok(off.some(([, sel, body]) => sel.includes(`.is-off ${part}`) && /color:\s*var\(--muted\)/.test(body)), `${part} is muted`);
  }
});

test("tabs: the dot of a running search, and of a paused one", async () => {
  const { tabs, tab } = await load();
  const t = tab("puzzle");
  tabs.markRunning("puzzle", true);
  assert.deepStrictEqual([t.attrs["data-running"], t.attrs["aria-label"]], ["", "Search, search running"]);
  tabs.markRunning("puzzle", true, { paused: true });
  assert.deepStrictEqual([t.attrs["data-running"], t.attrs["aria-label"]], ["paused", "Search, search paused"]);
  tabs.markRunning("puzzle", true);   // the pause ends: the dot goes green again
  assert.deepStrictEqual([t.attrs["data-running"], t.attrs["aria-label"]], ["", "Search, search running"]);
  tabs.markRunning("puzzle", false, { paused: true });
  assert.ok(!("data-running" in t.attrs) && !("aria-label" in t.attrs));
  assert.doesNotMatch(fs.readFileSync(path.join(import.meta.dirname, "..", "app/src/tabs.js"), "utf8"), /MutationObserver/);
  assert.match(css, /\.tab\[data-running="paused"\]::before\s*\{\s*background:\s*var\(--accent\)/);
});

test("styles: one left edge for every tab and the header, with room kept for the scrollbar", () => {
  assert.match(css, /html\s*\{\s*scrollbar-gutter:\s*stable/);
  for (const sel of ["#panel-vanity \\.vbody", "\\.opts", "\\.about"]) assert.match(css, new RegExp(`(^|\\})\\s*${sel}\\s*\\{\\s*max-width:\\s*1240px`), sel);
  assert.match(css, /@media \(min-width: 1241px\)\s*\{\s*\.topbar\s*\{\s*padding-left:\s*max\(20px, calc\(\(100% - 1200px\) \/ 2\)\)/);
  const columns = [...css.matchAll(/\.ach-grid[^{}]*\{([^}]*)\}/g)].map((m) => /grid-template-columns:\s*([^;}]+)/.exec(m[1])?.[1].trim()).filter(Boolean);
  assert.ok(columns.length);
  for (const c of columns) assert.equal(c, "1fr", "achievements stay one per row");
});

test("styles: the cards of a column stack without overlapping, and a narrow Devices card gives the name its own line", () => {
  assert.match(css, /\.live-col\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*24px/);
  assert.match(css, /\.live-col > \.live-card\s*\{\s*height:\s*auto;\s*flex:\s*1 0 auto/);
  assert.doesNotMatch(css, /\.live-col > \.live-card\s*\{\s*height:\s*100%/);
  assert.match(css, /\.live-devices\s*\{\s*container:\s*devices \/ inline-size/);
  assert.match(css, /@container devices \(max-width: 640px\)\s*\{[\s\S]*?\.gpu-name\s*\{\s*grid-column:\s*2 \/ -1/);
  // the long "checked" number gets the room it needs, and the load menu gives way first
  assert.match(css, /@container devices \(max-width: 640px\)\s*\{[\s\S]*?grid-template-columns:\s*18px minmax\(min-content, 1fr\) auto minmax\(118px, 136px\)/);
  assert.match(css, /\.gpu-duty\s*\{\s*grid-column:\s*4;\s*grid-row:\s*2;\s*width:\s*100%;\s*padding:\s*0 4px 0 8px;\s*font-size:\s*13px/);
  assert.match(css, /@container devices \(max-width: 440px\)\s*\{[\s\S]*?\.gpu-duty\s*\{\s*grid-row:\s*3;\s*\}/);
});

test("fonts: every exponent digit comes from one font", () => {
  // Bricolage Grotesque has ¹ ² ³ and none of the other exponent digits: all of them are left to the fallback
  const style = fs.readFileSync(path.join(import.meta.dirname, "..", "app/style.css"), "utf8");
  const face = style.match(/@font-face\s*\{[^}]*bricolage-grotesque-latin\.woff2[^}]*\}/)[0];
  assert.match(face, /unicode-range:\s*U\+0000-00B1, U\+00B4-00B8, U\+00BA-00FF, /);
});
