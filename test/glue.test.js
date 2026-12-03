'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setupNative, saveFoundKey } = require('../electron/native-glue');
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
const withPractice = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-'));
  const handlers = {}, sent = [], started = [], logs = [];
  let hits = 0;
  const engine = Object.assign(new EventEmitter(), { whenReady: async () => ({}), startSearch: (o) => started.push(o), stopSearch: () => {}, setThrottle: () => {} });
  const store = createClaimStore({ dir: path.join(dir, 'claims') });
  const claims = createClaimSupervisor({ store, setTimer: () => null });
  setupNative({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, engine,
    getWebContents: () => ({ isDestroyed: () => false, send: (...a) => sent.push(a) }),
    isTrustedUrl: (u) => u.startsWith('http://127.0.0.1:5000/'), userDataDir: dir, log: (l) => logs.push(l), onHit: () => { hits++; },
    claims, puzzleAddress: async (n) => ({ 39: P39.address, 71: T71 })[n] || null, isValidAddress: (a) => a === PAY,
    practiceTarget: async (n) => (n === 39 ? { pkh: P39.pkh, start: P39.start, end: P39.end } : null) });
  const keyFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith('FOUND-KEY-'));
  return { handlers, sent, started, engine, store, keyFiles, hits: () => hits, good: { senderFrame: { url: 'http://127.0.0.1:5000/' } } };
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
