'use strict';
// electron/data-folder.js: the data folder of versions before the rename (~/.config/Krackpot) is moved once to
// ~/.config/BTC Puzzle Box, with everything in it; nothing is ever deleted, and a failed move keeps the old folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDataFolder } = require('../electron/data-folder');

const appData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kp-appdata-'));
const put = (f, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

test('the old folder moves once, with the claim key, claims and the page storage inside', () => {
  const a = appData(), old = path.join(a, 'Krackpot'), neu = path.join(a, 'BTC Puzzle Box');
  put(path.join(old, 'claim-key', 'claim-key.json'), '{"npub":"npub1x"}');
  put(path.join(old, 'claims', 'claim-0000000000000001.json'), '{}');
  put(path.join(old, 'Local Storage', 'leveldb', 'CURRENT'), 'MANIFEST');
  put(path.join(old, 'config.json'), '{"port":38713}');
  const logs = [];
  assert.equal(resolveDataFolder(a, { log: (l) => logs.push(l) }), neu);
  assert.ok(!fs.existsSync(old));
  assert.equal(fs.readFileSync(path.join(neu, 'claim-key', 'claim-key.json'), 'utf8'), '{"npub":"npub1x"}');
  assert.ok(fs.existsSync(path.join(neu, 'claims', 'claim-0000000000000001.json')));
  assert.ok(fs.existsSync(path.join(neu, 'Local Storage', 'leveldb', 'CURRENT')));
  assert.match(logs[0], /data folder moved/);
  assert.equal(resolveDataFolder(a), neu, 'second start: nothing to move');
});

test('a fresh install uses the new folder; an empty new folder is set aside, not deleted', () => {
  const a = appData();
  assert.equal(resolveDataFolder(a), path.join(a, 'BTC Puzzle Box'));
  const b = appData();
  put(path.join(b, 'Krackpot', 'config.json'));
  put(path.join(b, 'BTC Puzzle Box', 'Crashpad', 'settings.dat'));   // made by something before the move
  assert.equal(resolveDataFolder(b, { now: () => 42 }), path.join(b, 'BTC Puzzle Box'));
  assert.ok(fs.existsSync(path.join(b, 'BTC Puzzle Box', 'config.json')));
  assert.ok(fs.existsSync(path.join(b, 'BTC Puzzle Box.empty-42', 'Crashpad', 'settings.dat')));
});

test('both hold data: the new one wins and the old one is left alone; a failed move keeps the old folder', () => {
  const a = appData();
  put(path.join(a, 'Krackpot', 'config.json'), 'old'); put(path.join(a, 'BTC Puzzle Box', 'config.json'), 'new');
  assert.equal(resolveDataFolder(a), path.join(a, 'BTC Puzzle Box'));
  assert.equal(fs.readFileSync(path.join(a, 'Krackpot', 'config.json'), 'utf8'), 'old');
  const b = appData();
  put(path.join(b, 'Krackpot', 'claim-key', 'claim-key.json'));
  const failing = { ...fs, renameSync: () => { throw new Error('EXDEV'); } };
  assert.equal(resolveDataFolder(b, { fs: failing }), path.join(b, 'Krackpot'));
  assert.ok(fs.existsSync(path.join(b, 'Krackpot', 'claim-key', 'claim-key.json')));
});

test('move: false (--show-found-key beside a running app) never moves anything: the folder with the data is used', () => {
  const a = appData(), old = path.join(a, 'Krackpot');
  put(path.join(old, 'claims', 'claim-0000000000000001.json'), '{}');
  assert.equal(resolveDataFolder(a, { move: false }), old);
  assert.ok(fs.existsSync(path.join(old, 'claims', 'claim-0000000000000001.json')), 'still where it was');
  assert.ok(!fs.existsSync(path.join(a, 'BTC Puzzle Box')));
  const b = appData();
  put(path.join(b, 'BTC Puzzle Box', 'config.json'), '{}');
  assert.equal(resolveDataFolder(b, { move: false }), path.join(b, 'BTC Puzzle Box'), 'nothing old: the new folder');
});
