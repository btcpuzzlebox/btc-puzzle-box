// The header tabs (app/src/tabs.js): a newly opened tab starts at its top, while the first load and reopening the
// current tab leave the scroll where it is. And two looks: links are saffron, a switched-off device is muted, not faded.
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
  const el = () => ({ attrs: {}, hidden: false, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, focus() {} });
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
  return { tabs, log, openHash };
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
