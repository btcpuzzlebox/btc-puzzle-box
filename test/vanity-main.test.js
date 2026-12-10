'use strict';
// Main-process vanity support (electron/vanity.js, electron/native.js session guard) against the REAL CPU worker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { NativeEngine } = require('../electron/native');
const { setupVanity, saveVanityKey, listVanityKeys, verifyVanityHit, toWif } = require('../electron/vanity');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'native', 'build', 'puzzlebox-cpu');
const have = fs.existsSync(BIN);
const ARGS = ['--threads', '8', '--chunk-batches', '2'];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kp-vanity-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (eng, pred, ms = 90000) => new Promise((res, rej) => {
  const t = setTimeout(() => { eng.off('event', h); rej(new Error('timeout')); }, ms);
  const h = (m) => { if (pred(m)) { clearTimeout(t); eng.off('event', h); res(m); } };
  t.unref();   // a wait left over by a failed test must not hold the run open
  eng.on('event', h);
});
// the page's "stopped" follows the last key: checking and saving them can take longer than any fixed pause
const delivered = async (sent) => { for (let i = 0; i < 400 && !sent.some((s) => (s.m || s).ev === 'stopped'); i++) await sleep(25); };
const trustedEvt = { senderFrame: { url: 'http://127.0.0.1:1/vanity.html' } };
const mkIpc = () => { const h = {}; return { handle: (n, f) => { h[n] = f; }, call: (n, ...a) => h[n](trustedEvt, ...a), callAs: (n, e, ...a) => h[n](e, ...a), h }; };
const loadAddr = () => import(require('node:url').pathToFileURL(path.join(ROOT, 'app/src/reference/address.js')).href);
const loadPat = () => import(require('node:url').pathToFileURL(path.join(ROOT, 'app/src/vanity-pattern.js')).href);
const hex64 = (n) => n.toString(16).padStart(64, '0');

test('WIF of key 1 (compressed) is the published value', () => {
  assert.equal(toWif(hex64(1n)), 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn');
});

test('independent verification accepts a correct key and rejects every kind of wrong one', async () => {
  const { privToAddress } = await loadAddr(), { addressMatches } = await loadPat();
  const deps = { privToAddress, addressMatches };
  const A1 = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';    // address of key 1 (compressed)
  assert.equal((await verifyVanityHit({ priv: hex64(1n), addr: A1 }, { prefix: '1BgG', suffix: 'AMH' }, deps)).ok, true);
  assert.equal((await verifyVanityHit({ priv: hex64(1n), addr: A1 }, { prefix: '1BgG', suffix: '' }, deps)).wif, 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn');
  assert.match((await verifyVanityHit({ priv: hex64(1n), addr: A1 }, { prefix: '1Bit', suffix: '' }, deps)).why, /does not match the requested pattern/);
  assert.match((await verifyVanityHit({ priv: hex64(1n), addr: A1 }, { prefix: '', suffix: 'xyz' }, deps)).why, /does not match/);
  assert.match((await verifyVanityHit({ priv: hex64(2n), addr: A1 }, { prefix: '1BgG', suffix: '' }, deps)).why, /differs/);
  assert.match((await verifyVanityHit({ priv: 'zz', addr: A1 }, { prefix: '1', suffix: '' }, deps)).why, /malformed/);
  assert.match((await verifyVanityHit({ priv: hex64(0n), addr: A1 }, { prefix: '1', suffix: '' }, deps)).why, /range/);
  const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
  assert.match((await verifyVanityHit({ priv: hex64(N), addr: A1 }, { prefix: '1', suffix: '' }, deps)).why, /range/);
});

test('key files: private, never overwritten, listed newest first, junk ignored', () => {
  const dir = tmp(); const t = new Date('2026-01-01T00:00:00Z');
  const rec = { addr: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', privHex: hex64(1n), wif: toWif(hex64(1n)), prefix: '1Bg', suffix: '' };
  const f = saveVanityKey(dir, rec, t);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  assert.throws(() => saveVanityKey(dir, rec, t), /EEXIST/);
  saveVanityKey(dir, { ...rec, addr: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMX' }, new Date('2026-02-01T00:00:00Z'));
  fs.writeFileSync(path.join(path.dirname(f), 'VANITY-garbage.txt'), 'nothing useful');
  fs.writeFileSync(path.join(path.dirname(f), 'notes.txt'), 'x');
  const l = listVanityKeys(dir);
  assert.equal(l.length, 2); assert.equal(l[0].addr.endsWith('MX'), true);
  assert.equal(l[1].wif, rec.wif); assert.equal(l[1].priv, rec.privHex); assert.match(l[1].pattern, /prefix=1Bg suffix=-/);
  assert.deepEqual(listVanityKeys(path.join(dir, 'missing')), []);
});

test('end to end with the real worker: recomputed plan, verified keys saved to files BEFORE the page hears of them', { skip: !have && 'build native/build/puzzlebox-cpu first' }, async (t) => {
  const dir = tmp(), ipc = mkIpc(), sent = [], logs = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: (l) => logs.push(l) });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  const wc = { isDestroyed: () => false, send: (ch, m) => sent.push({ ch, m, filesThen: m.ev === 'vfound' ? fs.readdirSync(path.join(dir, 'vanity-keys')).length : null }) };
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => wc, isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:1/vanity.html'), userDataDir: dir, log: (l) => logs.push(l) });

  // sender validation and input validation
  await assert.rejects(async () => ipc.callAs('vanity:start', { senderFrame: { url: 'http://evil.example/' } }, { suffix: 'Ab', want: 1 }), /untrusted sender/);
  await assert.rejects(ipc.call('vanity:start', { prefix: '1l0', suffix: '', want: 1 }), /cannot appear/);
  await assert.rejects(ipc.call('vanity:start', { prefix: '', suffix: '', want: 1 }), /Enter a prefix/);
  await assert.rejects(ipc.call('vanity:start', { prefix: 'Ab', want: 100000 }), /1 to/);
  assert.equal(eng.kind, null);

  const info = await ipc.call('vanity:info'); assert.equal(info.running, false);
  const done = once(eng, (m) => m.ev === 'stopped' && m.kind === 'vanity');
  const r = await ipc.call('vanity:start', { prefix: '', suffix: 'Ab', want: 2, junk: 'ignored' });
  assert.equal(r.suffix, 'Ab'); assert.equal(eng.kind, 'vanity');
  // the GPU runs one search at a time
  assert.throws(() => eng.startSearch({ rangeStart: '1', rangeEnd: 'ff', pkh: '0'.repeat(40) }), /vanity address search is running/);
  await assert.rejects(ipc.call('vanity:start', { suffix: 'Cd', want: 1 }), /already running/);
  await done; await delivered(sent);

  const found = sent.filter((s) => s.m.ev === 'vfound');
  assert.equal(found.length, 2);
  const { privToAddress } = await loadAddr();
  for (const { m, filesThen } of found) {
    assert.ok(m.addr.endsWith('Ab')); assert.equal(await privToAddress(BigInt('0x' + m.priv)), m.addr);
    assert.ok(fs.existsSync(m.file) && (fs.statSync(m.file).mode & 0o777) === 0o600);
    assert.ok(filesThen >= 1, 'the file existed when the page was told');
    const t = fs.readFileSync(m.file, 'utf8'); assert.ok(t.includes(m.addr) && t.includes(m.wif) && t.includes(m.priv));
  }
  assert.notEqual(found[0].m.priv, found[1].m.priv);
  const order = sent.map((s) => s.m.ev); assert.ok(order.lastIndexOf('vfound') < order.lastIndexOf('stopped'), 'keys are delivered before "stopped"');
  assert.equal(logs.join('\n').includes(found[0].m.priv), false, 'private keys are never logged');
  assert.equal(logs.join('\n').includes(found[0].m.wif), false);
  assert.equal((await ipc.call('vanity:list')).length, 2);
  assert.equal(eng.kind, null);

  // a puzzle search can start afterwards, and a vanity start is refused while it runs
  eng.startSearch({ rangeStart: '1' + '0'.repeat(16), rangeEnd: '2' + '0'.repeat(16), pkh: '0'.repeat(39) + '1' });
  assert.equal(eng.kind, 'puzzle');
  await assert.rejects(ipc.call('vanity:start', { suffix: 'Ab', want: 1 }), /puzzle search is running/);
  await ipc.call('vanity:stop');                          // must not stop a puzzle search
  assert.equal(eng.desired !== null, true);
  eng.stopSearch();
});

test('a vanity search stops on request, and its late "stopped" cannot end a puzzle search that follows', { skip: !have && 'build first' }, async (t) => {
  const dir = tmp(), ipc = mkIpc(), sent = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: () => {} });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => ({ isDestroyed: () => false, send: (c, m) => sent.push(m) }), isTrustedUrl: () => true, userDataDir: dir });
  await ipc.call('vanity:start', { suffix: 'abcdef', want: 1 });
  await once(eng, (m) => m.ev === 'progress' && m.kind === 'vanity');
  assert.ok(sent.some((m) => m.ev === 'progress'), 'progress reaches the vanity page');
  const stopped = once(eng, (m) => m.ev === 'stopped' && m.kind === 'vanity');
  await ipc.call('vanity:stop');
  const s = await stopped; assert.equal(s.reason, 'stop'); assert.equal(eng.kind, null);
  eng.startSearch({ rangeStart: '1' + '0'.repeat(16), rangeEnd: '2' + '0'.repeat(16), pkh: '0'.repeat(39) + '1' });
  eng._handle({ ev: 'stopped', kind: 'vanity', reason: 'stop' });   // a stale vanity event
  assert.equal(eng.kind, 'puzzle'); assert.ok(eng.desired);
  eng.stopSearch();
});

test('after a crash a vanity search resumes asking only for what is left', () => {
  let eng2;
  const eng = new NativeEngine({ bin: 'x', log: () => {} });
  eng.startVanity({ mode: 2, windows: [], residues: ['5'], sufMod: '3364', want: 3 }, 80);
  assert.equal(eng.desired, 'vanityset 2 3 80 3364 0 1 5');
  eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' });
  assert.equal(eng.desired, 'vanityset 2 2 80 3364 0 1 5');
  eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' }); eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' });
  assert.equal(eng.desired, 'vanityset 2 1 80 3364 0 1 5');       // never asks for zero
  const W = { lo: '0'.repeat(39) + '1', hi: '0'.repeat(39) + '2' };
  eng2 = new NativeEngine({ bin: 'x', log: () => {} });
  eng2.startVanity({ mode: 1, windows: [W, W], residues: ['3', '4'], sufMod: '58', want: 1 }, 100);
  assert.equal(eng2.desired, `vanityset 1 1 100 58 2 2 ${W.lo} ${W.hi} ${W.lo} ${W.hi} 3 4`);
  for (const bad of [null, { mode: 3 }, { mode: 1, windows: [{ lo: 'zz', hi: 'zz' }], residues: [], sufMod: '0', want: 1 }, { mode: 2, windows: [], residues: ['1'], sufMod: '58;x', want: 1 },
    { mode: 2, windows: [], residues: ['1'], sufMod: '58', want: 0 }, { mode: 2, windows: [W], residues: ['1'], sufMod: '58', want: 1 }, { mode: 1, windows: [], residues: [], sufMod: '0', want: 1 },
    { mode: 2, windows: [], residues: ['58'], sufMod: '58', want: 1 }, { mode: 2, windows: [], residues: [], sufMod: '0', want: 1 }, { mode: 1, windows: Array(33).fill(W), residues: [], sufMod: '0', want: 1 },
    { mode: 1, windows: [{ lo: W.hi, hi: W.lo }], residues: [], sufMod: '0', want: 1 }, { mode: 1, windows: [W], residues: Array(65).fill('1'), sufMod: '58', want: 1 },
    { mode: 2, windows: [], residues: ['0x10'], sufMod: '58', want: 1 }, { mode: 2, windows: [], residues: [' 5'], sufMod: '58', want: 1 }, { mode: 2, windows: [], residues: [5], sufMod: '58', want: 1 }]) {
    const e2 = new NativeEngine({ bin: 'x', log: () => {} });
    assert.throws(() => e2.startVanity(bad), /invalid vanity parameters/);
  }
});

test('the puzzle page never sees vanity traffic and cannot stop a vanity search', () => {
  const { setupNative } = require('../electron/native-glue');
  const ipc = mkIpc(), toPuzzle = [], dir = tmp();
  const eng = new EventEmitter(); let stops = 0;
  eng.kind = 'vanity'; eng.stopSearch = () => { stops++; }; eng.whenReady = async () => ({});
  setupNative({ ipcMain: ipc, engine: eng, getWebContents: () => ({ isDestroyed: () => false, send: (c, m) => toPuzzle.push(m) }), isTrustedUrl: () => true, userDataDir: dir });
  eng.emit('event', { ev: 'vhit', priv: 'a'.repeat(64), addr: '1x' }, 'vanity');
  eng.emit('event', { ev: 'progress', kind: 'vanity', total: '1', rate: 1 }, 'vanity');
  eng.emit('event', { ev: 'stopped', kind: 'vanity', reason: 'done' }, 'vanity');
  assert.deepEqual(toPuzzle, [], 'nothing vanity-related reaches the puzzle page');
  assert.equal(fs.readdirSync(dir).length, 0, 'and no puzzle key file is written for a vanity hit');
  ipc.call('native:stop'); assert.equal(stops, 0, 'puzzle stop is ignored while a vanity search runs');
  eng.kind = 'puzzle'; ipc.call('native:stop'); assert.equal(stops, 1);
  eng.emit('event', { ev: 'progress', total: '5', rate: 1 }, 'puzzle'); assert.equal(toPuzzle.length, 1, 'puzzle events still flow');
});

test('packaged app: page modules are imported from app.asar.unpacked', () => {
  const { unpackedDir } = require('../electron/vanity');
  assert.equal(unpackedDir('/opt/BTC Puzzle Box/resources/app.asar'), '/opt/BTC Puzzle Box/resources/app.asar.unpacked');
  assert.equal(unpackedDir('/opt/BTC Puzzle Box/resources/app.asar/'), '/opt/BTC Puzzle Box/resources/app.asar.unpacked/');
  assert.equal(unpackedDir('/home/u/kfix'), '/home/u/kfix');
  assert.equal(unpackedDir('/home/u/my.asar-files/kfix'), '/home/u/my.asar-files/kfix');
  const pj = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const un = pj.build.asarUnpack;
  const covers = (file) => un.includes(file) || un.some((g) => g.endsWith('/**/*') && file.startsWith(g.slice(0, -4)));
  for (const f of ['app/src/vanity-pattern.js', 'app/src/reference/address.js', 'app/src/kangaroo.js', 'app/package.json', 'app/vendor/MANIFEST.json', 'scripts/claim-rehearsal.mjs', 'scripts/no-network.mjs']) {
    assert.ok(covers(f), `${f} is unpacked (imported as an ES module, or run by the claim drill)`);
  }
  // every script the app itself runs must be in the package at all
  for (const f of ['scripts/claim-rehearsal.mjs', 'scripts/tx-verify.mjs', 'scripts/rehearsal-lib.mjs', 'scripts/no-network.mjs', 'scripts/claim-key.mjs']) {
    assert.ok(pj.build.files.includes(f), `${f} is packaged (the app runs or imports it)`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'app/src/reference/address.js')));
});

test('end to end, ignoring case: any spelling counts, every key is verified and the file says so', { skip: !have && 'build first' }, async (t) => {
  const dir = tmp(), ipc = mkIpc(), sent = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: () => {} });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => ({ isDestroyed: () => false, send: (c, m) => sent.push(m) }), isTrustedUrl: () => true, userDataDir: dir });
  const done = once(eng, (m) => m.ev === 'stopped' && m.kind === 'vanity');
  const r = await ipc.call('vanity:start', { prefix: '', suffix: 'aB', want: 12, ignoreCase: true });
  assert.equal(r.ignoreCase, true);
  await done; await delivered(sent);
  const found = sent.filter((m) => m.ev === 'vfound');
  assert.equal(found.length, 12);
  const { privToAddress } = await loadAddr();
  const spellings = new Set();
  for (const m of found) {
    assert.match(m.addr, /[aA][bB]$/); spellings.add(m.addr.slice(-2));
    assert.equal(await privToAddress(BigInt('0x' + m.priv)), m.addr);
    assert.match(fs.readFileSync(m.file, 'utf8'), /pattern: prefix=- suffix=aB ignore-case=yes/);
  }
  assert.ok(spellings.size >= 2, `expected more than one spelling among 12 hits, got ${[...spellings]}`);
  const l = await ipc.call('vanity:list'); assert.match(l[0].pattern, /ignore-case=yes/);
});

// ---------------------------------------------------------------- bech32 (bc1q)
const B1 = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';   // P2WPKH of key 1 (BIP173)
test('bc1q: independent verification uses the bech32 reference encoder and rejects mismatches', async () => {
  const { privToAddress, privToP2wpkhAddress } = await loadAddr(), { addressMatches } = await loadPat();
  const deps = { privToAddress, privToP2wpkhAddress, addressMatches }, P = { type: 'p2wpkh', prefix: 'bc1qw50', suffix: 'f3t4' };
  const ok = await verifyVanityHit({ priv: hex64(1n), addr: B1 }, P, deps);
  assert.equal(ok.ok, true); assert.equal(ok.wif, toWif(hex64(1n)));
  assert.match((await verifyVanityHit({ priv: hex64(1n), addr: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH' }, P, deps)).why, /differs/, 'a legacy address for a bc1q search is refused');
  assert.match((await verifyVanityHit({ priv: hex64(2n), addr: B1 }, P, deps)).why, /differs/);
  assert.match((await verifyVanityHit({ priv: hex64(1n), addr: B1 }, { ...P, suffix: 'f3t5' }, deps)).why, /does not match/);
  assert.match((await verifyVanityHit({ priv: hex64(1n), addr: B1 }, P, { privToAddress, addressMatches })).why, /no reference encoder/);
});

test('bc1q key files say how to import a SegWit key, and are listed', () => {
  const dir = tmp(), wif = toWif(hex64(1n));
  const f = saveVanityKey(dir, { addr: B1, privHex: hex64(1n), wif, prefix: 'bc1qw5', suffix: '', type: 'p2wpkh' }, new Date('2026-03-01T00:00:00Z'));
  const t = fs.readFileSync(f, 'utf8');
  assert.match(t, /type=p2wpkh/); assert.ok(t.includes(`p2wpkh:${wif}`) && t.includes(`wpkh(${wif})`));
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const l = listVanityKeys(dir); assert.equal(l.length, 1); assert.equal(l[0].addr, B1);
});

test('bc1q engine lines: validated, resumed with what is left, throttle never corrupts a vanity line', () => {
  const R = { row: '0'.repeat(39) + '3', bit: 1 }, W = { lo: '1' + '0'.repeat(39), hi: '1' + 'f'.repeat(39) };
  const e = new NativeEngine({ bin: 'x', log: () => {} });
  e.startVanity({ type: 'p2wpkh', mode: 1, windows: [W], rows: [R, R], want: 2 }, 90);
  assert.equal(e.desired, `vanitybech 1 2 90 1 2 ${W.lo} ${W.hi} ${R.row} 1 ${R.row} 1`);
  e._handle({ ev: 'vhit', priv: 'x', addr: 'y' });
  assert.equal(e.desired, `vanitybech 1 1 90 1 2 ${W.lo} ${W.hi} ${R.row} 1 ${R.row} 1`);
  e.setThrottle(40);
  assert.equal(e.desired, `vanitybech 1 1 40 1 2 ${W.lo} ${W.hi} ${R.row} 1 ${R.row} 1`);
  const e2 = new NativeEngine({ bin: 'x', log: () => {} });
  e2.startVanity({ mode: 2, windows: [], residues: ['94814'], sufMod: '195112', want: 1 }, 100); e2.setThrottle(40);
  assert.equal(e2.desired, 'vanityset 2 1 40 195112 0 1 94814', 'the last remainder survives a throttle change');
  const e3 = new NativeEngine({ bin: 'x', log: () => {} });
  e3.startSearch({ rangeStart: '1', rangeEnd: 'ff', pkh: '0'.repeat(40) }); e3.setThrottle(40);
  assert.match(e3.desired, / 40$/);
  for (const bad of [{ type: 'p2wpkh', mode: 2, windows: [], rows: [R], want: 1 }, { type: 'p2wpkh', mode: 3, windows: [], rows: [], want: 1 },
    { type: 'p2wpkh', mode: 3, windows: [W], rows: [R], want: 1 }, { type: 'p2wpkh', mode: 1, windows: [], rows: [], want: 1 },
    { type: 'p2wpkh', mode: 1, windows: [W, W], rows: [], want: 1 }, { type: 'p2wpkh', mode: 3, windows: [], rows: [{ row: '0'.repeat(40), bit: 1 }], want: 1 },
    { type: 'p2wpkh', mode: 3, windows: [], rows: [{ ...R, bit: 2 }], want: 1 }, { type: 'p2wpkh', mode: 3, windows: [], rows: [{ ...R, row: 'zz' }], want: 1 },
    { type: 'p2wpkh', mode: 3, windows: [], rows: Array(61).fill(R), want: 1 }, { type: 'p2wpkh', mode: 3, windows: [], rows: [R], want: 0 },
    { type: 'p2wpkh', mode: 1, windows: [{ lo: W.hi, hi: W.lo }], rows: [], want: 1 }]) {
    assert.throws(() => new NativeEngine({ bin: 'x', log: () => {} }).startVanity(bad), /invalid vanity parameters/, JSON.stringify(bad).slice(0, 80));
  }
});

test('end to end, bc1q, with the real worker: prefix + suffix, verified by the reference bech32 encoder, saved first', { skip: !have && 'build first' }, async (t) => {
  const dir = tmp(), ipc = mkIpc(), sent = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: () => {} });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => ({ isDestroyed: () => false, send: (c, m) => sent.push({ m, files: m.ev === 'vfound' ? fs.readdirSync(path.join(dir, 'vanity-keys')).length : null }) }), isTrustedUrl: () => true, userDataDir: dir });
  await assert.rejects(ipc.call('vanity:start', { type: 'p2wpkh', prefix: 'b', want: 1 }), /cannot appear in a bc1q address/);
  for (const [o, check] of [[{ prefix: 'Q', suffix: 'z', want: 2 }, (a) => a.startsWith('bc1qq') && a.endsWith('z')], [{ suffix: 'k2', want: 1 }, (a) => a.endsWith('k2')]]) {
    sent.length = 0;
    const done = once(eng, (m) => m.ev === 'stopped' && m.kind === 'vanity');
    const r = await ipc.call('vanity:start', { type: 'p2wpkh', ...o });
    assert.equal(r.type, 'p2wpkh');
    await done; await delivered(sent);
    const found = sent.filter((s) => s.m.ev === 'vfound');
    assert.equal(found.length, o.want);
    const { privToP2wpkhAddress } = await loadAddr();
    for (const { m, files } of found) {
      assert.ok(check(m.addr), m.addr); assert.match(m.addr, /^bc1q[02-9ac-hj-np-z]{38}$/);
      assert.equal(await privToP2wpkhAddress(BigInt('0x' + m.priv)), m.addr);
      assert.ok(files >= 1); assert.match(fs.readFileSync(m.file, 'utf8'), /type=p2wpkh/);
    }
  }
  assert.equal((await ipc.call('vanity:list')).length, 3);
});

test('bc1q, real worker killed mid-search: restarted, resumed with what is left, every key verified and saved', { skip: !have && 'build first' }, async (t) => {
  const dir = tmp(), ipc = mkIpc(), sent = [], lines = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, backoffMs: 100, log: () => {} });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  const write = eng._write.bind(eng); eng._write = (l) => { lines.push(l); return write(l); };
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => ({ isDestroyed: () => false, send: (c, m) => sent.push(m) }), isTrustedUrl: () => true, userDataDir: dir });
  const WANT = 5;
  const first = once(eng, (m) => m.ev === 'vhit');
  await ipc.call('vanity:start', { type: 'p2wpkh', prefix: 'q', suffix: 'k2', want: WANT });
  await first;
  const pid = eng.proc.pid;
  const status = once(eng, (m) => m.ev === 'status' && /restarting/.test(m.msg));
  const done = once(eng, (m) => m.ev === 'stopped' && m.kind === 'vanity', 180000);
  eng.proc.kill('SIGKILL');
  assert.match((await status).msg, /resuming/);
  await done; await delivered(sent);
  assert.notEqual(eng.proc.pid, pid, 'a new worker process');
  const starts = lines.filter((l) => l.startsWith('vanitybech '));
  assert.ok(starts.length >= 2, 'the search was sent again after the restart');
  const leftBefore = Number(starts[0].split(' ')[2]), leftAfter = Number(starts.at(-1).split(' ')[2]);
  assert.equal(leftBefore, WANT);
  assert.ok(leftAfter >= 1 && leftAfter < WANT, `resume asks only for what is left (${leftAfter})`);
  assert.equal(starts.at(-1).split(' ').slice(3).join(' '), starts[0].split(' ').slice(3).join(' '), 'same duty, window and rows after the restart');
  const found = sent.filter((m) => m.ev === 'vfound');
  assert.equal(found.length, WANT, 'exactly the keys asked for, none lost or doubled across the restart');
  const { privToP2wpkhAddress } = await loadAddr();
  for (const m of found) {
    assert.match(m.addr, /^bc1qq[02-9ac-hj-np-z]{37}$/); assert.ok(m.addr.endsWith('k2'), m.addr);
    assert.equal(await privToP2wpkhAddress(BigInt('0x' + m.priv)), m.addr);
    assert.match(fs.readFileSync(m.file, 'utf8'), /type=p2wpkh/);
  }
  assert.equal(new Set(found.map((m) => m.addr)).size, found.length, 'no key reported twice');
  assert.equal(sent.filter((m) => m.ev === 'reject').length, 0);
});

test('a kangaroo search holds the GPU too: the vanity tab sees it as busy and cannot start over it', async () => {
  const ipc = mkIpc(), started = [];
  const eng = Object.assign(new EventEmitter(), { kind: 'kangaroo', whenReady: async () => ({ gpu: 'test GPU', selftest: true }), startVanity: (p) => started.push(p), stopSearch() {} });
  setupVanity({ ipcMain: ipc, engine: eng, appDir: ROOT, getVanityWebContents: () => null, isTrustedUrl: () => true, userDataDir: tmp(), loadPattern: loadPat, loadAddress: loadAddr });
  assert.equal((await ipc.call('vanity:info')).puzzleRunning, true);
  await assert.rejects(ipc.call('vanity:start', { prefix: 'Bit', suffix: '', want: 1, type: 'p2pkh' }), /puzzle search is running/);
  assert.equal(started.length, 0);
  eng.kind = null;
  assert.equal((await ipc.call('vanity:info')).puzzleRunning, false);
  await ipc.call('vanity:start', { prefix: 'Bit', suffix: '', want: 1, type: 'p2pkh' });
  assert.equal(started.length, 1);
});

test('a found key can be deleted: asked first, moved to the trash, only files of the keys folder', async () => {
  const { deleteVanityKey, saveVanityKey, keysDir } = require('../electron/vanity');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-vdel-'));
  const f = saveVanityKey(dir, { addr: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', privHex: '1'.padStart(64, '0'), wif: 'KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', prefix: '1Boat' });
  const trashed = [], asked = [];
  const deps = (answer) => ({ trashItem: async (x) => { trashed.push(x); fs.unlinkSync(x); }, confirmDelete: async (a) => { asked.push(a); return answer; } });
  assert.equal(await deleteVanityKey(dir, f, deps(false)), false, 'the user said no');
  assert.ok(fs.existsSync(f)); assert.deepEqual(asked, ['1BoatSLRHtKNngkdXEeobR76b53LETtpyT']);
  assert.equal(await deleteVanityKey(dir, f, deps(true)), true);
  assert.deepEqual(trashed, [f]); assert.ok(!fs.existsSync(f));
  // never anything outside the keys folder, nor a file that is not a vanity key
  const other = path.join(dir, 'FOUND-KEY-x.txt'); fs.writeFileSync(other, 'x');
  const odd = path.join(keysDir(dir), 'notes.txt'); fs.writeFileSync(odd, 'x');
  for (const bad of [other, odd, path.join(keysDir(dir), '..', 'claim-key', 'claim-key.json'), '', null])
    await assert.rejects(deleteVanityKey(dir, bad, deps(true)), /not a vanity key file/, String(bad));
  assert.ok(fs.existsSync(other) && fs.existsSync(odd));
});

test('the delete channel is guarded and wired to a confirmation and the trash', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8'), pre = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
  const vjs = fs.readFileSync(path.join(__dirname, '..', 'electron', 'vanity.js'), 'utf8');
  assert.match(vjs, /ipcMain\.handle\('vanity:delete', guard\(/);
  assert.match(main, /trashItem: \(f\) => shell\.trashItem\(f\)/); assert.match(main, /buttons: \['Cancel', 'Move to trash'\], defaultId: 0, cancelId: 0/);
  assert.match(pre, /remove: \(file\) => ipcRenderer\.invoke\('vanity:delete'/);
});
