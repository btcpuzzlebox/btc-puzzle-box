'use strict';
// Exercises electron/native.js against the REAL CPU build of the worker (make -C native cpu).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { NativeEngine } = require('../electron/native');

const BIN = path.join(__dirname, '..', 'native', 'build', 'puzzlebox-cpu');
const have = fs.existsSync(BIN);
const ARGS = ['--threads', '8', '--chunk-batches', '2'];
const KEY = 0x6ff95d5675a4be277en;
const PKH = '1b7e007865dea74525d58d20b97deb4e27a26470';          // hash160 of KEY (from the Python reference)
const OTHER = '0000000000000000000000000000000000000001';
const RS = (KEY - 5000n).toString(16), RE = (KEY + 5000n).toString(16);
const once = (eng, pred, ms = 60000) => new Promise((res, rej) => {
  const t = setTimeout(() => { eng.off('event', h); rej(new Error('timeout')); }, ms);
  const h = (m) => { if (pred(m)) { clearTimeout(t); eng.off('event', h); res(m); } };
  eng.on('event', h);
});
const quiet = () => {};

test('ready, search, hit', { skip: !have && 'build native/build/puzzlebox-cpu first' }, async () => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: quiet });
  const info = await eng.start();
  assert.match(info.selftest, /known-answer/);
  const hit = once(eng, (m) => m.ev === 'hit');
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: PKH });
  assert.equal(BigInt('0x' + (await hit).priv), KEY);
  await eng.shutdown();
});

test('worker killed mid-search is restarted and the search RESUMES', { skip: !have && 'build first' }, async () => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, backoffMs: 100, log: quiet });
  await eng.start();
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: OTHER });          // never hits
  await once(eng, (m) => m.ev === 'progress');
  const status = once(eng, (m) => m.ev === 'status');
  eng.proc.kill('SIGKILL');
  assert.match((await status).msg, /restarting.*resuming/);
  await once(eng, (m) => m.ev === 'ready');
  await once(eng, (m) => m.ev === 'progress');                              // searching again without any new command
  await eng.shutdown();
});

test('stop clears the resume intent (no search after a restart)', { skip: !have && 'build first' }, async () => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, backoffMs: 100, log: quiet });
  await eng.start();
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: OTHER });
  await once(eng, (m) => m.ev === 'progress');
  eng.stopSearch(); await once(eng, (m) => m.ev === 'stopped');
  assert.equal(eng.desired, null);
  await eng.shutdown();
});

test('invalid parameters never reach the worker', () => {
  const eng = new NativeEngine({ bin: '/nonexistent', log: quiet });
  for (const bad of [{ rangeStart: 'zz', rangeEnd: '1', pkh: PKH }, { rangeStart: '1', rangeEnd: '2', pkh: 'abc' },
    { rangeStart: '1; rm -rf /', rangeEnd: '2', pkh: PKH }, { rangeStart: '1', rangeEnd: '2', pkh: PKH + '\nquit' }])
    assert.throws(() => eng.startSearch(bad), /invalid/);
});

test('missing binary is a permanent error, not a restart loop', async () => {
  const eng = new NativeEngine({ bin: '/nonexistent/puzzlebox', log: quiet });
  await assert.rejects(eng.start(), /cannot start native engine/);
  assert.equal(eng.restarts.length, 0);
});

test('worker that fails its self-test (exit 3) is permanent', async () => {
  const script = `echo '{"ev":"fatal","msg":"self-test failed: demo"}'; exit 3`;
  const eng = new NativeEngine({ bin: '/bin/sh', args: ['-c', script], log: quiet });
  await assert.rejects(eng.start(), /self-test failed: demo/);
  assert.equal(eng.restarts.length, 0);
});

test('crash loop gives up after the restart budget', async () => {
  const eng = new NativeEngine({ bin: '/bin/sh', args: ['-c', 'exit 4'], backoffMs: 5, maxRestarts: 3, log: quiet });
  const perm = once(eng, (m) => m.ev === 'fatal' && m.permanent, 20000);
  eng.start().catch(() => {});
  assert.match((await perm).msg, /giving up/);
});

test('the GPU worker is built for RTX 20, 30 and 40 (+ PTX for newer cards) and rebuilds when its flags change', () => {
  const mk = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'native', 'Makefile'), 'utf8');
  assert.match(mk, /^ARCHS \?= 75 86 89$/m); assert.match(mk, /^PTX\s+\?= 75$/m);
  assert.match(mk, /\$\(foreach a,\$\(ARCHS\),-gencode arch=compute_\$\(a\),code=sm_\$\(a\)\) -gencode arch=compute_\$\(PTX\),code=compute_\$\(PTX\)/);
  assert.ok(!/nvidia-smi/.test(mk.split('\n').filter((l) => !l.startsWith('#')).join('\n')), 'no longer built for the build machine\'s GPU only');
  assert.match(mk, /^build\/puzzlebox-cuda: \$\(SRC\) Makefile build\/flags\.cuda$/m);
  assert.match(mk, /^build\/puzzlebox-cpu: \$\(SRC\) Makefile build\/flags\.cpu$/m);
});
