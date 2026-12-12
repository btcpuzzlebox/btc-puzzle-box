'use strict';
// Claims in progress, wired into the app (4.22.0): the main process keeps the record and guards it; the page runs it
// with the payout address of the search and reports back. Read from the sources, like the other wiring tests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const main = read('electron/main.js'), pre = read('electron/preload.js'), page = read('app/src/main.js');

test('main: every claim channel checks its sender, and the preload exposes exactly those', () => {
  const chans = ['claim:ready', 'claim:list', 'claim:begin', 'claim:update', 'claim:accepted', 'claim:failed', 'claim:dismiss', 'claim:save-file'];
  assert.match(main, /const handle = \(ch, fn\) => ipcMain\.handle\(ch, async \(e, \.\.\.a\) => \{ if \(!trusted\(e\)\) throw new Error\('untrusted sender'\)/);
  for (const ch of chans) { assert.ok(main.includes(`handle('${ch}'`), ch); assert.ok(pre.includes(`'${ch}'`), ch); }
  // the page names the puzzle; the target address comes from the main process's own table, the payout is validated
  const b = main.slice(main.indexOf("handle('claim:begin'"), main.indexOf("handle('claim:update'"));
  assert.match(b, /isValidBitcoinAddress\(payout\)/); assert.match(b, /await puzzleAddress\(o\.puzzle\)/);
});

test('main: nothing cuts a claim in progress short', () => {
  assert.match(main, /const relaunch = \(\) => \{\s*if \(claims && claims\.busy\(\)\)/, 'relaunch waits');
  assert.match(main, /if \(relaunchPending && !claims\.busy\(\)\) \{ relaunchPending = false; relaunch\(\)/, 'and happens once accepted');
  assert.match(main, /if \(claims && claims\.busy\(\)\) throw new Error\('A prize claim is in progress/, 'no claim key restore');
  // a claim in progress always keeps the computer awake, also on battery (only the search lets go there)
  assert.match(main, /const wantBlock = \(searching && cfg\.keepAwake && !batteryPause\(\)\) \|\| claimBusy;/, 'kept awake');
  const q = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf("app.on('window-all-closed'"));
  assert.match(q, /Keep running', 'Quit anyway'/); assert.match(q, /Go back', 'Really quit'/); assert.match(q, /second !== 1\) \{ e\.preventDefault\(\)/);
  assert.match(main, /powerMonitor\.on\('resume', \(\) => claims\.tick\(\)\)/, 'after sleep');
  assert.match(main, /\n  startClaims\(\);[^\n]*\n\s*if \(useNative\) await startNativeEngine\(\)/, 'in every engine mode, before the engine');
  assert.match(main, /preload: path\.join\(__dirname, 'preload\.js'\),/, 'the preload is always there');
  // the claim bridge in every mode; the native and vanity bridges only with the native engine
  assert.match(pre, /^contextBridge\.exposeInMainWorld\('puzzleboxClaims'/m);
  assert.match(pre, /^if \(native\) contextBridge\.exposeInMainWorld\('puzzleboxNative'/m);
  assert.match(pre, /^if \(native\) contextBridge\.exposeInMainWorld\('puzzleboxVanity'/m);
  assert.match(page, /window\.puzzleboxClaims && typeof window\.puzzleboxClaims\.claimBegin === "function"/);
  assert.match(main, /!\(claims && claims\.busy\(\)\)\) \{ q\.set\('autostart'/, 'no autostart over a claim');
  assert.match(main, /d && d\.isMainFrame && !d\.isSameDocument\) pageGone\(\)/, 'the vanity tab (hash) is not a reload');
});

test('page: a key found goes through the record, with the payout address of the search', () => {
  const h = page.slice(page.indexOf('onHit: async ({ priv, addr, verified })'), page.indexOf('onDeviceLost:'));
  assert.ok(!/user-payout-address/.test(h), 'the payout field is not read at hit time');
  assert.match(h, /claimApi\.claimBegin\(\{ priv: hex, puzzle: PUZZLE_NUMBER, payout: searchPayout, verified: true \}\)/);
  assert.ok(h.indexOf('claimBegin') < h.indexOf('runRecordClaim(record)'));
  assert.match(h, /userPayoutAddress: searchPayout/);
  assert.match(page, /rangeStart, rangeEnd, targetAddress, puzzle: PUZZLE_NUMBER, payout: searchPayout,/);
});

test('page: the signed transaction is kept before it is submitted; every outcome is reported', () => {
  assert.match(page, /report \? \{ onBuilt: \(std\) => report\.signed\(std, claimUtxos\), onShieldBuilt: \(sh\) => report\.shieldBuilt\(sh\) \} : \{\}/);
  assert.match(page, /if \(tier1\.ok\) await report\.accepted\(tier1\);\s*else await report\.failed\(/);
  assert.match(page, /if \(report\) await report\.failed\(`claim pipeline: /);
  assert.match(page, /puzzle: record \? record\.puzzle : PUZZLE_NUMBER/);
  assert.match(page, /if \(record\.state === "signed" && record\.signed && record\.attempts < 3\) return resubmitSigned\(record\);\s*if \(record\.state === "signed"\) record = await claimApi\.claimUpdate\(record\.id, \{ rebuild: true \}\)/);
  // storing the signed transaction must succeed before anything is submitted (not swallowed)
  assert.match(page, /signed: \(std, utxos\) => \{ standardTxid = std\.txid; return shown\(claimApi\.claimUpdate\(/);
  // no modal dialog over a claim in progress: it would block the page and every retry
  assert.match(page, /if \(!report\) try \{\s*alert\(/);
  assert.match(page, /claimApi\.claimReady\(\)/);
  assert.ok(page.indexOf('claimApi.claimReady()') < page.indexOf('await window.puzzleboxNative.info()'), 'ready before the engine check: a claim needs no GPU');
});

test('a pool that already has the transaction counts as accepted (shared by the page and the queue)', async () => {
  const { ALREADY_RE, submitHexToPools } = await import('../app/src/claim-queue.js');
  for (const t of ['Shield RPC error -27: transaction already in block chain', 'Shield RPC error -26: txn-already-in-mempool', 'txn-already-known', 'Slipstream submit: already have transaction'])
    assert.ok(ALREADY_RE.test(t), t);
  for (const t of ['Shield RPC error -26: min relay fee not met', 'timeout', 'HTTP 503']) assert.ok(!ALREADY_RE.test(t), t);
  const T = 'cd'.repeat(32), boom = (m) => async () => { throw new Error(m); };
  const a = await submitHexToPools('0200', { txid: T, submitShield: boom('Shield RPC error -26: txn-already-in-mempool'), submitSlipstream: boom('HTTP 503') });
  assert.equal(a.ok, true); assert.deepEqual(a.shield, { ok: true, txid: T, already: true }); assert.equal(a.slipstream.ok, false);
  const b = await submitHexToPools('0200', { txid: T, submitShield: boom('fee too low'), submitSlipstream: boom('timeout') });
  assert.equal(b.ok, false); assert.equal(b.error, 'shield: fee too low; slipstream: timeout');
  const c = await submitHexToPools('0200', { txid: T, submitShield: boom('x'), submitSlipstream: async () => ({ txid: 'ef'.repeat(32) }) });
  assert.equal(c.ok, true); assert.equal(c.txid, 'ef'.repeat(32));
  assert.match(page, /await submitHexToPools\(record\.signed\.standardHex, \{ txid: record\.signed\.txid \}\)/);
});

test('on screen it is "key found", never "hit" or "solved" (CONTEXT.md)', () => {
  const shown = [...page.matchAll(/(?:setBanner|alert)\(\s*`([^`]*)`/g)].map((m) => m[1]);
  assert.ok(shown.length > 5);
  for (const t of shown) { assert.ok(!/\bHIT\b/.test(t), t); assert.ok(!/puzzle solved/i.test(t), t); }
  assert.match(main, /label: 'Stop retrying the prize claim…', click: giveUpClaims/);
});

test('electron baseline: locked-down windows, navigation by real origin, no raw ipcRenderer in the page', () => {
  assert.match(main, /contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false/);
  assert.match(main, /title: 'chrome:\/\/gpu',\s*webPreferences: \{ contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true \}/);
  const m = main.match(/const sameOrigin = (\(u\) => \{.*\});/);
  const sameOrigin = new Function('web', `return ${m[1]};`)({ origin: 'http://127.0.0.1:4001' });
  assert.ok(sameOrigin('http://127.0.0.1:4001/?console=1'));
  for (const u of ['http://127.0.0.1:4001@evil.example/', 'http://127.0.0.1:40017/', 'https://127.0.0.1:4001/', 'javascript:alert(1)', 'not a url'])
    assert.equal(sameOrigin(u), false, u);
  assert.match(main, /'will-navigate', \(e, url\) => \{ if \(!sameOrigin\(url\)\)/);
  assert.ok(!/exposeInMainWorld\([^)]*ipcRenderer\s*[,)]/.test(pre) && !/:\s*ipcRenderer\s*[,}]/.test(pre), 'ipcRenderer itself is never exposed');
});

test('claim file: written by the main process when a claim is signed, moved when accepted, saved from the panel and the tray', () => {
  assert.match(main, /createClaimFiles\(\{ dir: path\.join\(app\.getPath\('userData'\), 'claim-files'\)/);
  assert.match(main, /onSigned: \(r\) => claimFiles\.writeAuto\(r\), onAccepted: \(rec\) => claimFiles\.retire\(rec\.id\)/);
  assert.match(main, /handle\('claim:save-file', \(id\) => saveClaimFile\(String\(id\)\)\)/);
  assert.match(main, /`Save claim file \(puzzle #\$\{r\.puzzle\}\)…`/);
  assert.match(main, /dialog\.showErrorBox\('BTC Puzzle Box: claim file'/);
  assert.match(pre, /claimSaveFile: \(id\) => ipcRenderer\.invoke\('claim:save-file', String\(id\)\)/);
  const tray = main.slice(main.indexOf("'Stop retrying the prize claim…'"));
  assert.ok(tray.indexOf('Save claim file (puzzle #') > 0 && tray.indexOf('Save claim file (puzzle #') < tray.indexOf("'Open data folder'"));
  // the page keeps the Shield variant before it submits, and sends the fee; the panel never writes to the claim status
  assert.match(page, /onShieldBuilt: \(sh\) => report\.shieldBuilt\(sh\)/);
  assert.match(page, /fee: Number\(std\.fee\), feeRateSatPerVb: Number\(std\.feeRateSatPerVb\)/);
  assert.match(page, /shield: \{ hex: sh\.hex, txid: sh\.txid, standardTxid, userAmount: Number\(sh\.userAmount\), shieldFee: Number\(sh\.shieldFee\) \}/);
  assert.match(page, /claimFilePanel\.refresh\(\)/);
  const panel = read('app/src/claim-file-panel.js');
  assert.ok(!/claim-status/.test(panel), 'no claim status');
  assert.ok(!/innerHTML/.test(panel), 'no innerHTML');
  const html = read('app/index.html');
  assert.match(html, /<div id="cfile" class="cfile" hidden data-native-only>/);
  assert.match(html, /id="cfile-qr"[^>]*alt="QR code of the signed standard claim transaction"/);
  assert.match(html, /<span id="cfile-msg" class="ckey-tools-msg" role="status" aria-live="polite"><\/span>\s*<div class="cfile-qrbox"><img id="cfile-qr"/);   // the QR sits outside the live region
});
