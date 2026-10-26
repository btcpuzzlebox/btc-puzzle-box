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
