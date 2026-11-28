'use strict';
// Static checks on the vanity page and its connection to the app (the logic is tested in vanity-pattern / vanity-main).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const R = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const page = R('app', 'vanity.html'), js = R('app', 'src', 'vanity.js'), main = R('electron', 'main.js'), pre = R('electron', 'preload.js'), idx = R('app', 'index.html'), pjs = R('app', 'src', 'main.js');

test('every element id the page script uses exists in vanity.html', () => {
  const ids = new Set([...js.matchAll(/\$\("([a-z-]+)"\)/g)].map((m) => m[1]));
  for (const id of ids) assert.ok(page.includes(`id="${id}"`), `missing #${id}`);
});
test('the page never writes data into innerHTML (keys and addresses are untrusted text)', () => {
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});
test('no network, no analytics, no external scripts on the vanity page', () => {
  assert.doesNotMatch(page, /https?:\/\//);
  assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
});
test('Stop and Start are disabled while a search is in flight, and inputs lock', () => {
  assert.match(js, /\$\("start"\)\.disabled = !\(state\.ready && state\.phase === "idle" && state\.plan && !state\.puzzleBusy\)/);
  assert.match(js, /for \(const id of \["prefix", "suffix", "want", "type-p2pkh", "type-p2wpkh"\]\) \$\(id\)\.disabled = running/);
  assert.match(js, /\$\("ignore-case"\)\.disabled = running \|\|/);
});
test('the app opens the vanity page in its OWN window and never navigates the puzzle page', () => {
  assert.match(main, /url === `\$\{web\.origin\}\/vanity\.html`\) openVanityWindow\(\)/);
  assert.match(main, /vanityWin = new BrowserWindow/);
  assert.match(main, /label: 'Vanity address search…'/);
  assert.doesNotMatch(main, /win\.loadURL\([^)]*vanity/);
});
test('only the vanity page is trusted for vanity IPC, and it needs the preload bridge', () => {
  assert.match(main, /isTrustedUrl: \(u\) => u\.startsWith\(`\$\{web\.origin\}\/vanity\.html`\)/);
  for (const ch of ['vanity:info', 'vanity:start', 'vanity:stop', 'vanity:list', 'vanity:open-folder']) assert.ok(pre.includes(`'${ch}'`), ch);
});
test('closing the vanity window ends a running vanity search', () => {
  assert.match(main, /w\.on\('closed', \(\) => \{ if \(native\.engine && native\.engine\.kind === 'vanity'\) native\.engine\.stopSearch\(\)/);
});
test('the puzzle page shows the link only with the native engine', () => {
  assert.match(idx, /id="vanity-link"[^>]*hidden/);
  assert.match(pjs, /if \(NATIVE_ENGINE\) \{ const l = document\.getElementById\("vanity-link"\)/);
});

test('the address type reaches the main process (and only as one of two values)', () => {
  assert.match(page, /id="type-p2pkh"[^>]*checked/); assert.match(page, /id="type-p2wpkh"/);
  assert.match(pre, /type: o\.type === 'p2wpkh' \? 'p2wpkh' : 'p2pkh'/);
  assert.match(js, /ignoreCase: type === "p2pkh" && \$\("ignore-case"\)\.checked/);
});
