'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setupNative, saveFoundKey, keepFoundKey, listFoundKeys, gatherFoundKeys, formatFoundKeys } = require('../electron/native-glue');
const { NativeEngine } = require('../electron/native');

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const handlers = {}; const sent = []; const calls = [];
  const engine = Object.assign(new EventEmitter(), {
    whenReady: async () => ({ gpu: 'Test GPU' }), startSearch: (o) => calls.push(['start', o]),
    stopSearch: () => calls.push(['stop']), setThrottle: (n) => calls.push(['throttle', n]),
  });
  let hitSeen = 0;
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine,
    getWebContents: () => ({ isDestroyed: () => false, send: (...a) => sent.push(a) }),
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: dir, onHit: () => { hitSeen++; } });
  const good = { senderFrame: { url: 'http://127.0.0.1:5000/?console=1' } };
  const evil = { senderFrame: { url: 'https://evil.example/' } };
  return { dir, handlers, sent, calls, engine, good, evil, hits: () => hitSeen };
};

test('untrusted senders are refused on every channel', async () => {
  const t = setup();
  for (const ch of Object.keys(t.handlers)) await assert.rejects(async () => t.handlers[ch](t.evil, {}), /untrusted/);
  await assert.rejects(async () => t.handlers['native:stop']({}), /untrusted/);
  assert.equal(t.calls.length, 0);
});

test('trusted page can start/stop/throttle; parameters are forwarded', async () => {
  const t = setup();
  assert.deepEqual(await t.handlers['native:info'](t.good), { gpu: 'Test GPU' });
  await t.handlers['native:start'](t.good, { rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40), throttle: 50 });
  await t.handlers['native:stop'](t.good); await t.handlers['native:throttle'](t.good, 25);
  assert.deepEqual(t.calls, [['start', { rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40), throttle: 50 }], ['stop'], ['throttle', 25]]);
  await assert.rejects(async () => t.handlers['native:start'](t.good, null), /invalid/);
});

test('events are forwarded; a hit also writes a private safety copy and raises the alert', () => {
  const t = setup();
  t.engine.emit('event', { ev: 'progress', total: '1' });
  t.engine.emit('event', { ev: 'hit', priv: '6ff95d5675a4be277e' });
  assert.equal(t.sent.length, 2); assert.equal(t.sent[0][0], 'native:event'); assert.equal(t.hits(), 1);
  const files = fs.readdirSync(t.dir).filter((f) => f.startsWith('FOUND-KEY-'));
  assert.equal(files.length, 1);
  const st = fs.statSync(path.join(t.dir, files[0]));
  assert.equal(st.mode & 0o777, 0o600, 'owner-only permissions');
  assert.match(fs.readFileSync(path.join(t.dir, files[0]), 'utf8'), /6ff95d5675a4be277e/);
});

test('safety copy never overwrites and rejects non-hex input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const when = new Date('2026-01-01T00:00:00Z');
  assert.ok(saveFoundKey(dir, 'abc123', when));
  assert.throws(() => saveFoundKey(dir, 'def456', when), /EEXIST/);
  assert.equal(saveFoundKey(dir, 'not hex; rm -rf /'), null);
});

// ---- sealed with the login keyring: a fake sealer stands in for it
const kr = (o = {}) => ({ seal: (t) => Buffer.from(t).toString('base64'), open: (b) => Buffer.from(b, 'base64').toString(), ...o });
const when = new Date('2026-01-01T00:00:00Z');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));

test('saveFoundKey with a sealer: the file ends sealed (0600), with the help line and no plain key', () => {
  const dir = tmpDir();
  const f = saveFoundKey(dir, 'abc123', when, kr());
  const t = fs.readFileSync(f, 'utf8');
  assert.match(t, /^private key \(sealed with your login keyring\): YWJjMTIz$/m);
  assert.ok(!/private key \(hex\)/.test(t)); assert.ok(!t.includes('abc123'));
  assert.match(t, /Show found key/); assert.match(t, /--show-found-key/);
  assert.match(t, /may be the only copy of the key/);   // after the claim the app itself keeps only a fingerprint
  assert.match(t, /^saved: 2026/m);   // when it was written: at the end of an older claim that is long after the key was found
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(f)], 'no temp file left');
});

test('saveFoundKey with a failing sealer stays plain and says so; with none it behaves as before', () => {
  const logs = [];
  const f = saveFoundKey(tmpDir(), 'abc123', when, kr({ open: () => 'nope' }), (l) => logs.push(l));
  assert.match(fs.readFileSync(f, 'utf8'), /^private key \(hex\): abc123$/m); assert.equal(logs.length, 1);
  const g = saveFoundKey(tmpDir(), 'abc123', when, kr({ seal: () => { throw new Error('locked'); } }));
  assert.match(fs.readFileSync(g, 'utf8'), /^private key \(hex\): abc123$/m);
  const h = saveFoundKey(tmpDir(), 'abc123', when);
  assert.match(fs.readFileSync(h, 'utf8'), /^private key \(hex\): abc123$/m);
  assert.ok(!/Show found key/.test(fs.readFileSync(h, 'utf8')));
  assert.equal(fs.statSync(h).mode & 0o777, 0o600);
});

test('listFoundKeys reads plain and sealed files, and marks one that will not open; nothing is changed', () => {
  const dir = tmpDir();
  const a = saveFoundKey(dir, 'aaa111', new Date('2026-01-01T00:00:00Z'));
  const b = saveFoundKey(dir, 'bbb222', new Date('2026-01-02T00:00:00Z'), kr());
  const before = fs.readFileSync(b, 'utf8');
  const l = listFoundKeys(dir, kr());
  assert.deepEqual(l.map((e) => [e.file, e.key, e.ok, e.sealed]), [[a, 'aaa111', true, false], [b, 'bbb222', true, true]]);
  const locked = listFoundKeys(dir, kr({ open: () => { throw new Error('locked'); } }));
  assert.deepEqual(locked.map((e) => [e.key, e.ok]), [['aaa111', true], [null, false]]);
  assert.deepEqual(listFoundKeys(dir, null).map((e) => e.ok), [true, false]);
  assert.equal(fs.readFileSync(b, 'utf8'), before);
  assert.deepEqual(listFoundKeys(path.join(dir, 'missing'), null), []);
  assert.match(formatFoundKeys(locked), /private key \(hex\): aaa111/); assert.match(formatFoundKeys(locked), /could not open it here/);
  assert.ok(!formatFoundKeys(locked).includes('bbb222'));
});

// ---- Windows: the DPAPI sealer from electron/key-sealer.js, over a fake safeStorage
const { makeSealer } = require('../electron/key-sealer');
const dpapi = (o = {}) => makeSealer({ platform: 'win32', safeStorage: {
  isEncryptionAvailable: () => true, getSelectedStorageBackend: () => { throw new Error('Linux only'); },
  encryptString: (t) => Buffer.from(`DPAPI:${t}`), decryptString: (b) => b.toString().replace(/^DPAPI:/, ''), ...o } });

test('saveFoundKey with the Windows sealer: no hex key left, the Windows line and help, 0600', () => {
  const dir = tmpDir();
  const f = saveFoundKey(dir, 'abc123', when, dpapi());
  const t = fs.readFileSync(f, 'utf8');
  assert.match(t, /^private key \(sealed with your Windows account\): [A-Za-z0-9+/=]+$/m);
  assert.ok(!/private key \(hex\)/.test(t)); assert.ok(!t.includes('abc123')); assert.ok(!/login keyring/.test(t));
  assert.match(t, /sealed to your Windows account \(only you, on this computer, can open it\)/);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(f)], 'no temp file left');
  assert.deepEqual(listFoundKeys(dir, dpapi()).map((e) => [e.key, e.ok, e.sealed]), [['abc123', true, true]]);
});

test('Windows: a seal that fails its check leaves the file plain; a sealed file that will not open is ok:false and unchanged', () => {
  const logs = [];
  const f = saveFoundKey(tmpDir(), 'abc123', when, dpapi({ decryptString: () => 'other' }), (l) => logs.push(l));
  assert.match(fs.readFileSync(f, 'utf8'), /^private key \(hex\): abc123$/m); assert.equal(logs.length, 1);
  const dir = tmpDir();
  const g = saveFoundKey(dir, 'abc123', when, dpapi());
  const before = fs.readFileSync(g, 'utf8');
  const l = listFoundKeys(dir, dpapi({ decryptString: () => { throw new Error('password reset'); } }));
  assert.deepEqual(l.map((e) => [e.key, e.ok, e.sealed]), [[null, false, true]]);
  assert.equal(fs.readFileSync(g, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(g)]);
  const { sealerLabel } = require('../electron/key-sealer');
  assert.match(formatFoundKeys(l, sealerLabel('dpapi')), /your Windows account could not open it here/);
});

test('listFoundKeys still reads a file written by the old Linux code', () => {
  const dir = tmpDir(), f = path.join(dir, 'FOUND-KEY-2026-01-01T00-00-00-000Z.txt');
  fs.writeFileSync(f, 'BTC Puzzle Box found a key that matches the target address.\nprivate key (sealed with your login keyring): YWJjMTIz\n' +
    'found: 2026-01-01T00:00:00.000Z\nThe key is sealed with your login keyring: this file alone does not open it.\n', { mode: 0o600 });
  assert.deepEqual(listFoundKeys(dir, kr()).map((e) => [e.key, e.ok, e.sealed]), [['abc123', true, true]]);
  assert.deepEqual(listFoundKeys(dir, null).map((e) => [e.key, e.ok, e.sealed]), [[null, false, true]]);
});

test('gatherFoundKeys adds sealed claim records (opened or not) with their puzzle and address', () => {
  const dir = tmpDir(), cdir = path.join(dir, 'claims');
  const T71 = '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU', PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  const store = createClaimStore({ dir: cdir, sealer: kr() });
  const r = store.begin({ priv: '4c5ce114686a1336e07', puzzle: 71, address: T71, payout: PAY, source: 'page' });
  saveFoundKey(dir, '4c5ce114686a1336e07', when, kr());
  const l = gatherFoundKeys({ dir, sealer: kr(), store });
  assert.equal(l.length, 1, 'the file and the record are one key');
  assert.deepEqual([l[0].key, l[0].puzzle, l[0].address], ['4c5ce114686a1336e07', 71, T71]);
  const locked = kr({ open: () => { throw new Error('locked'); } });
  const lockedStore = createClaimStore({ dir: cdir, sealer: locked });
  const l2 = gatherFoundKeys({ dir, sealer: locked, store: lockedStore });
  assert.ok(l2.every((e) => !e.ok)); assert.ok(l2.some((e) => e.file === store.fileOf(r.id) || e.file.includes('FOUND-KEY')));
  assert.ok(formatFoundKeys(l2).includes(path.basename(store.fileOf(r.id))) || formatFoundKeys(l2).includes('FOUND-KEY'));
});

test('live throttle change is remembered for a post-crash resume', () => {
  const eng = new NativeEngine({ bin: '/x', log: () => {} });
  eng.startSearch({ rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40), throttle: 100 });
  eng.setThrottle(40);
  assert.match(eng.desired, / 40$/);
});

// ---- claims in progress (electron/claim-supervisor.js wired into the glue)
const { createClaimStore } = require('../electron/claim-store');
const { createClaimSupervisor } = require('../electron/claim-supervisor');
const T71 = '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU', T135 = '16RGFo6hjq9ym6Pj7N5H7L1NR1rVPJyw2v';
const PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', OTHER = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const withClaims = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const handlers = {}, sent = [], logs = [];
  const engine = Object.assign(new EventEmitter(), { whenReady: async () => ({}), startSearch: () => {}, stopSearch: () => {}, setThrottle: () => {} });
  const store = createClaimStore({ dir: path.join(dir, 'claims') });
  const claims = createClaimSupervisor({ store, setTimer: () => null });
  const runner = { run: null, start: async (t) => ({ started: t.puzzle }), stop: () => {} };
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, runner,
    kangarooTarget: async (n) => (n === 135 ? { puzzle: 135, pubkey: '02aa', start: 1n, end: 2n } : null),
    getWebContents: () => ({ isDestroyed: () => false, send: (...a) => sent.push(a) }),
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: dir, log: (l) => logs.push(l),
    claims, puzzleAddress: async (n) => ({ 71: T71, 135: T135 })[n] || null,
    isValidAddress: (a) => a === PAY || a === OTHER });
  return { dir, handlers, sent, logs, engine, claims, store, good: { senderFrame: { url: 'http://127.0.0.1:5000/' } } };
};
const start71 = { rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40), throttle: 100, puzzle: 71 };

test('claims: a search needs the puzzle and a valid payout address', async () => {
  const t = withClaims();
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start71, payout: '' }), /valid payout address/);
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start71, payout: 'nope' }), /valid payout address/);
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start71, puzzle: undefined, payout: PAY }), /puzzle/);
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start71, puzzle: 99, payout: PAY }), /not known/);
  await assert.rejects(async () => t.handlers['native:start-kangaroo'](t.good, { puzzle: 135, payout: '' }), /valid payout address/);
});

test('claims: a key found becomes a record with the context of its search, before the page hears of it', async () => {
  const t = withClaims();
  await t.handlers['native:start'](t.good, { ...start71, payout: PAY });
  t.engine.emit('event', { ev: 'hit', priv: '4c5ce114686a1336e07' });
  const [r] = t.store.active();
  assert.equal(r.state, 'unverified'); assert.equal(r.puzzle, 71); assert.equal(r.address, T71); assert.equal(r.payout, PAY); assert.equal(r.source, 'scan');
  assert.ok(fs.readdirSync(t.dir).some((f) => f.startsWith('FOUND-KEY-')), 'the safety copy is written too');
  assert.equal(t.sent.at(-1)[1].ev, 'hit', 'and the page still gets the hit');
  // a vanity hit is not a prize: no record
  t.engine.emit('event', { ev: 'hit', priv: '99', kind: 'vanity' });
  assert.equal(t.store.active().length, 1);
});

test('claims: the payout is the one of the search that found it; a kangaroo hit is recorded as such', async () => {
  const t = withClaims();
  await t.handlers['native:start'](t.good, { ...start71, payout: PAY });
  await t.handlers['native:start-kangaroo'](t.good, { puzzle: 135, payout: OTHER });   // a new search replaces the context
  t.engine.emit('event', { ev: 'hit', priv: 'abc', kind: 'kangaroo' });
  const [r] = t.store.active();
  assert.equal(r.puzzle, 135); assert.equal(r.address, T135); assert.equal(r.payout, OTHER); assert.equal(r.source, 'kangaroo');
});

test('claims: a record that cannot be written does not stop the safety copy or the page', async () => {
  const t = withClaims();
  await t.handlers['native:start'](t.good, { ...start71, payout: PAY });
  t.claims.onHit = () => { throw new Error('disk full'); };
  t.engine.emit('event', { ev: 'hit', priv: '77' });
  assert.ok(t.logs.some((l) => /could not write the claim record: disk full/.test(l)));
  assert.ok(fs.readdirSync(t.dir).some((f) => f.startsWith('FOUND-KEY-')));
  assert.equal(t.sent.at(-1)[1].ev, 'hit');
});

// ---- the practice puzzle (#39, already solved): searched like any other, never claimed
const P39 = { address: '122AJhKLEfkFBaGAd84pLp1kfE7xK3GdT8', pkh: 'b'.repeat(40), start: 1n << 38n, end: (1n << 39n) - 1n };
const withPractice = (sealer = null) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const handlers = {}, sent = [], started = [], logs = [];
  let hits = 0;
  const engine = Object.assign(new EventEmitter(), { whenReady: async () => ({}), startSearch: (o) => started.push(o), stopSearch: () => {}, setThrottle: () => {} });
  const store = createClaimStore({ dir: path.join(dir, 'claims'), sealer });
  const claims = createClaimSupervisor({ store, setTimer: () => null });
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, sealer,
    getWebContents: () => ({ isDestroyed: () => false, send: (...a) => sent.push(a) }),
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: dir, log: (l) => logs.push(l), onHit: () => { hits++; },
    claims, puzzleAddress: async (n) => ({ 39: P39.address, 71: T71 })[n] || null, isValidAddress: (a) => a === PAY,
    practiceTarget: async (n) => (n === 39 ? { pkh: P39.pkh, start: P39.start, end: P39.end } : null) });
  const keyFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith('FOUND-KEY-'));
  return { dir, handlers, sent, started, engine, store, keyFiles, hits: () => hits, good: { senderFrame: { url: 'http://127.0.0.1:5000/' } } };
};
const start39 = { rangeStart: P39.start.toString(16), rangeEnd: P39.end.toString(16), pkh: P39.pkh, throttle: 100, puzzle: 39, payout: PAY };

test('practice: Start needs a payout address, like any puzzle', async () => {
  const t = withPractice();
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start39, payout: '' }), /valid payout address/);
  await t.handlers['native:start'](t.good, start39);
  assert.equal(t.started.length, 1);
});

test('practice: a key found is saved, announced and passed to the page, but makes no claim', async () => {
  const t = withPractice();
  await t.handlers['native:start'](t.good, start39);
  t.engine.emit('event', { ev: 'hit', priv: '4b5f8303e9' });
  assert.equal(t.store.active().length, 0);
  assert.equal(t.keyFiles().length, 1);
  assert.equal(t.hits(), 1);
  assert.equal(t.sent.at(-1)[1].ev, 'hit');
});

test('practice: with the Windows sealer a key found is sealed in its file, and still makes no claim', async () => {
  const t = withPractice(dpapi());
  await t.handlers['native:start'](t.good, start39);
  t.engine.emit('event', { ev: 'hit', priv: '4b5f8303e9' });
  assert.equal(t.store.active().length, 0);
  const cdir = path.join(t.dir, 'claims');
  assert.deepEqual(fs.existsSync(cdir) ? fs.readdirSync(cdir).filter((n) => n.startsWith('claim-')) : [], [], 'no claim record');
  const [f] = t.keyFiles();
  const text = fs.readFileSync(path.join(t.dir, f), 'utf8');
  assert.match(text, /sealed with your Windows account/); assert.ok(!text.includes('4b5f8303e9'));
  assert.equal(t.hits(), 1);
});

test('practice: calling a search practice cannot silence a real target', async () => {
  const t = withPractice();
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start39, pkh: 'a'.repeat(40) }), /practice/);
  await assert.rejects(async () => t.handlers['native:start'](t.good, { ...start39, rangeEnd: 'f'.repeat(18) }), /practice/);
  assert.equal(t.started.length, 0);
});

test('practice: a real key found after a practice run is still claimed in full', async () => {
  const t = withPractice();
  await t.handlers['native:start'](t.good, start39);
  await t.handlers['native:start'](t.good, { ...start71, payout: PAY });
  t.engine.emit('event', { ev: 'hit', priv: '4c5ce114686a1336e07' });
  assert.equal(t.store.active()[0].puzzle, 71);
  assert.equal(t.keyFiles().length, 1); assert.equal(t.hits(), 1);
  // and a late practice key does not become a claim against #71
  t.engine.emit('event', { ev: 'hit', priv: '4b5f8303e9' });
  assert.equal(t.store.active().length, 1);
});

test('stopOnPageGone: stops the attached runner, else the engine that has a kind, else nothing', () => {
  const { stopOnPageGone } = require('../electron/native-glue');
  const log = [];
  const engine = (kind) => ({ kind, stopSearch: () => log.push('engine') });
  stopOnPageGone({ engine: engine('puzzle'), runner: { run: {}, stop: () => log.push('runner') } });
  stopOnPageGone({ engine: engine('vanity'), runner: { run: null, stop: () => log.push('runner') } });
  stopOnPageGone({ engine: engine('puzzle'), runner: null });
  stopOnPageGone({ engine: engine(null), runner: { run: null, stop: () => log.push('runner') } });
  stopOnPageGone({ engine: engine(null), runner: null });
  assert.deepEqual(log, ['runner', 'engine', 'engine']);
});

test('native:start with an attached runner releases it (no stop to the GPUs); a following native:stop stops the engine', async () => {
  const handlers = {}; const log = [];
  const engine = Object.assign(new EventEmitter(), { kind: null, whenReady: async () => ({}), startSearch: () => { log.push('start'); engine.kind = 'puzzle'; },
    stopSearch: () => log.push('stop'), setThrottle: () => {} });
  const runner = { run: {}, release: () => { log.push('release'); runner.run = null; }, stop: () => log.push('runner.stop'), stats: () => null };
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, runner, getWebContents: () => null,
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: os.tmpdir() });
  const good = { senderFrame: { url: 'http://127.0.0.1:5000/' } };
  await handlers['native:start'](good, { rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40) });
  await handlers['native:stop'](good);
  assert.deepEqual(log, ['release', 'start', 'stop']);
});

test('native:start and native:start-kangaroo wait for a stop still being answered before they start', async () => {
  const handlers = {}; const log = []; let answer;
  const engine = Object.assign(new EventEmitter(), { kind: null, whenReady: async () => ({}), startSearch: () => log.push('start'),
    stopSearch: () => {}, setThrottle: () => {}, whenStopped: () => { log.push('wait'); return new Promise((r) => { answer = () => { log.push('answered'); r(); }; }); } });
  const runner = { run: null, start: async () => { log.push('kangaroo'); return null; }, stats: () => null };
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, runner, getWebContents: () => null,
    kangarooTarget: async () => ({ puzzle: 135 }),
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: os.tmpdir() });
  const good = { senderFrame: { url: 'http://127.0.0.1:5000/' } };
  const s = handlers['native:start'](good, { rangeStart: '40', rangeEnd: '7f', pkh: 'a'.repeat(40) });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['wait'], 'nothing is started while the stop is pending');
  answer(); await s;
  const k = handlers['native:start-kangaroo'](good, { puzzle: 135 });
  await new Promise((r) => setImmediate(r)); answer(); await k;
  assert.deepEqual(log, ['wait', 'answered', 'start', 'wait', 'answered', 'kangaroo']);
});

// ---- one file per key (keepFoundKey), whichever engine found it
const foundFiles = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('FOUND-KEY-')).sort();
const at = (day) => new Date(`2026-02-0${day}T00:00:00Z`);

test('keepFoundKey: one file per key, however the key is written; a deleted one is written again', () => {
  for (const sealer of [null, kr()]) {
    const dir = tmpDir(), logs = [];
    const f = keepFoundKey(dir, 'abc123', at(1), sealer, (l) => logs.push(l));
    for (const same of ['abc123', 'ABC123', 'abc123'.padStart(64, '0'), '0abc123']) assert.equal(keepFoundKey(dir, same, at(2), sealer), f);
    assert.deepEqual(foundFiles(dir), [path.basename(f)]);
    assert.equal(logs.filter((l) => /key safety copy written/.test(l)).length, 1);
    assert.notEqual(keepFoundKey(dir, 'abc124', at(3), sealer), f, 'another key: its own file');
    fs.unlinkSync(f);
    const g = keepFoundKey(dir, 'abc123', at(4), sealer);
    assert.ok(fs.existsSync(g)); assert.equal(foundFiles(dir).length, 2);
    assert.equal(keepFoundKey(dir, 'not hex', at(5), sealer), null);
    assert.equal(foundFiles(dir).length, 2);
  }
});

test('keepFoundKey: a file that cannot be opened or read does not count', () => {
  const dir = tmpDir();
  const sealed = keepFoundKey(dir, 'abc123', at(1), kr());
  const locked = kr({ open: () => { throw new Error('locked'); } });
  const plain = keepFoundKey(dir, 'abc123', at(2), locked);
  assert.notEqual(plain, sealed); assert.match(fs.readFileSync(plain, 'utf8'), /^private key \(hex\): abc123$/m);
  fs.writeFileSync(plain, 'private key (hex): \n');
  const third = keepFoundKey(dir, 'abc123', at(3), locked);
  assert.equal(foundFiles(dir).length, 3); assert.match(fs.readFileSync(third, 'utf8'), /abc123/);
});

test('saveFoundKey: the file and its folder are synced, plain and sealed; a file not written whole is taken away', (t) => {
  const dir = tmpDir(), real = fs.fsyncSync, synced = [];
  t.mock.method(fs, 'fsyncSync', (fd) => { synced.push(fs.fstatSync(fd).isDirectory() ? 'folder' : 'file'); return real(fd); });
  saveFoundKey(dir, 'abc123', at(1));
  assert.deepEqual(synced.splice(0), ['file', 'folder']);
  // not with writeSync, which takes a short write for a whole one: the sealed text replaces the plain one
  const short = t.mock.method(fs, 'writeSync', () => 0);
  saveFoundKey(dir, 'def456', at(2), kr());
  short.mock.restore();
  assert.deepEqual(synced, ['file', 'folder', 'file', 'folder']);
  assert.deepEqual(listFoundKeys(dir, kr()).map((e) => [e.key, e.sealed]), [['abc123', false], ['def456', true]]);
  const write = fs.writeFileSync;
  const half = t.mock.method(fs, 'writeFileSync', (to, text, ...rest) => { write(to, String(text).slice(0, 120), ...rest); throw new Error('ENOSPC: no space left on device'); });
  assert.throws(() => keepFoundKey(dir, '777', at(3)), /ENOSPC/);
  half.mock.restore();
  assert.equal(foundFiles(dir).length, 2);
});

test('keepFoundKey: a file that did not sync, or could not be sealed, stays, and is written once more before it counts', (t) => {
  const dir = tmpDir(), real = fs.fsyncSync, kinds = () => listFoundKeys(dir, kr()).map((e) => [e.key, e.sealed]);
  let bad = true;
  t.mock.method(fs, 'fsyncSync', (fd) => { if (bad) throw new Error('EIO: i/o error, fsync'); return real(fd); });
  assert.throws(() => keepFoundKey(dir, 'abc123', at(1), kr()), /EIO/);
  assert.deepEqual(kinds(), [['abc123', false]], 'it may be the only copy of the key');
  assert.throws(() => keepFoundKey(dir, 'abc123', at(2), kr()), /EIO/, 'it can be read, but may not be on disk');
  const write = fs.writeFileSync, full = t.mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC: no space left on device'); });
  assert.throws(() => keepFoundKey(dir, 'abc123', at(2), kr()), /ENOSPC/);
  full.mock.restore();
  assert.equal(fs.writeFileSync, write);
  assert.deepEqual(kinds(), [['abc123', false]], 'still one file, with the key in it');
  bad = false;
  keepFoundKey(dir, '000ABC123', at(3), kr());
  assert.deepEqual(kinds(), [['abc123', true]]);
  // another program holds the plain file, so the sealed text cannot replace it: tried again the next time
  const held = t.mock.method(fs, 'renameSync', () => { throw new Error('EPERM: operation not permitted, rename'); });
  const f = keepFoundKey(dir, 'def456', at(4), kr());
  assert.deepEqual(kinds()[1], ['def456', false]);
  held.mock.restore();
  const locked = t.mock.method(fs, 'openSync', () => { throw new Error('EBUSY: resource busy or locked, open'); });
  assert.equal(keepFoundKey(dir, 'def456', at(5), kr()), f, 'the key is on disk: that it is still plain stops nothing');
  locked.mock.restore();
  assert.deepEqual(kinds()[1], ['def456', false]);
  assert.equal(keepFoundKey(dir, 'def456', at(5), kr()), f);
  assert.deepEqual(kinds(), [['abc123', true], ['def456', true]]);
  const done = fs.readFileSync(f, 'utf8');
  keepFoundKey(dir, 'def456', at(6), kr());
  assert.equal(fs.readFileSync(f, 'utf8'), done, 'a finished file is left as it is');
});

test('claims: a native key gets exactly one file, with the store asking for it too', async () => {
  const dir = tmpDir(), handlers = {}, logs = [];
  const engine = Object.assign(new EventEmitter(), { whenReady: async () => ({}), startSearch: () => {}, stopSearch: () => {}, setThrottle: () => {} });
  const asked = [];
  const store = createClaimStore({ dir: path.join(dir, 'claims'), keepKey: (k) => { asked.push(k); keepFoundKey(dir, k); } });
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, getWebContents: () => null, isTrustedUrl: () => true, userDataDir: dir, log: (l) => logs.push(l),
    claims: createClaimSupervisor({ store, setTimer: () => null }), puzzleAddress: async () => T71, isValidAddress: () => true });
  await handlers['native:start']({ senderFrame: { url: 'x' } }, { ...start71, payout: PAY });
  engine.emit('event', { ev: 'hit', priv: '0006FF95D' });
  assert.deepEqual(asked, ['6ff95d']);
  assert.equal(foundFiles(dir).length, 1);
  assert.ok(!logs.some((l) => /could not write/.test(l)), logs.join('\n'));
});

test('gatherFoundKeys shows a plain claim record with no FOUND-KEY file, and lists a key only once when a file holds it', () => {
  const dir = tmpDir(), store = createClaimStore({ dir: path.join(dir, 'claims') });
  const r = store.begin({ priv: '4c5ce114686a1336e07', puzzle: 71, address: T71, payout: PAY, source: 'page' });
  assert.deepEqual(gatherFoundKeys({ dir, store }), [{ file: store.fileOf(r.id), key: '4c5ce114686a1336e07', ok: true, sealed: false, puzzle: 71, address: T71 }]);
  const file = saveFoundKey(dir, '4c5ce114686a1336e07', when);
  assert.deepEqual(gatherFoundKeys({ dir, store }).map((e) => e.file), [file]);
});

test('claims: onHit is told whether the key is on disk', async () => {
  const run = async ({ keep = true, record = 'ok' }) => {
    const dir = tmpDir(), handlers = {}, told = [];
    const engine = Object.assign(new EventEmitter(), { whenReady: async () => ({}), startSearch: () => {}, stopSearch: () => {}, setThrottle: () => {} });
    const claims = createClaimSupervisor({ store: createClaimStore({ dir: path.join(dir, 'claims') }), setTimer: () => null });
    if (record === 'failed') claims.onHit = () => { throw new Error('disk full'); };
    if (record === 'ended') claims.onHit = () => ({ id: 'x', state: 'accepted' });
    // the FOUND-KEY file cannot be written: its folder is a file
    const userDataDir = keep ? dir : path.join(dir, 'file');
    if (!keep) fs.writeFileSync(userDataDir, '');
    setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine, getWebContents: () => null, isTrustedUrl: () => true, userDataDir,
      claims, puzzleAddress: async () => T71, isValidAddress: () => true, onHit: (o) => told.push(o) });
    await handlers['native:start']({ senderFrame: { url: 'x' } }, { ...start71, payout: PAY });
    engine.emit('event', { ev: 'hit', priv: '77' });
    return told;
  };
  assert.deepEqual(await run({}), [{ saved: true }]);
  assert.deepEqual(await run({ record: 'failed' }), [{ saved: true }], 'the file alone');
  assert.deepEqual(await run({ keep: false }), [{ saved: true }], 'the record alone');
  assert.deepEqual(await run({ keep: false, record: 'failed' }), [{ saved: false }]);
  assert.deepEqual(await run({ keep: false, record: 'ended' }), [{ saved: false }]);
});
