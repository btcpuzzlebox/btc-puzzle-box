'use strict';
// Static checks on the Vanity tab and its connection to the app (the logic is tested in vanity-pattern / vanity-main).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const R = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const idx = R('app', 'index.html'), js = R('app', 'src', 'vanity.js'), tabs = R('app', 'src', 'tabs.js'), main = R('electron', 'main.js'), pre = R('electron', 'preload.js');
const panel = (name) => { const m = idx.match(new RegExp(`<div id="panel-${name}"[\\s\\S]*?(?=\\n<div id="panel-|\\n</main>)`)); assert.ok(m, `panel-${name}`); return m[0]; };

test('every element id the vanity script uses exists in the Vanity tab', () => {
  const v = panel('vanity');
  const ids = new Set([...js.matchAll(/\$\("([a-z-]+)"\)/g)].map((m) => m[1]));
  for (const id of ids) assert.ok(v.includes(`id="${id}"`), `missing #${id}`);
});
test('the vanity script never writes data into innerHTML (keys and addresses are untrusted text)', () => {
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});
test('no network, no analytics, no external links in the Vanity tab or its script', () => {
  assert.doesNotMatch(panel('vanity'), /https?:\/\//);
  assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
});
test('Stop and Start are disabled while a search is in flight, and inputs lock', () => {
  assert.match(js, /\$\("start"\)\.disabled = !\(state\.ready && state\.phase === "idle" && state\.plan && !state\.puzzleBusy\)/);
  assert.match(js, /for \(const id of \["prefix", "suffix", "want", "type-p2pkh", "type-p2wpkh"\]\) \$\(id\)\.disabled = running/);
  assert.match(js, /\$\("ignore-case"\)\.disabled = running \|\|/);
});
test('one button under the pattern, then the message, Live, Estimate and the found addresses', () => {
  const v = panel('vanity');
  const order = ['id="want-title"', 'id="start"', 'id="stop"', 'id="message"', 'id="progress"', 'id="estimate"', 'id="found-title"'].map((s) => v.indexOf(s));
  assert.ok(order.every((at, i) => at >= 0 && (!i || at > order[i - 1])), String(order));
  assert.match(v, /id="stop"[^>]*hidden/);
});

test('the Stop button is saffron', () => {
  assert.match(R('app', 'plum.css'), /\.v-actions \.btn-secondary:not\(:disabled\) \{[^}]*background: var\(--accent\)/);
});

test('Start and Stop take turns in one place, focus stays on it, and the estimate gives way to the live figures', async () => {
  const listeners = {}, els = {};
  const doc = { readyState: 'loading', addEventListener() {}, querySelector: () => null, createElement: () => ({}), body: {} };
  doc.activeElement = doc.body;
  const el = (id) => els[id] || (els[id] = {
    id, hidden: id === 'stop' || id === 'progress', value: '', checked: false, textContent: '', style: {}, handlers: {}, off: false,
    classList: { toggle() {} }, closest() { return this; }, setAttribute() {}, removeAttribute() {}, toggleAttribute() {}, addEventListener(t, f) { this.handlers[t] = f; },
    get disabled() { return this.off; }, set disabled(v) { this.off = v; if (v && doc.activeElement === this) doc.activeElement = doc.body; },   // as a browser may
    focus(o) { doc.activeElement = this; this.focusedWith = o; },
  });
  doc.getElementById = el;
  const api = {
    on: (f) => { listeners.event = f; }, list: async () => [], info: async () => ({ gpu: 'GPU', puzzleRunning: false }),
    start: async () => ({ prefix: 'Bit', suffix: '' }), stop: async () => {},
  };
  const keep = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem() {} }, configurable: true });
  Object.assign(globalThis, { document: doc, window: { puzzleboxVanity: api }, addEventListener() {} });
  try {
    el('prefix').value = 'Bit'; el('want').value = '1';
    await import('../app/src/vanity.js');
    await new Promise((r) => setImmediate(r));
    const start = el('start'), stop = el('stop'), stopped = () => listeners.event({ ev: 'stopped', kind: 'vanity', reason: 'stop', found: 0, total: '100' });
    assert.deepEqual([start.hidden, stop.hidden, start.disabled, doc.activeElement === doc.body], [false, true, false, true]);
    start.focus(); await start.handlers.click();
    assert.deepEqual([start.hidden, stop.hidden, el('progress').hidden, el('estimate').hidden], [true, false, false, true]);
    assert.equal(doc.activeElement, stop, 'focus follows to Stop');
    assert.deepEqual(stop.focusedWith, { preventScroll: true }, 'the page does not jump to the button');
    listeners.event({ ev: 'progress', kind: 'vanity', total: '100', rate: 1, found: 0 });
    await stop.handlers.click(); stopped();
    assert.deepEqual([start.hidden, stop.hidden, el('progress').hidden, el('estimate').hidden], [false, true, false, false]);
    assert.equal(doc.activeElement, start, 'and back to Start');
    // focus that was elsewhere is left there
    const other = el('open-folder'); other.focus();
    await start.handlers.click(); assert.equal(doc.activeElement, other);
    stopped(); assert.equal(doc.activeElement, other);
    // also when it was on Stop and moved elsewhere while the search was ending
    await start.handlers.click(); stop.focus(); await stop.handlers.click(); other.focus(); stopped();
    assert.equal(doc.activeElement, other);
    // a new search says nothing of the last one's chance
    el('p-luck').textContent = 'Chance of having found at least one by now: 12%.';
    await start.handlers.click(); assert.equal(el('p-luck').textContent, ''); stopped();
    // the two share one place: a double-click's second click and a held Enter do nothing there
    let starts = 0, stops = 0;
    api.start = async () => { starts++; return { prefix: 'Bit', suffix: '' }; }; api.stop = async () => { stops++; };
    await start.handlers.click({ detail: 1 }); await stop.handlers.click({ detail: 2 });
    assert.deepEqual([starts, stops, stop.hidden], [1, 0, false], 'Start, then not Stop');
    await stop.handlers.click({ detail: 0 }); stopped();   // button.click() from code
    assert.equal(stops, 1);
    await start.handlers.click({ detail: 1 }); await stop.handlers.click({ detail: 1 }); stopped();
    await start.handlers.click({ detail: 2 });
    assert.deepEqual([starts, stops, start.hidden], [2, 2, false], 'Stop, then not Start');
    for (const b of [start, stop]) {
      let prevented = 0;
      for (const repeat of [false, true]) b.handlers.keydown({ repeat, preventDefault: () => prevented++ });
      assert.equal(prevented, 1, 'only a repeated key is dropped');
    }
  } finally {
    listeners.event?.({ ev: 'stopped', kind: 'vanity', reason: 'stop', found: 0 });   // ends the panel's timer after a failure too
    delete globalThis.document; delete globalThis.window; delete globalThis.addEventListener;
    if (keep) Object.defineProperty(globalThis, 'localStorage', keep); else delete globalThis.localStorage;
  }
});

test('Puzzle, Vanity, Options and About are tabs of the one window, each with its panel; both scripts load', () => {
  for (const t of ['puzzle', 'vanity', 'options', 'about']) {
    assert.match(idx, new RegExp(`id="tab-${t}" aria-controls="panel-${t}"`));
    assert.match(idx, new RegExp(`<div id="panel-${t}" class="tab-panel" role="tabpanel" aria-labelledby="tab-${t}"`));
  }
  assert.match(idx, /role="tablist"/);
  assert.match(idx, /src="src\/tabs\.js"/); assert.match(idx, /src="src\/vanity\.js"/);
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'app', 'vanity.html')), 'no separate vanity page');
});
test('the tray opens the Vanity tab in the main window; there is no second window and the page is never reloaded for it', () => {
  assert.match(main, /label: 'Vanity address search…', click: \(\) => showVanityTab\(\)/);
  assert.match(main, /executeJavaScript\('location\.hash = "#vanity"'\)/);
  assert.doesNotMatch(main, /vanityWin|openVanityWindow/);
  assert.doesNotMatch(main, /win\.loadURL\([^)]*vanity/);
  assert.match(tabs, /addEventListener\("hashchange"/);
});
test('vanity IPC goes to and is trusted from the main window, through the preload bridge', () => {
  assert.match(main, /getVanityWebContents: \(\) => \(win && !win\.isDestroyed\(\) \? win\.webContents : null\)/);
  for (const ch of ['vanity:info', 'vanity:start', 'vanity:stop', 'vanity:list', 'vanity:open-folder']) assert.ok(pre.includes(`'${ch}'`), ch);
});
test('the busy note stops the puzzle search with the Search tab\'s own Stop, then waits for the GPU', () => {
  assert.match(panel('vanity'), /id="busy-puzzle"[\s\S]*id="stop-puzzle"[^>]*>Stop puzzle search</);
  assert.match(js, /\$\("stop-puzzle"\)\.addEventListener\("click", stopPuzzle\)/);
  assert.match(js, /document\.getElementById\("stop-search"\)/);
  assert.match(js, /if \(puzzleStop && !puzzleStop\.disabled\) puzzleStop\.click\(\)/);
  assert.match(js, /addEventListener\("tabchange", \(e\) => \{ if \(e\.detail && e\.detail\.tab === "vanity"\) refreshBusy\(\)/);
});

test('the address type reaches the main process (and only as one of two values)', () => {
  const v = panel('vanity');
  assert.match(v, /id="type-p2pkh"[^>]*checked/); assert.match(v, /id="type-p2wpkh"/);
  assert.match(pre, /type: o\.type === 'p2wpkh' \? 'p2wpkh' : 'p2pkh'/);
  assert.match(js, /ignoreCase: type === "p2pkh" && \$\("ignore-case"\)\.checked/);
});
test('the first tab has a fixed name, Search (the chosen puzzle is named inside the tab, not on it)', () => {
  assert.match(idx, /id="tab-puzzle"[^>]*>Search<\/button>/);
  assert.doesNotMatch(idx, /id="brand-puzzle"/);
  assert.doesNotMatch(R('app', 'src', 'puzzle-picker.js'), /brand-puzzle/);
});
