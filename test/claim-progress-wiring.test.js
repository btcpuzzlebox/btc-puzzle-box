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
  const chans = ['claim:ready', 'claim:list', 'claim:begin', 'claim:update', 'claim:accepted', 'claim:failed', 'claim:dismiss', 'claim:save-file', 'claim:ours'];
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
  assert.match(page, /if \(record\.state === "signed" && record\.signed && record\.attempts < 3\) return resubmitSigned\(record\);\s*if \(record\.state === "signed"\) \{/);
  assert.match(page, /if \(record\.state === "signed"\) \{(?:(?!\n    \}\n)[\s\S])*record = await claimApi\.claimUpdate\(record\.id, \{ rebuild: true \}\);\n    \}\n/);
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
  // the found key's box: every quoted text of found-key.js and of what runClaim and onHit hand it
  const box = [...(read('app/src/found-key.js') + page.slice(page.indexOf('const runClaim'), page.indexOf('onDeviceLost:')))
    .matchAll(/(?:reason|backup|keyNote|title|before|warning): [^,\n]*?["`]([^"`]*)["`]|just\(\s*[`"]([^`"]*)[`"]|pays\(\s*[`"]([^`"]*)[`"]/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  assert.ok(box.length > 10, String(box.length));
  shown.push(...box);
  const fixed = [...read('app/src/found-key.js').matchAll(/^const (?:WARNING|NEVER|NO_COPY|MANUAL|MANUAL_RETRYING) =\s*([\s\S]*?);$/gm)].map((m) => m[1]);
  assert.equal(fixed.length, 5);
  shown.push(...fixed);
  // the key note and the backup sentences are built in parts, so their whole statements are read
  const built = [...page.slice(page.indexOf('const runClaim'), page.indexOf('const claimApi')).matchAll(/const (?:backup|keyNote) = [\s\S]*?;\n/g)].map((m) => m[0]);
  assert.equal(built.length, 3);
  shown.push(...built);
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

// ---- the found key's box (app/src/found-key.js) and the claim ------------------------------------------------------

// main.js cannot be imported: runClaim and resubmitSigned are taken from its source and run with fakes, their dynamic
// imports included. Everything the claim does to the world goes into `did`, so a run with a box can be compared with one
// without.
const TX = 'aa'.repeat(32), PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
// every real key has leading zeros: the claim store strips them, and the box knows the key by all 64 digits
const SHORT = 'ab'.repeat(20), PRIV = '0'.repeat(24) + SHORT;
const cut = (from, to) => page.slice(page.indexOf(from), page.indexOf(to));
const claimPage = ({ foundKey, online = true, tier1, record = null, utxos = [{ txid: 'cc'.repeat(32), vout: 0, value: 710000000 }], payout = PAY, fail = null,
  shield = null, relay = { attempted: false, off: true }, wrap = null, kept = 'full', enqueueFails = false, watchFails = false, banner = { textContent: '', hidden: true }, api = null }) => {
  const did = [], owned = [];
  const note = (name) => async (...a) => { did.push([name, ...a]); };
  const report = { signed: note('signed'), shieldBuilt: note('shieldBuilt'), accepted: note('accepted'), failed: note('failed') };
  const variants = { standard: { hex: 'beef', txid: TX, userAmount: 709984312 }, shield, ladder: [] };
  const load = async (p) => {
    if (p.includes('utxo-refresh')) return { refreshUtxos: async (a, u) => ({ utxos: u, source: 'snapshot', note: '' }) };
    if (p.includes('prize-claim')) return { DUST_LIMIT_SATS: 546n, estimateClaimVbytes: () => 200 };
    return { orchestrateClaim: async (input, deps) => {
      did.push(['orchestrate', input.destination, input.online]);
      if (fail) throw new Error(fail);
      if (deps.onBuilt) await deps.onBuilt(variants.standard);
      return { variants, tier1, relay, queued: !input.online, destination: input.destination,
        queueEntry: input.online ? null : { wrap, txid: TX, standardHex: 'beef' } };
    } };
  };
  const deps = {
    load, foundKey, PUZZLE_NUMBER: 71, navigator: { onLine: online }, window: {}, console: { log() {}, warn() {}, error() {} },
    setTimeout: () => 0, alert: (t) => did.push(['alert', t]), terminalLog: (t) => did.push(['log', t]),
    setBanner: (t, f) => { did.push(['banner', t, !!f]); banner.textContent = t; banner.hidden = false; }, $: () => banner,
    saveRecoveredKeyOrSealed: async (e) => { did.push(['save', e.privHex]); return { kept, storage: null }; },
    claimReporter: () => report, bundledUtxos: () => utxos, cachedUtxos: () => [], isLikelyBitcoinAddress: (a) => !!a,
    decideClaimFee: async () => ({ reason: 'fee', rate: 69, affordableMax: 100 }), feeTracker: {}, ladderRates: () => [], claimRecipient: () => null,
    ladderWatchInfo: () => null, startClaimWatch: (i) => { if (watchFails) throw new Error('quota'); did.push(['watch', i.txids.standard]); },
    enqueueClaim: (e) => { if (enqueueFails) throw new Error('quota'); did.push(['enqueue', e.txid]); },
    submitHexToPools: async (hex) => { did.push(['submit', hex]); return tier1; }, claimWatch: null, claimApi: api, claimRuns: new Map(),
    ownClaims: { add: (n) => owned.push(n) }, claimFilePanel: { refresh: async () => null },
  };
  const src = `${cut('const runClaim = async', '// ---------------------------------------------------------------- claims in progress')}\n` +
    cut('const signedFacts = ', 'if (claimApi) claimApi.onClaimRun');
  const fns = new Function(...Object.keys(deps), `${src.replace(/\bimport\(/g, 'load(')}; return { runClaim, resubmitSigned, runRecordClaim, onClaimStopped };`)(...Object.values(deps));
  const run = () => fns.runClaim({ priv: BigInt('0x' + PRIV), hex: PRIV, addr: '1PWo3', userPayoutAddress: payout, record });
  return { ...fns, run, did, banner, owned, news: () => did.filter((d) => d[0] !== 'banner') };
};
const recorder = (shows = false) => {
  const got = [];
  return { got, foundKey: { claim: (f) => got.push(f), holds: (hex) => shows && hex === PRIV } };
};
const took = { ok: true, attempted: true, txid: 'dd'.repeat(32), shield: { ok: true, txid: 'dd'.repeat(32) }, slipstream: { ok: false, error: 'x' } };
const refused = { ok: false, attempted: true, error: 'shield: a; slipstream: b', shield: { ok: false }, slipstream: { ok: false } };

test('box: runClaim tells it the key first, then how the claim went', async () => {
  const run = async (o) => { const r = recorder(), p = claimPage({ foundKey: r.foundKey, ...o }); await p.run(); return { ...p, got: r.got }; };
  const a = await run({ tier1: took });
  assert.deepEqual(a.got.map((f) => f.state), ['found', 'accepted']);
  for (const f of a.got) assert.deepEqual([f.puzzle, f.hex, f.address, f.keyLost, /saved in this browser/.test(f.keyNote)], [71, PRIV, PAY, false, true], f.state);
  assert.deepEqual([a.got[1].sats, a.got[1].txHex, a.got[1].txid, a.got[1].backup], [709984312, 'beef', TX, 'The backup copy is switched off.']);
  assert.deepEqual(a.got[1].pools, [{ name: 'Rebar Shield', txid: 'dd'.repeat(32) }]);
  assert.equal((await run({ tier1: refused })).got[1].reason, 'shield: a; slipstream: b');
  assert.equal((await run({ tier1: refused })).got[1].retries, false, 'no record: nothing sends it again');
  assert.equal((await run({ tier1: refused, record: { puzzle: 71, utxos: [] } })).got[1].retries, true);
  const off = await run({ tier1: { attempted: false, reason: 'offline' }, online: false });
  assert.deepEqual([off.got[1].state, off.got[1].pools, off.got[1].txHex, off.got[1].backup], ['offline', [], 'beef', 'The backup copy is switched off.']);
  const noUtxo = await run({ utxos: [] });
  assert.deepEqual([noUtxo.got[1].state, noUtxo.got[1].reason], ['noclaim', 'no UTXO snapshot was captured for 1PWo3']);
  assert.deepEqual([(await run({ payout: '' })).got[1].reason, (await run({ payout: '' })).got[1].state], ['there is no valid payout address', 'noclaim']);
  const broke = await run({ fail: 'boom' });
  assert.equal(broke.got[1].reason, 'the automatic claim for 1PWo3 failed (boom) and gave no usable signed transaction');
  assert.ok(!cut('const runClaim = async', '// ---------------------------------------------------------------- claims in progress').includes('setBanner'));
});

test('box: runClaim\'s backup sentence, lost key, pool names, amount and puzzle number', async () => {
  const last = async (o) => { const r = recorder(), p = claimPage({ foundKey: r.foundKey, tier1: took, ...o }); await p.run(); return r.got.at(-1); };
  for (const [relay, text] of [[{ attempted: false, off: true }, 'The backup copy is switched off.'], [{ attempted: true, anyAccepted: true }, 'Backup copy sent, encrypted to your claim key.'],
    [{ attempted: true, anyAccepted: false }, "The backup copy's relays did not confirm."], [{ attempted: false }, 'The backup copy could not be built, which does not affect this claim.']]) {
    assert.equal((await last({ relay })).backup, text);
  }
  const offline = { tier1: { attempted: false, reason: 'offline' }, online: false, relay: { attempted: false } };
  assert.equal((await last({ ...offline, wrap: {} })).backup, 'The backup copy is queued for your claim key and goes out at the next reconnect or restart.');
  assert.equal((await last(offline)).backup, 'The backup copy could not be built, which does not affect this claim.');
  for (const [kept, lost] of [[false, true], ['full', false], ['sealed', false]]) assert.equal((await last({ kept })).keyLost, lost, String(kept));
  const shield = { hex: 'f00d', txid: 'ee'.repeat(32), userAmount: 700000000 };
  const slip = { ok: true, attempted: true, shield: { ok: false }, slipstream: { ok: true, txid: TX } };
  const both = { ok: true, attempted: true, shield: took.shield, slipstream: slip.slipstream };
  assert.deepEqual((await last({ tier1: slip, shield })).pools, [{ name: 'MARA Slipstream', txid: TX }]);
  assert.deepEqual((await last({ tier1: both, shield })).pools.map((p) => p.name), ['Rebar Shield', 'MARA Slipstream']);
  // the amount is that of the transaction the pool took; the transaction and its ID stay the standard one's
  const only = await last({ shield });
  assert.deepEqual([only.sats, only.txHex, only.txid, only.pools.map((p) => p.name)], [700000000, 'beef', TX, ['Rebar Shield']]);
  for (const o of [{ tier1: both, shield }, { tier1: slip, shield }, { tier1: refused, shield }, {}]) assert.equal((await last(o)).sats, 709984312);
  assert.equal((await last({ record: { puzzle: 66, utxos: [] } })).puzzle, 66);
});

test('box: nothing between signing and the box breaks the run off', async () => {
  const run = async (o) => { const r = recorder(), p = claimPage({ foundKey: r.foundKey, ...o }); await p.run(); return { ...p, end: r.got.at(-1) }; };
  const offline = { tier1: { attempted: false, reason: 'offline' }, online: false, relay: { attempted: false }, wrap: {}, enqueueFails: true };
  const alone = await run(offline);
  assert.deepEqual([alone.end.state, alone.end.reason, alone.end.retries, alone.end.txHex, alone.end.txid, alone.end.backup],
    ['waiting', 'you are offline, and the claim could not be kept to be sent later', false, 'beef', TX, 'The backup copy could not be kept, which does not affect this claim.']);
  const off = await run({ ...offline, wrap: null, relay: { attempted: false, off: true } });
  assert.deepEqual([off.end.state, off.end.backup], ['waiting', 'The backup copy is switched off.']);
  const kept = await run({ ...offline, record: { puzzle: 71, utxos: [] } });
  assert.deepEqual([kept.end.state, kept.end.txHex, kept.end.backup], ['offline', 'beef', 'The backup copy could not be kept, which does not affect this claim.']);
  const watch = await run({ tier1: took, watchFails: true, record: { puzzle: 71, utxos: [] } });
  assert.deepEqual([watch.end.state, watch.end.txHex], ['accepted', 'beef']);
  assert.ok(watch.did.some((d) => d[0] === 'accepted'), 'the pools\' answer is still reported');
  assert.ok(watch.did.some((d) => d[0] === 'log' && d[1] === 'claim watch could not start: quota'));
});

const stored = (o = {}) => ({ id: 'r1', state: 'signed', puzzle: 66, priv: SHORT, address: '1PWo3', payout: PAY, attempts: 3, utxos: [], lastError: 'shield: a; slipstream: b',
  signed: { standardHex: 'beef', txid: TX, userAmount: 709984312 }, ...o });
const signedNews = { address: PAY, sats: 709984312, txHex: 'beef', txid: TX };

test('box: a rebuild after a restart keeps the stored transaction, and takes over from the resend\'s banner', async () => {
  const { initFoundKey } = await import('../app/src/found-key.js');
  const rebuild = async ({ first = null, banner = { textContent: '', hidden: true }, after = null } = {}) => {
    const r = recorder(true), api = { claimUpdate: async (id, o) => { r.got.push(['claimUpdate', o]); return stored({ state: 'found', signed: null }); }, claimFailed: async () => {} };
    const p = claimPage({ foundKey: r.foundKey, tier1: took, fail: 'boom', api, banner });
    if (first) await p.resubmitSigned(first);
    if (after) after();
    await p.runRecordClaim(stored());
    return { got: r.got, banner };
  };
  const { got } = await rebuild();
  assert.deepEqual(got[0], { puzzle: 66, hex: PRIV, state: 'waiting', reason: 'shield: a; slipstream: b', pools: [], ...signedNews });
  assert.deepEqual(got[1], ['claimUpdate', { rebuild: true }]);
  assert.equal(got.at(-1).state, 'noclaim');
  // through the real box, which was empty: the failed rebuild ends as a claim that waits, with the old transaction
  const drawn = [], real = initFoundKey({ doc: { getElementById: () => null }, setBanner: (t) => drawn.push(t), hideBanner() {} });
  const api = { claimUpdate: async () => stored({ state: 'found', signed: null }), claimFailed: async () => {} };
  await claimPage({ foundKey: real, fail: 'boom', api }).runRecordClaim(stored());
  assert.match(drawn.at(-1), /No private pool has accepted it yet \(the automatic claim for 1PWo3 failed \(boom\)/);
  assert.ok(drawn.at(-1).includes('beef') && !drawn.at(-1).includes('No claim was built'));
  // the "not accepted yet" banner of the resends goes, any other banner stays
  const down = { ok: false, shield: { ok: false, error: 'a' }, slipstream: { ok: false, error: 'b' } };
  const resend = async (after) => {
    const banner = { textContent: '', hidden: true }, r = recorder(false), p = claimPage({ foundKey: r.foundKey, tier1: down, banner,
      api: { claimUpdate: async () => stored({ state: 'found', signed: null }), claimFailed: async () => {} }, fail: 'boom' });
    await p.resubmitSigned(stored({ attempts: 0 }));
    assert.match(banner.textContent, /^KEY FOUND for puzzle #66: the claim was not accepted yet/);
    assert.equal(banner.hidden, false);
    if (after) banner.textContent = after;
    await p.runRecordClaim(stored());
    return banner;
  };
  assert.equal((await resend()).hidden, true);
  assert.equal((await resend('Claim libraries problem')).hidden, false);
  // a banner that cannot be read does not stop the rebuild
  const asked = [];
  let text = '', unreadable = false;
  const sealed = { hidden: true, get textContent() { if (unreadable) throw new Error('no'); return text; }, set textContent(v) { text = v; } };
  const blind = claimPage({ foundKey: recorder().foundKey, tier1: down, fail: 'boom', banner: sealed,
    api: { claimUpdate: async (id, o) => { asked.push(o); return stored({ state: 'found', signed: null }); }, claimFailed: async () => {} } });
  await blind.resubmitSigned(stored({ attempts: 0 }));
  unreadable = true;
  await blind.runRecordClaim(stored());
  assert.deepEqual(asked, [{ rebuild: true }]);
});

test('box: one that throws changes nothing about the claim', async () => {
  const { initFoundKey } = await import('../app/src/found-key.js');
  const boom = () => { throw new Error('no'); };
  const cases = [{ tier1: took }, { tier1: refused }, { tier1: took, record: { puzzle: 71, utxos: [] } }, { tier1: { attempted: false, reason: 'offline' }, online: false },
    { utxos: [] }, { payout: '' }, { fail: 'boom', record: { puzzle: 71, utxos: [] } }];
  for (const c of cases) {
    const plain = claimPage({ foundKey: recorder().foundKey, ...c });
    await plain.run();
    const broken = claimPage({ foundKey: initFoundKey({ doc: { getElementById: boom }, setBanner: boom, hideBanner: boom }), ...c });
    await assert.doesNotReject(broken.run(), JSON.stringify(c));
    assert.deepEqual(broken.news(), plain.news(), JSON.stringify(c));
    assert.equal(plain.did.filter((d) => d[0] === 'save').length, 1);
    assert.equal(plain.did[0][0], 'save', 'saving the key is still the first thing');
  }
});

test('box: a resent claim updates the box that shows its key, else the banner as before', async () => {
  const record = { id: 'r1', puzzle: 66, priv: SHORT, payout: PAY, attempts: 0, utxos: [], signed: { standardHex: 'beef', txid: TX, userAmount: 709984312 } };
  const resend = async ({ shows, tier1, online = true, attempts = 0 }) => {
    const r = recorder(shows), p = claimPage({ foundKey: r.foundKey, tier1, online });
    await p.resubmitSigned({ ...record, attempts });
    return { got: r.got, banners: p.did.filter((d) => d[0] === 'banner'), calls: p.did.filter((d) => ['submit', 'accepted', 'failed'].includes(d[0])).map((d) => d[0]) };
  };
  const ok = await resend({ shows: true, tier1: took });
  assert.deepEqual([ok.calls, ok.banners.length, ok.got[0].state, ok.got[0].sats, ok.got[0].txHex, ok.got[0].address], [['submit', 'accepted'], 0, 'accepted', 709984312, 'beef', PAY]);
  assert.deepEqual(ok.got[0].pools, [{ name: 'Rebar Shield', txid: 'dd'.repeat(32) }]);
  const down = { ok: false, shield: { ok: false, error: 'a' }, slipstream: { ok: false, error: 'b' } };
  const no = await resend({ shows: true, tier1: down, attempts: 2 });
  assert.deepEqual([no.calls, no.banners.length, no.got[0].state, no.got[0].reason, no.got[0].retries], [['submit', 'failed'], 0, 'waiting', 'shield: a; slipstream: b', true]);
  assert.deepEqual([no.got[0].hex, no.got[0].puzzle, no.got[0].txid], [PRIV, 66, TX]);
  assert.equal((await resend({ shows: true, tier1: down, online: false })).got[0].state, 'offline');
  const other = await resend({ shows: false, tier1: took });
  assert.deepEqual([other.got.length, other.banners.length], [0, 1]);
  assert.match(other.banners[0][1], /accepted by a private pool/);
  assert.equal((await resend({ shows: false, tier1: down })).banners.length, 1, 'the first failure is said');
  assert.equal((await resend({ shows: false, tier1: down, attempts: 1 })).banners.length, 0);
});

test('box: a hit opens the Search tab after the check and fills the box before the claim is taken; neither can stop it', async () => {
  const src = page.slice(page.indexOf('onHit: async ({ priv, addr, verified })'), page.indexOf('onDeviceLost:')).replace('onHit: ', 'const onHit = ').replace(/,\s*$/, ';');
  const hit = async ({ browser = false, practice = false, state = 'new', broken = false, saved = true, verified = true, receipt = {}, puzzle = 71, owned = [], keys = new Map() } = {}) => {
    const did = [], boom = () => { throw new Error('no'); };
    const { initFoundKey } = await import('../app/src/found-key.js');
    const foundKey = broken ? initFoundKey({ doc: { getElementById: boom }, setBanner: boom, hideBanner: boom })
      : { found: (f) => did.push(['found', f.state, f.address, f.keyLost, f.keyNote, f.hex, f.puzzle]), claim: (f) => did.push(['news', f]) };
    const deps = {
      signedFacts: new Function(`${cut('const signedFacts = ', '// The "not accepted yet" banner')}; return signedFacts;`)(),
      ownClaims: { add: (n) => owned.push(n) }, claimHex: keys,
      foundKey, showTab: (t) => { did.push(['tab', t]); if (broken) boom(); }, isBrowserMode: () => browser,
      showFoundKey: () => did.push(['browser box']), coordinator: { stop: () => did.push(['stop']) }, startTs: 0, performance: { now: () => 1 },
      console: { log() {}, warn() {}, error() {} }, terminalLog: () => {}, setBanner: () => did.push(['banner']), PRACTICE: practice, PUZZLE_NUMBER: puzzle, searchPayout: PAY,
      saveRecoveredKey: () => { did.push(['save']); return saved; }, runRecordClaim: async () => did.push(['run record']), runClaim: async () => did.push(['run claim']),
      claimApi: { claimBegin: async () => { did.push(['begin']); return { state, payout: PAY, ...receipt }; }, claimList: async () => [] },
    };
    await new Function(...Object.keys(deps), `${src} return onHit;`)(...Object.values(deps))({ priv: BigInt('0x' + SHORT), addr: '1PWo3', verified });
    return did;
  };
  assert.deepEqual((await hit()).map((d) => d[0]), ['tab', 'found', 'begin', 'run record']);
  assert.deepEqual((await hit())[1].slice(1, 3), ['found', PAY]);
  assert.equal((await hit())[1][5], PRIV, 'all 64 digits');
  const kept = { signed: { standardHex: 'beef', txid: TX, userAmount: 709984312 } };
  const told = async (o) => { const did = await hit(o); assert.deepEqual(did.slice(-2, -1), [['begin']]); return did.at(-1)[1]; };
  assert.deepEqual(await told({ state: 'accepted' }), { puzzle: 71, hex: PRIV, state: 'earlier' });
  assert.deepEqual(await told({ state: 'accepted', receipt: kept }), { puzzle: 71, hex: PRIV, state: 'earlier', ...signedNews });
  assert.deepEqual((await hit({ broken: true })).map((d) => d[0]), ['tab', 'begin', 'run record']);
  assert.deepEqual(await hit({ broken: true, state: 'accepted' }), [['tab', 'puzzle'], ['begin']]);
  assert.deepEqual((await hit({ browser: true })).map((d) => d[0]), ['tab', 'browser box', 'stop']);
  // a claim the user stopped earlier comes back as its receipt, without the key: nothing is run, and the box says why.
  // The receipt keeps a transaction that was already signed.
  assert.deepEqual(await told({ state: 'dismissed' }), { puzzle: 71, hex: PRIV, state: 'noclaim', reason: "you stopped this key's claim earlier", retries: false });
  assert.deepEqual(await told({ state: 'dismissed', receipt: kept }),
    { puzzle: 71, hex: PRIV, state: 'waiting', reason: 'you stopped this claim earlier', retries: false, pools: [], ...signedNews });
  const practice = await hit({ practice: true, puzzle: 39 });
  assert.deepEqual(practice.map((d) => d[0]), ['tab', 'save', 'found'], 'saved first, then shown; nothing is claimed');
  assert.deepEqual(practice[2].slice(1), ['practice', undefined, false, 'The key is saved in this browser.', PRIV, 39]);
  assert.deepEqual((await hit({ practice: true, saved: false }))[2].slice(1), ['practice', undefined, true, 'The key could not be saved in this browser.', PRIV, 71]);
  assert.deepEqual((await hit({ verified: false })).map((d) => d[0]), ['banner'], 'a key that fails the check opens nothing');
  // the puzzle is ours from the hit on, not the practice one and not for a key that failed the check
  for (const [o, mine] of [[{}, [71]], [{ browser: true }, [71]], [{ practice: true, puzzle: 39 }, []], [{ verified: false }, []]]) {
    const owned = [];
    await hit({ ...o, owned });
    assert.deepEqual(owned, mine, JSON.stringify(o));
  }
  const keys = new Map();
  await hit({ keys, receipt: { id: 'r1' } });
  assert.deepEqual([...keys], [['r1', PRIV]]);
  // a pool accepted it, its key's file is not written yet: shown as earlier, nothing is run
  assert.deepEqual(await told({ state: 'signed', receipt: { ...kept, accepted: { pools: {}, at: 1 } } }), { puzzle: 71, hex: PRIV, state: 'earlier', ...signedNews });
  // an ended claim whose key could not be saved again: the box says to copy it
  const lost = { keyLost: true, keyNote: 'WARNING: the key could not be saved to a file (ENOSPC). COPY IT NOW: it is not kept anywhere else.' };
  assert.deepEqual(await told({ state: 'accepted', receipt: { keyUnsaved: 'ENOSPC' } }), { puzzle: 71, hex: PRIV, state: 'earlier', ...lost });
  assert.deepEqual(await told({ state: 'dismissed', receipt: { keyUnsaved: 'ENOSPC' } }),
    { puzzle: 71, hex: PRIV, state: 'noclaim', reason: "you stopped this key's claim earlier", retries: false, ...lost });
});

// the whole drain callback of main.js, run with what a drain returned
const drained = (result, updateClaim) => {
  const banners = [];
  let callback;
  new Function('isBrowserMode', 'wireAutoDrain', 'foundKey', 'setBanner', cut('  const submitNote = (s) => {', '  // Claims in progress may run from here on'))(
    () => false, (f) => { callback = f; }, { updateClaim }, (t) => banners.push(t));
  callback(result);
  return banners;
};
const entry = (txid, submit, o = {}) => ({ txid, submit, userAmount: 7, userAddress: PAY, ...o });
const relayed = { anyAccepted: true, perRelay: [{ ok: true }] };
const pools = { shield: { ok: true, txid: 's' }, slipstream: { ok: false } };
const result = () => ({
  relayed: [entry('1', { ok: true, ...pools }, { relayResult: relayed }), entry('2', { ok: true, alreadySubmitted: true }, { relayResult: relayed })],
  submitted: [entry('3', { ok: true, ...pools })],
  failed: [entry('4', { ok: false, error: 'x' }), entry('5', { ok: true, ...pools }, { wrap: {}, error: 'no relay' })],
});

test('box: the offline queue reports pools only for its own drain\'s submission; Start clears the practice key', () => {
  const sent = [];
  drained(result(), (txid, f) => { sent.push([txid, f.state, f.pools, f.backup, f.retries]); return false; });
  const shield = [{ name: 'Rebar Shield', txid: 's' }], copy = 'Backup copy sent, encrypted to your claim key.';
  assert.deepEqual(sent.filter((s) => s[1] || s[3]), [['1', 'accepted', shield, copy, undefined], ['2', undefined, undefined, copy, undefined],
    ['3', 'accepted', shield, undefined, undefined], ['4', 'waiting', [], undefined, false], ['5', 'accepted', shield, undefined, undefined]]);
  assert.match(page, /\$\("result-banner"\)\.hidden = true;\s*foundKey\.clearPractice\(\);/);
});

test('box: the drain writes no banner for the claim the box took, and today\'s for any other', () => {
  const all = drained(result(), () => false);
  assert.equal(all.length, 5);
  for (const held of ['1', '2', '3', '4', '5']) {
    const banners = drained(result(), (txid) => txid === held);
    assert.deepEqual(banners, all.filter((t) => !new RegExp(`claim ${held}\\b`).test(t)), held);
    assert.equal(banners.length, 4, held);
  }
});

test('box: main.js gives it the banner, and a way to hide it', () => {
  let given;
  const banner = { hidden: false }, said = [], setBanner = (...a) => said.push(a);
  new Function('initFoundKey', 'setBanner', '$', page.match(/^const foundKey = initFoundKey\(.*$/m)[0])((o) => { given = o; }, setBanner, (id) => (id === 'result-banner' ? banner : null));
  given.setBanner('text', true);
  assert.deepEqual(said, [['text', true, { claim: true }]], 'the box\'s fallback is claim news');
  given.hideBanner();
  assert.equal(banner.hidden, true);
  assert.doesNotMatch(page, /["'`]#?found-key["'`]/, 'only found-key.js touches the box: a real key stays through Start');
});

// ---- the fixes after the 24 Dec reviews: our own claim, retries, claim news, stopped claims -------------------------

test('claim:ours and claim:stopped: handled, sent and exposed; the solved watch is silent only for the page\'s own puzzle', () => {
  assert.match(main, /handle\('claim:ours', \(\) => claims\.ours\(\)\)/);
  assert.match(pre, /claimOurs: \(\) => ipcRenderer\.invoke\('claim:ours'\)/);
  assert.match(pre, /onClaimStopped: \(cb\) => \{[^\n]*ipcRenderer\.on\('claim:stopped', h\)/);
  assert.match(page, /isOurs: \(\) => ownClaims\.has\(PUZZLE_NUMBER\)/);
  assert.match(page, /if \(claimApi\) ownClaims\.load\(\);/);
  assert.match(page, /if \(claimApi\) claimApi\.onClaimStopped\(onClaimStopped\);/);
  assert.ok(!/claimStarted/.test(page));
  const give = main.slice(main.indexOf('function giveUpClaims'), main.indexOf("// The puzzle's target address"));
  assert.match(give, /filter\(\(c\) => !c\.sealedUnopened && !c\.accepted\)/);
  assert.match(give, /claims\.giveUp\(c\.id\);\s*pageWc\(\)\?\.send\('claim:stopped'/, 'sent after giving up');
  assert.ok(!/priv/.test(give.slice(give.indexOf("send('claim:stopped'"), give.indexOf('} catch'))), 'never the key');
  assert.match(give, /Stop retrying \$\{list\.length\} prize claims\?/);
});

test('page: the three "no claim was built" paths say whether the app tries again', async () => {
  const run = cut('const runClaim = async', '// ---------------------------------------------------------------- claims in progress');
  assert.equal(run.match(/state: "noclaim"/g).length, 3);
  assert.equal(run.match(/state: "noclaim", reason: [^\n]*, retries: !!report \}\);/g).length, 3);
  for (const o of [{ utxos: [] }, { payout: '' }, { fail: 'boom' }]) {
    const r = recorder(), p = claimPage({ foundKey: r.foundKey, record: { puzzle: 66, utxos: [] }, ...o });
    await p.run();
    assert.equal(r.got.at(-1).retries, true, JSON.stringify(o));
    assert.deepEqual(p.owned, [66], 'its puzzle is ours');
  }
});

test('page: a stopped claim is shown as stopped, in the box when the page ran it, else in a claim banner', async () => {
  const down = { ok: false, shield: { ok: false, error: 'a' }, slipstream: { ok: false, error: 'b' } };
  const record = stored({ attempts: 0 }), stop = { id: 'r1', puzzle: 66, payout: PAY, signed: record.signed };
  const r = recorder(false), p = claimPage({ foundKey: r.foundKey, tier1: down, api: {} });
  await p.runRecordClaim(record);
  assert.deepEqual(p.owned, [66]);
  p.onClaimStopped(stop);
  assert.deepEqual(r.got.at(-1), { puzzle: 66, hex: PRIV, retries: false, state: 'waiting', reason: 'you stopped retrying', pools: [], ...signedNews });
  assert.equal(p.banner.hidden, true, 'the "keeps trying" banner is gone');
  p.onClaimStopped({ ...stop, signed: null });
  assert.deepEqual(r.got.at(-1), { puzzle: 66, hex: PRIV, retries: false, state: 'noclaim', reason: "you stopped this key's claim" });
  // a run still going on when it was stopped says no more
  const n = r.got.length;
  await p.resubmitSigned(record);
  assert.equal(r.got.length, n);
  // never ran here: no key, so a banner
  const u = recorder(false), q = claimPage({ foundKey: u.foundKey, tier1: down, api: {} });
  q.onClaimStopped(stop);
  assert.equal(u.got.length, 0);
  assert.equal(q.did.at(-1)[1], "You stopped retrying the claim for puzzle #66. Its key stays in its FOUND-KEY file in the app's folder: submit the claim yourself, privately, via slipstream.mara.com.");
  assert.equal(q.did.at(-1)[2], true);
  // a record a pool already has is not run
  assert.equal(q.runRecordClaim(stored({ accepted: { at: 1 } })), null);
});

test('main: the "key found" notice depends on whether the key was saved', () => {
  const h = main.slice(main.indexOf('onHit: ({ saved })'), main.indexOf('setupVanity('));
  assert.match(h, /saved\s*\? \(quitting \? 'It was found as the app closed\. The key is saved/);
  assert.match(h, /'It was found as the app closed, and it could not be saved to disk\.'\s*: 'Open the window now and copy the key: it could not be saved to disk\.'/);
});

test('main: a claim a pool accepted, waiting for its key\'s file, is not busy and is said in the tray', () => {
  assert.match(main, /const claimBusy = claimsNow\.some\(\(r\) => !r\.sealedUnopened && !r\.accepted\)/);
  assert.match(main, /icon\(claimOpen \|\| status\.hit/);
  assert.match(main, /"KEY FOUND: claim accepted, saving the key's file \(retrying\)"/);
  assert.match(main, /filter\(\(r\) => !r\.accepted && !r\.sealedUnopened\)\.length/, 'the resuming notice');
  assert.match(main, /if \(!r\.accepted\) notify\('BTC Puzzle Box: claim accepted'/);
});

test('page and styles: claim news is marked, and stays in sight under the GPU notice', () => {
  const css = read('app/plum.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const gone = '.pane-right:has(> #gpu-status:not([hidden]))';
  assert.ok(css.includes(`${gone} > #claim-status:not([hidden]) { display: flex; }`));
  assert.ok(css.includes(`${gone} > #result-banner[data-claim]:not([hidden]) { display: block; }`));
  const el = { classList: { toggle() {} }, dataset: {} };
  const setBanner = new Function('$', `${page.match(/^const setBanner = [\s\S]*?^\};$/m)[0]} return setBanner;`)(() => el);
  setBanner('a', true, { claim: true });
  assert.ok('claim' in el.dataset);
  setBanner('GPU check failed', true);
  assert.ok(!('claim' in el.dataset));
  // the queued-claim, resent-claim, sealed-key and stopped-claim banners
  assert.equal(page.match(/, \{ claim: true \}\);/g).length, 8);
});
