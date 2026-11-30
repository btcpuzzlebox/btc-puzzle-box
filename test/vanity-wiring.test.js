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
test('the busy note stops the puzzle search with the Puzzle tab\'s own Stop, then waits for the GPU', () => {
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
test('the Puzzle tab carries the chosen puzzle\'s name (set by puzzle-picker.js), not a separate label by the app name', () => {
  assert.match(idx, /id="tab-puzzle"[^>]*><span id="brand-puzzle">Puzzle 71<\/span><\/button>/);
  assert.equal((idx.match(/id="brand-puzzle"/g) || []).length, 1);
  assert.match(R('app', 'src', 'puzzle-picker.js'), /setText\("brand-puzzle", `Puzzle \$\{n\}`\)/);
});
