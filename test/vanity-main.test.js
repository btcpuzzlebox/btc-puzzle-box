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
const BIN = path.join(ROOT, 'native', 'build', 'krackpot-cpu');
const have = fs.existsSync(BIN);
const ARGS = ['--threads', '8', '--chunk-batches', '2'];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kp-vanity-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (eng, pred, ms = 90000) => new Promise((res, rej) => {
  const t = setTimeout(() => { eng.off('event', h); rej(new Error('timeout')); }, ms);
  const h = (m) => { if (pred(m)) { clearTimeout(t); eng.off('event', h); res(m); } };
  eng.on('event', h);
});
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

test('end to end with the real worker: recomputed plan, verified keys saved to files BEFORE the page hears of them', { skip: !have && 'build native/build/krackpot-cpu first' }, async () => {
  const dir = tmp(), ipc = mkIpc(), sent = [], logs = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: (l) => logs.push(l) });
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
  await done; await sleep(200);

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
  await eng.shutdown();
});

test('a vanity search stops on request, and its late "stopped" cannot end a puzzle search that follows', { skip: !have && 'build first' }, async () => {
  const dir = tmp(), ipc = mkIpc(), sent = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: () => {} });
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
  eng.stopSearch(); await eng.shutdown();
});

test('after a crash a vanity search resumes asking only for what is left', () => {
  const eng = new NativeEngine({ bin: 'x', log: () => {} });
  eng.startVanity({ mode: 2, plo: '-', phi: '-', sufMod: '3364', sufRes: '5', want: 3 }, 80);
  assert.equal(eng.desired, 'vanity 2 - - 3364 5 3 80');
  eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' });
  assert.equal(eng.desired, 'vanity 2 - - 3364 5 2 80');
  eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' }); eng._handle({ ev: 'vhit', priv: 'x', addr: 'y' });
  assert.equal(eng.desired, 'vanity 2 - - 3364 5 1 80');       // never asks for zero
  for (const bad of [null, { mode: 3 }, { mode: 1, plo: 'zz', phi: 'zz', sufMod: '0', sufRes: '0', want: 1 }, { mode: 2, plo: '-', phi: '-', sufMod: '58;x', sufRes: '0', want: 1 }, { mode: 2, plo: '-', phi: '-', sufMod: '58', sufRes: '1', want: 0 }]) {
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
