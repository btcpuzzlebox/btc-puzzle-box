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
// stand-in for app/src/kangaroo.js resolveCollision: tame distance minus wild distance, nothing for two of a kind
const resolve = (a, b) => (a.type === b.type ? null : a.type === 'tame' ? a.dist - b.dist : b.dist - a.dist);

test('records round-trip: x, kind and signed distance (the kind and sign bits do not touch the distance)', () => {
  for (const [x, t, d] of [[0n, 'tame', 0n], [(1n << 256n) - 1n, 'wild', (1n << 200n) + 5n], [rnd(32), 'tame', rnd(31)], [rnd(32), 'wild', rnd(25)],
                           [rnd(32), 'wild', -rnd(31)], [rnd(32), 'tame', -1n], [rnd(32), 'wild', -((1n << 254n) - 1n)], [rnd(32), 'tame', (1n << 254n) - 1n]]) {
    const b = DpFileStore.encode(x, t, d);
    assert.equal(b.length, REC);
    assert.deepEqual(DpFileStore.decode(b), { x, type: t, dist: d });
  }
  assert.throws(() => DpFileStore.encode(1n, 'tame', 1n << 254n), /out of range/);
  assert.throws(() => DpFileStore.encode(1n, 'wild', -(1n << 254n)), /out of range/);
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
  assert.equal(fs.statSync(file).size, 3001 * REC, 'the meeting that gave a key is stored, a same-kind one is not');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = new DpFileStore({ file, resolve });
  assert.equal(again.load(), 1010n - 7n, 'the key is found again');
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

test('points added after a torn last record line up with the index, and still do after a reload', () => {
  const file = tmp(), x = rnd(32);
  fs.writeFileSync(file, Buffer.concat([DpFileStore.encode(rnd(32), 'wild', 3n), DpFileStore.encode(x, 'tame', 100n), Buffer.alloc(17)]));
  const st = new DpFileStore({ file, resolve });
  assert.equal(st.load(), null);
  const y = rnd(32);
  assert.equal(st.add({ x: y, type: 'tame', dist: 50n }), null);
  assert.deepEqual(st.add({ x: y, type: 'wild', dist: 8n }), { key: 42n }, 'found against the point written after the torn tail');
  assert.deepEqual(st.add({ x, type: 'wild', dist: 40n }), { key: 60n });
  st.close();
  assert.equal(fs.statSync(file).size, 5 * REC, 'the torn bytes are gone');
  const again = new DpFileStore({ file, resolve });
  assert.equal(again.load(), 42n);
  assert.deepEqual(again.add({ x: y, type: 'wild', dist: 8n }), { key: 42n });
  again.close();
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

test('a meeting that cannot be stored still gives its key', () => {
  const file = tmp(), x = rnd(32);
  const st = new DpFileStore({ file, resolve });
  st.add({ x, type: 'tame', dist: 100n });
  fs.closeSync(st.fd);   // every write now fails
  st._find = () => ({ x, type: 'tame', dist: 100n });
  assert.deepEqual(st.add({ x, type: 'wild', dist: 40n }), { key: 60n });
  assert.equal(st.count, 1);
});
