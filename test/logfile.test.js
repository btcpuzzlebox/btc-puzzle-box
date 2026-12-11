'use strict';
// electron/logfile.js, the nativeFallback rule in electron/config.js and the claim-key reminder timing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogFile, tee } = require('../electron/logfile');
const { nativeFallbackActive } = require('../electron/config');
const { backupNagDue } = require('../electron/claim-key-backup');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pb-log-'));

test('writes timestamped, redacted lines', () => {
  const dir = tmp();
  const log = createLogFile({ dir, redact: (s) => s.replace(/secret/g, '<hidden>'), now: () => new Date('2026-12-11T10:00:00Z') });
  log.write('INFO', ['hit secret value']);
  assert.strictEqual(log.readAll(), '2026-12-11T10:00:00.000Z INFO hit <hidden> value\n');
});

test('rotates and keeps at most `keep` old files, oldest first in readAll', () => {
  const dir = tmp();
  const log = createLogFile({ dir, maxBytes: 200, keep: 2 });
  for (let i = 0; i < 40; i++) log.write('INFO', [`line ${i}`]);
  assert.ok(log.files().length <= 3);
  const all = log.readAll();
  assert.ok(all.includes('line 39'));
  assert.ok(all.indexOf('line 30') < all.indexOf('line 39'));
});

test('never throws when the folder cannot be written', () => {
  const dir = path.join(tmp(), 'f');
  fs.writeFileSync(dir, 'a file, not a folder');
  const log = createLogFile({ dir: path.join(dir, 'logs') });
  assert.doesNotThrow(() => log.write('ERROR', ['x']));
});

test('tee copies console output and still prints it', () => {
  const lines = [];
  const fake = { log: (...a) => lines.push(a.join(' ')), warn: () => {}, error: () => {} };
  const written = [];
  tee({ write: (l, a) => written.push([l, a.join(' ')]) }, fake);
  fake.log('hello');
  assert.deepStrictEqual(lines, ['hello']);
  assert.deepStrictEqual(written, [['INFO', 'hello']]);
});

test('native fallback holds only in auto mode and for the version that failed', () => {
  const cfg = { nativeFallback: true, nativeFallbackVersion: '5.0.0' };
  assert.strictEqual(nativeFallbackActive(cfg, '5.0.0', 'auto'), true);
  assert.strictEqual(nativeFallbackActive(cfg, '5.0.1', 'auto'), false);
  assert.strictEqual(nativeFallbackActive(cfg, '5.0.0', 'native'), false);
  assert.strictEqual(nativeFallbackActive({ nativeFallback: false }, '5.0.0', 'auto'), false);
});

test('claim key reminder is due at most once a day', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.strictEqual(backupNagDue(null, now), true);
  assert.strictEqual(backupNagDue('2026-12-11T00:00:00Z', now), false);
  assert.strictEqual(backupNagDue('2026-12-10T11:00:00Z', now), true);
});
