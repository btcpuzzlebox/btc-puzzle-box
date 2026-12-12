'use strict';
// electron/kangaroo-runner.js with an EnginePool of two REAL CPU workers (as two GPUs): finds a planted key, keeps
// the distinguished points on disk, resumes from them, and never mixes a store made with other parameters.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EnginePool } = require('../electron/engine-pool');
const { KangarooRunner } = require('../electron/kangaroo-runner');
const { DpFileStore, REC } = require('../electron/dp-store');

const BIN = path.join(__dirname, '..', 'native', 'build', 'puzzlebox-cpu');
const have = fs.existsSync(BIN);
const secp = () => import(pathToFileURL(path.join(__dirname, '..', 'app', 'src', 'reference', 'secp.js')).href);
const compressed = (s, P) => (P[1] & 1n ? '03' : '02') + P[0].toString(16).padStart(64, '0');
// (the workers run four CPU threads each: the kangaroo trace is the same as with one)
const pool2 = () => new EnginePool({ bin: BIN, args: ['--threads', '16', '--cpu-threads', '4'], devices: [{ index: 0, name: 'cpu A' }, { index: 1, name: 'cpu B' }], log: () => {}, statsEveryMs: 0 });
const ready = async (pool) => { await pool.start(); for (let i = 0; i < 600 && !pool.gpuList().every((g) => g.state === 'ready'); i++) await new Promise((r) => setTimeout(r, 100)); };
const waitFor = (pool, pred, ms = 90000) => new Promise((res, rej) => { const t = setTimeout(() => { pool.off('event', h); rej(new Error('timeout')); }, ms); t.unref(); const h = (m) => { if (pred(m)) { clearTimeout(t); pool.off('event', h); res(m); } }; pool.on('event', h); });

test('two workers find a planted key; the store is on disk; a stored collision is found on resume', { skip: !have && 'build first', timeout: 240000 }, async (t) => {
  const s = await secp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const start = 1n << 35n, end = (1n << 36n) - 1n, k = start + 0x2468ace13n, pubkey = compressed(s, s.scalarMul(k));
  const pool = pool2(); t.after(() => pool.shutdown());
  await ready(pool);
  assert.deepEqual(pool.kangaroosPerGpu().map((g) => g.kangaroos), [512, 512]);
  const runner = new KangarooRunner({ pool, dir, flushMs: 0, statsMs: 200, checkEvery: 16 });
  const stats = waitFor(pool, (m) => m.ev === 'kstats' && m.dps > 0);
  const hit = waitFor(pool, (m) => m.ev === 'hit');
  const st0 = await runner.start({ puzzle: 36, pubkey, start, end });
  assert.equal(st0.kangaroos, 1024, 'the walk is sized for both GPUs');
  const lib = await import(pathToFileURL(path.join(__dirname, '..', 'app', 'src', 'kangaroo.js')).href);
  const st = await stats; assert.ok(st.rate >= 0); assert.equal(st.expected, ((14n * lib.bigSqrt(end - start + 1n)) / 10n).toString());
  const h = await hit;
  assert.equal(BigInt('0x' + h.priv), k, 'the planted key');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'puzzle-36.json'), 'utf8'));
  assert.ok(meta.found); assert.equal(meta.kangaroos, 1024); assert.equal(meta.v, 2);
  assert.equal(meta.paramsId, lib.kangarooParams({ start, end, kangaroos: 1024, dpBits: meta.dpBits }).paramsId, 'the saved id rebuilds the tables');
  const size = fs.statSync(path.join(dir, 'puzzle-36.dpb')).size;
  assert.ok(size % REC === 0 && size / REC > 10, `DPs stored (${size / REC})`);
  assert.equal(fs.statSync(path.join(dir, 'puzzle-36.dpb')).mode & 0o777, 0o600);

  // resume: the store already holds the colliding pair, so the key is found on load, without any GPU work. A hand-made
  // tame/wild pair that meets: with k' = k - centre, the tame point (k' + 7)*G is the wild point Q' + 7*G (k' < 0 here)
  const kc = k - (start + (end - start + 1n) / 2n), x = s.scalarMul(kc + 7n)[0];
  fs.appendFileSync(path.join(dir, 'puzzle-36.dpb'), Buffer.concat([DpFileStore.encode(x, 'tame', kc + 7n), DpFileStore.encode(x, 'wild', 7n)]));
  const r2 = new KangarooRunner({ pool, dir });
  const hit2 = waitFor(pool, (m) => m.ev === 'hit', 10000);
  await r2.start({ puzzle: 36, pubkey, start, end });
  assert.equal(BigInt('0x' + (await hit2).priv), k);
});

test('a store made with other parameters (another key or range) is set aside, never mixed in', { skip: !have && 'build first', timeout: 120000 }, async (t) => {
  const s = await secp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const start = 1n << 35n, end = (1n << 36n) - 1n;
  fs.writeFileSync(path.join(dir, 'puzzle-36.json'), JSON.stringify({ v: 1, puzzle: 36, pubkey: compressed(s, s.scalarMul(5n)), start: start.toString(16), end: end.toString(16), jumps: Array(32).fill('1'), dpBits: 1, kangaroos: 1, paramsId: 'other' }));
  fs.writeFileSync(path.join(dir, 'puzzle-36.dpb'), DpFileStore.encode(0xabcn, 'tame', 1n));
  const pool = pool2(); t.after(() => pool.shutdown());
  await ready(pool);
  const runner = new KangarooRunner({ pool, dir });
  const st = await runner.start({ puzzle: 36, pubkey: compressed(s, s.scalarMul(start + 99n)), start, end });
  assert.equal(st.dps, 0, 'the old DPs were not loaded');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('puzzle-36.dpb.old-')), 'they were kept aside');
  runner.stop();
});

test('a distinguished point that does not match its distance stops the search (kernel fault)', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const pool = new EventEmitter(); const calls = [];
  Object.assign(pool, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], startKangaroo: (k) => { pool.kind = 'kangaroo'; calls.push(['start', k]); },
    stopSearch: () => { calls.push(['stop']); pool.kind = null; }, reseed: (g, i) => calls.push(['reseed', g, i]) });
  const events = []; pool.on('event', (m) => events.push(m));
  const runner = new KangarooRunner({ pool, dir, checkEvery: 1, flushMs: 0 });
  const start = 1n << 35n, end = (1n << 36n) - 1n;
  await runner.start({ puzzle: 36, pubkey: compressed(s, s.scalarMul(start + 3n)), start, end });
  assert.equal(calls[0][0], 'start'); assert.equal(calls[0][1].jumps.length, 3 * 512);
  const d = 12345n, good = s.scalarMul(d)[0].toString(16);
  pool.emit('event', { ev: 'dp', x: good, d: d.toString(16), t: 0, i: 2, gpu: 0 });   // correct tame DP
  assert.equal(events.filter((m) => m.ev === 'fatal').length, 0);
  pool.emit('event', { ev: 'dp', x: 'abcdef', d: d.toString(16), t: 0, i: 4, gpu: 0 });   // x does not belong to that distance
  assert.match(events.find((m) => m.ev === 'fatal').msg, /does not match its distance/);
  assert.deepEqual(calls.at(-1), ['stop']);
  const recs = fs.readFileSync(path.join(dir, 'puzzle-36.dpb'));
  for (let i = 0; i < recs.length; i += REC) assert.notEqual(DpFileStore.decode(recs.subarray(i, i + REC)).x, 0xabcdefn, 'the bad point was not stored');
});

test('a crash while the parameters file is written loses nothing: the next start resumes with every point and the work done', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const fakePool = () => { const p = new EventEmitter(); Object.assign(p, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], startKangaroo: () => { p.kind = 'kangaroo'; }, stopSearch: () => { p.kind = null; }, reseed: () => {} }); return p; };
  const start = 1n << 35n, end = (1n << 36n) - 1n, pubkey = compressed(s, s.scalarMul(start + 3n));
  const pool = fakePool();
  const runner = new KangarooRunner({ pool, dir, checkEvery: 1, flushMs: 0 });
  await runner.start({ puzzle: 36, pubkey, start, end });
  for (const d of [111n, 222n, 333n]) runner._event({ ev: 'dp', gpu: 0, i: 0, t: 0, x: s.scalarMul(d)[0].toString(16), d: d.toString(16) }, 'kangaroo');
  runner._event({ ev: 'kprogress', jumps: '5000000', rate: 1 }, 'kangaroo');
  runner._flush(true);
  const file = path.join(dir, 'puzzle-36.json'), good = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(good).jumpsAllSessions, '5000000');

  // the power goes out halfway through the next write
  runner._event({ ev: 'kprogress', jumps: '6000000', rate: 1 }, 'kangaroo');
  const writeSync = fs.writeSync, writeFileSync = fs.writeFileSync;
  fs.writeSync = (fd, str) => { writeSync(fd, String(str).slice(0, 40)); throw new Error('power cut'); };
  fs.writeFileSync = (f, data, o) => { writeFileSync(f, String(data).slice(0, 40), o); throw new Error('power cut'); };
  try { runner._flush(true); } finally { fs.writeSync = writeSync; fs.writeFileSync = writeFileSync; }
  assert.equal(fs.readFileSync(file, 'utf8'), good, 'the parameters file is untouched (only the temp file is torn)');
  runner.run.store.close(); runner.run = null; runner.pool.off('event', runner._onEvent); clearInterval(runner._statsTimer);   // the app died

  const r2 = new KangarooRunner({ pool: fakePool(), dir, flushMs: 0 });
  const st = await r2.start({ puzzle: 36, pubkey, start, end });
  assert.equal(st.dps, 3, 'every stored point is loaded');
  assert.equal(st.jumpsAll, '5000000', 'the work done up to the last good write still counts');
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.old-')), 'nothing was set aside');
  r2.stop();
  assert.ok(!fs.existsSync(`${file}.tmp`), 'a good write leaves no temp file');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('two overlapping starts: the second is refused at once (no doubled handlers, no reseeded walk)', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const pool = new EventEmitter(); let starts = 0;
  Object.assign(pool, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], startKangaroo: () => { starts++; pool.kind = 'kangaroo'; }, stopSearch: () => { pool.kind = null; }, reseed: () => {} });
  const runner = new KangarooRunner({ pool, dir, flushMs: 0 });
  const t = { puzzle: 36, pubkey: compressed(s, s.scalarMul((1n << 35n) + 3n)), start: 1n << 35n, end: (1n << 36n) - 1n };
  const [a, b] = await Promise.allSettled([runner.start(t), runner.start(t)]);
  assert.equal(a.status, 'fulfilled'); assert.equal(b.status, 'rejected'); assert.match(b.reason.message, /already running/);
  assert.equal(starts, 1); assert.equal(pool.listenerCount('event'), 1, 'one handler');
  runner.stop();
});

test('a start the pool refuses (a vanity search is running) leaves nothing running: the next start goes ahead', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const pool = new EventEmitter(); let busy = true, starts = 0;
  Object.assign(pool, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], stopSearch: () => { pool.kind = null; }, reseed: () => {},
    startKangaroo: () => { if (busy) throw new Error('A vanity address search is running.'); starts++; pool.kind = 'kangaroo'; } });
  const runner = new KangarooRunner({ pool, dir, flushMs: 0 });
  const t = { puzzle: 36, pubkey: compressed(s, s.scalarMul((1n << 35n) + 3n)), start: 1n << 35n, end: (1n << 36n) - 1n };
  await assert.rejects(runner.start(t), /vanity/);
  assert.equal(runner.run, null); assert.equal(runner.stats(), null); assert.equal(pool.listenerCount('event'), 0);
  busy = false;
  await runner.start(t);
  assert.equal(starts, 1); assert.equal(pool.listenerCount('event'), 1);
  runner.stop();
});

test('a search saved by the earlier classic walk (v1) is set aside and starts again, even for the same key and range', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const start = 1n << 35n, end = (1n << 36n) - 1n, pubkey = compressed(s, s.scalarMul(start + 99n));
  fs.writeFileSync(path.join(dir, 'puzzle-36.json'), JSON.stringify({ v: 1, puzzle: 36, pubkey, start: start.toString(16), end: end.toString(16),
    jumps: Array(32).fill('1'), dpBits: 9, kangaroos: 1024, paramsId: 'k32-m1-dp9-n1024', jumpsAllSessions: '123456' }));
  fs.writeFileSync(path.join(dir, 'puzzle-36.dpb'), DpFileStore.encode(0xabcn, 'tame', 1n));
  const pool = new EventEmitter(); const sent = []; const logs = [];
  Object.assign(pool, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], startKangaroo: (k) => { sent.push(k); pool.kind = 'kangaroo'; }, stopSearch: () => { pool.kind = null; }, reseed: () => {} });
  const runner = new KangarooRunner({ pool, dir, flushMs: 0, log: (m) => logs.push(m) });
  const st = await runner.start({ puzzle: 36, pubkey, start, end });
  assert.equal(st.dps, 0, 'the v1 points were not loaded'); assert.equal(st.jumpsAll, '0', 'its work does not count for the new walk');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('puzzle-36.dpb.old-')), 'they were kept aside');
  assert.ok(logs.some((m) => /earlier walk \(v1\)/.test(m)), 'and the log says why');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'puzzle-36.json'), 'utf8'));
  assert.equal(meta.v, 2); assert.equal(meta.jumps, undefined); assert.equal(sent[0].jumps.length, 3 * 512);
  runner.stop();
});

test('a key at the very centre of the range is found without walking', async () => {
  const s = await secp();
  const { EventEmitter } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-kang-'));
  const start = 1n << 35n, end = (1n << 36n) - 1n, centre = start + (end - start + 1n) / 2n;
  const pool = new EventEmitter(); let started = 0; const events = [];
  Object.assign(pool, { kind: null, kangaroosPerGpu: () => [{ index: 0, kangaroos: 1024 }], startKangaroo: () => { started++; }, stopSearch: () => {}, reseed: () => {} });
  pool.on('event', (m) => events.push(m));
  await new KangarooRunner({ pool, dir, flushMs: 0 }).start({ puzzle: 36, pubkey: compressed(s, s.scalarMul(centre)), start, end });
  assert.equal(started, 0);
  assert.equal(BigInt('0x' + events.find((m) => m.ev === 'hit').priv), centre);
});

// release() lets go of the walk but never stops the GPUs; stop() does both (a stand-in pool: no worker needed)
const stubPool = () => {
  const pool = new (require('node:events').EventEmitter)();
  Object.assign(pool, { kind: null, calls: [], kangaroosPerGpu: () => [{ index: 0, kangaroos: 512 }],
    startKangaroo() { pool.kind = 'kangaroo'; pool.calls.push('start'); }, stopSearch() { pool.calls.push('stop'); pool.kind = null; } });
  return pool;
};
const stubStart = async (pool) => {
  const s = await secp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-rel-'));
  const start = 1n << 35n, end = (1n << 36n) - 1n, pubkey = compressed(s, s.scalarMul(start + 12345n));
  const runner = new KangarooRunner({ pool, dir, flushMs: 0, statsMs: 100000 });
  await runner.start({ puzzle: 36, pubkey, start, end });
  return { runner, dir };
};
test('release() unhooks, flushes and closes the store without stopping the pool; stop() still stops it', async () => {
  const pool = stubPool();
  const { runner, dir } = await stubStart(pool);
  assert.equal(pool.listenerCount('event'), 1);
  const store = runner.run.store; let closed = 0; const close = store.close.bind(store); store.close = () => { closed++; close(); };
  runner.run.meta.jumpsAllSessions = 'x'; runner.run.sessionJumps = 77n;
  runner.release();
  assert.equal(runner.run, null); assert.equal(pool.listenerCount('event'), 0); assert.equal(closed, 1);
  assert.deepEqual(pool.calls, ['start'], 'the GPUs were not told to stop');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'puzzle-36.json'), 'utf8')).jumpsAllSessions, '77', 'meta flushed');
  runner.release(); runner.stop();   // nothing attached: nothing happens
  assert.deepEqual(pool.calls, ['start']);

  const pool2 = stubPool();
  const b = await stubStart(pool2);
  b.runner.stop();
  assert.equal(b.runner.run, null); assert.equal(pool2.listenerCount('event'), 0);
  assert.deepEqual(pool2.calls, ['start', 'stop']);
});
