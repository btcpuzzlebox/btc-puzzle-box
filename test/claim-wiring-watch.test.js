'use strict';
// Static checks on how the page wires the claim watch (the logic itself is tested in claim-watch.test.mjs).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const SRC = path.join(__dirname, '..', 'app', 'src');
const main = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');

test('the watch follows the inputs the claim actually spent, not the snapshot', () => {
  assert.match(main, /outpoints: claimUtxos\.map\(/);
  assert.doesNotMatch(main, /outpoints: utxos\.map\(/, 'must not use the snapshot list');
});

test('the watch starts only for a submitted claim, not for a queued (offline) one', () => {
  assert.match(main, /if \(!queued && variants && variants\.standard\) \{\s*try \{\s*startClaimWatch\(/);
});

test('claim status is shown in its own panel, never in the key banner', () => {
  assert.match(html, /<div id="claim-status"[^>]*aria-live="polite"/);
  const fn = main.slice(main.indexOf('const setClaimStatus'), main.indexOf('let claimWatch'));
  assert.doesNotMatch(fn, /result-banner/);
  assert.match(fn, /\$\("claim-status"\)/);
});

test('the claim status sits directly under the found key\'s box, and the watch never writes into it', () => {
  assert.match(html, /<section id="found-key"(?:(?!<\/section>)[\s\S])*<\/section>\s*(<!--(?:(?!-->)[\s\S])*-->\s*)?<div id="claim-status"/);
  assert.doesNotMatch(main.slice(main.indexOf('// ---- claim status panel'), main.indexOf('const runClaim')), /foundKey|fkey|found-key/);
});

test('the watch and its status never reference the private key or a signed transaction', () => {
  const block = main.slice(main.indexOf('// ---- claim status panel'), main.indexOf('const runClaim'));
  assert.doesNotMatch(block, /privHex|\bpriv\b|\.hex\b/, 'the watch block must not touch the key or the hex');
  const call = main.slice(main.indexOf('startClaimWatch({'), main.indexOf('startClaimWatch({') + 260);
  assert.doesNotMatch(call, /hex|priv/);
});

test('a critical event cannot be overwritten by a later informational one', () => {
  assert.match(main, /claimStatusLevelRank\(e\.level\) >= claimStatusLevelRank\(lastClaimLevel\)/);
});

test('a previous watch is resumed on start (read-only, nothing re-submitted)', () => {
  assert.match(main, /if \(w\.resume\(\)\) claimWatch = w;/);
});

test('the "libraries not vendored" notice goes to the status panel; only hard errors may use the key banner', () => {
  const pre = main.slice(main.indexOf('claimLibsPreflight().then'), main.indexOf('claimLibsPreflight().then') + 1800);
  const cdn = pre.slice(pre.indexOf('r.mode === "cdn"'), pre.indexOf('} else {', pre.indexOf('r.mode === "cdn"')));
  assert.doesNotMatch(cdn, /setBanner/, 'informational notice must not use #result-banner');
  assert.match(cdn, /setClaimStatus\(/);
  const broken = pre.slice(pre.indexOf('} else {', pre.indexOf('r.mode === "cdn"')));
  assert.match(broken, /setBanner\(`Claim libraries problem/, 'a broken setup is a hard error');
});

test('claim events are logged in the machine-readable form the tray app parses', () => {
  assert.match(main, /terminalLog\(`CLAIM \$\{e\.level \|\| "info"\} \$\{e\.kind\} \$\{e\.message\}`\)/);
  assert.equal((main.match(/createClaimWatch\(\{/g) || []).length, 2, 'live and resumed watches share one handler');
  assert.equal((main.match(/onEvent: onClaimEvent/g) || []).length, 2);
});
