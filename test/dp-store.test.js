'use strict';
// electron/dp-store.js: distinguished points on disk, a compact index in memory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { DpFileStore, REC } = require('../electron/dp-store');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-dps-')), 'p.dpb');
const rnd = (bytes) => BigInt('0x' + randomBytes(bytes).toString('hex'));
const resolve = (s, e) => s - e;   // stand-in: tests check what is passed, not curve maths

test('records round-trip: x, kind and distance (the kind bit does not touch the distance)', () => {
  for (const [x, t, d] of [[0n, 'tame', 0n], [(1n << 256n) - 1n, 'wild', (1n << 200n) + 5n], [rnd(32), 'tame', rnd(31)], [rnd(32), 'wild', rnd(25)]]) {
    const b = DpFileStore.encode(x, t, d);
    assert.equal(b.length, REC);
    assert.deepEqual(DpFileStore.decode(b), { x, type: t, dist: d });
  }
});

test('new points, a same-kind merge, a tame/wild meeting; everything survives a reload', () => {
  const file = tmp();
  const st = new DpFileStore({ file, resolve, initialCapacity: 4 });
  const xs = Array.from({ length: 3000 }, () => rnd(32));
  xs.forEach((x, i) => assert.equal(st.add({ x, type: i % 2 ? 'wild' : 'tame', dist: BigInt(i + 1000) }), null));
  assert.equal(st.size, 3000); assert.equal(st.tame, 1500); assert.equal(st.wild, 1500);
  assert.deepEqual(st.add({ x: xs[10], type: 'tame', dist: 5n }), { same: true }, 'tame met tame');
  assert.deepEqual(st.add({ x: xs[10].toString(16), type: 'wild', dist: '7' }), { key: 1010n - 7n }, 'tame (dist 1010) met wild (dist 7)');
  st.close();
  assert.equal(fs.statSync(file).size, 3000 * REC, 'merges are not stored');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = new DpFileStore({ file, resolve });
  assert.equal(again.load(), null);
  assert.equal(again.size, 3000);
  assert.deepEqual(again.add({ x: xs[11], type: 'tame', dist: 20n }), { key: 20n - 1011n }, 'found against a reloaded point');
  again.close();
});

test('a collision already in the file is found on load; a torn last record is ignored', () => {
  const file = tmp(), x = rnd(32);
  fs.writeFileSync(file, Buffer.concat([DpFileStore.encode(rnd(32), 'wild', 3n), DpFileStore.encode(x, 'tame', 100n), DpFileStore.encode(x, 'wild', 40n), Buffer.alloc(17)]));
  const st = new DpFileStore({ file, resolve });
  assert.equal(st.count, 3, 'the torn 17 bytes are not a record');
  assert.equal(st.load(), 60n);
  st.close();
});

test('32-bit key clashes are told apart by the full x read from disk', () => {
  const file = tmp();
  const st = new DpFileStore({ file, resolve, keyBits: 4 });   // only 16 different keys: almost every point clashes
  const xs = Array.from({ length: 500 }, () => rnd(32));
  xs.forEach((x) => assert.equal(st.add({ x, type: 'tame', dist: 1n }), null));
  assert.equal(st.size, 500);
  xs.forEach((x) => assert.deepEqual(st.add({ x, type: 'tame', dist: 2n }), { same: true }));
  assert.equal(st.add({ x: rnd(32), type: 'wild', dist: 1n }), null, 'a new x is new, whatever its key');
  st.close();
});

test('memory: at most ~21 bytes per point in the index', () => {
  const st = new DpFileStore({ file: tmp(), resolve });
  for (let i = 0; i < 200000; i++) st.add({ x: rnd(32), type: 'tame', dist: 1n });
  const bytes = st.keys.byteLength + st.refs.byteLength;
  assert.ok(bytes / st.size <= 8 / 0.375 + 1e-9, `${(bytes / st.size).toFixed(1)} bytes per point`);
  st.close();
});
