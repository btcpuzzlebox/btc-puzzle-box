'use strict';
// Exercises electron/native.js against the REAL CPU build of the worker (make -C native cpu).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { NativeEngine, ENGINE_TOO_OLD } = require('../electron/native');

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
  t.unref();   // a wait left over by a failed test must not hold the run open
  eng.on('event', h);
});
const quiet = () => {};

test('ready, search, hit', { skip: !have && 'build native/build/puzzlebox-cpu first' }, async (t) => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: quiet });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  const info = await eng.start();
  assert.match(info.selftest, /known-answer/);
  const hit = once(eng, (m) => m.ev === 'hit');
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: PKH });
  assert.equal(BigInt('0x' + (await hit).priv), KEY);
});

test('closest call: ready says closest, progress carries the chunk layout, cc reports the key and never logs it', { skip: !have && 'build first' }, async (t) => {
  const logs = [];
  const eng = new NativeEngine({ bin: BIN, args: ARGS, log: (l) => logs.push(String(l)) });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  const info = await eng.start();
  assert.equal(info.closest, true);
  const NEAR = PKH.slice(0, -2) + '71';                                     // KEY's hash with its last bit flipped: 159 bits match
  const cc = once(eng, (m) => m.ev === 'cc');
  const prog = once(eng, (m) => m.ev === 'progress');
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: NEAR });
  const m = await cc;
  assert.equal(BigInt('0x' + m.priv), KEY); assert.equal(m.bits, 159);
  const p = await prog;
  assert.equal(p.threads, 8); assert.match(p.cdone, /^\d+$/); assert.ok(BigInt(p.cdone) > 0n);
  assert.equal(BigInt(p.span), BigInt(p.threads) * 2n * BigInt(info.batchKeys), 'span = threads x chunk batches x batch keys');
  eng.stopSearch(); await once(eng, (x) => x.ev === 'stopped');
  await eng.shutdown();
  assert.ok(logs.some((l) => /closest call reported \(key not logged\)/.test(l)));
  assert.ok(!logs.some((l) => l.toLowerCase().includes(KEY.toString(16))), 'the key is never logged');
});

test('worker killed mid-search is restarted and the search RESUMES', { skip: !have && 'build first' }, async (t) => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, backoffMs: 100, log: quiet });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: OTHER });          // never hits
  await once(eng, (m) => m.ev === 'progress');
  const status = once(eng, (m) => m.ev === 'status');
  eng.proc.kill('SIGKILL');
  assert.match((await status).msg, /restarting.*resuming/);
  await once(eng, (m) => m.ev === 'ready');
  await once(eng, (m) => m.ev === 'progress');                              // searching again without any new command
});

test('stop clears the resume intent (no search after a restart)', { skip: !have && 'build first' }, async (t) => {
  const eng = new NativeEngine({ bin: BIN, args: ARGS, backoffMs: 100, log: quiet });
  t.after(() => eng.shutdown());   // also when an assertion fails: a live worker keeps the run open
  await eng.start();
  eng.startSearch({ rangeStart: RS, rangeEnd: RE, pkh: OTHER });
  await once(eng, (m) => m.ev === 'progress');
  eng.stopSearch(); await once(eng, (m) => m.ev === 'stopped');
  assert.equal(eng.desired, null);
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
  // nvidia-smi only picks the GPU for `make sanitize` (SANARCH, a lazy = variable): the shipped build never asks the machine
  const code = mk.split('\n').filter((l) => !l.startsWith('#'));
  assert.deepEqual(code.filter((l) => /nvidia-smi/.test(l) && !/^SANARCH = /.test(l) && !/make sanitize:/.test(l)), [], 'no longer built for the build machine\'s GPU only');
  assert.match(mk, /^SANARCH = /m, 'SANARCH is expanded only where used, so `make` alone never runs nvidia-smi');
  assert.ok(!/SANARCH|SANFLAGS/.test(code.filter((l) => /^NVFLAGS|^GENCODE|^\s+-gencode|^\s+\$\(if/.test(l)).join('\n')), 'the shipped flags do not use it');
  assert.match(mk, /^build\/puzzlebox-cuda: \$\(SRC\) Makefile build\/flags\.cuda$/m);
  assert.match(mk, /^build\/puzzlebox-cpu: \$\(SRC\) Makefile build\/flags\.cpu$/m);
});

// pause/resume (the heat and battery guard on a kangaroo search), against a fake worker that records what it is sent
const { EventEmitter } = require('node:events');
function fakeSpawner() {
  const procs = [];
  const spawnFn = () => {
    const p = new EventEmitter(); p.lines = [];
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.stdin = { writable: true, on() {}, write: (l) => { p.lines.push(...String(l).split('\n').filter(Boolean)); } };
    p.kill = () => {};
    p.say = (m) => p.stdout.emit('data', JSON.stringify(m) + '\n');
    procs.push(p); return p;
  };
  return { spawnFn, procs };
}
const KP = { qx: '1'.repeat(64), qy: '2'.repeat(64), start: '8000000000', width: '8000000000', dpBits: 8, jumps: Array(3 * 512).fill('1f') };
test('pause holds only a kangaroo search; a restarted worker gets its search and the pause again; a new search lifts it', async () => {
  const { spawnFn, procs } = fakeSpawner();
  const eng = new NativeEngine({ bin: 'w', spawnFn, backoffMs: 1, log: quiet });
  const ready = eng.start(); procs[0].say({ ev: 'ready', gpu: 'fake', selftest: 'ok', threads: 4 }); await ready;
  eng.startSearch({ rangeStart: '400', rangeEnd: '7ff', pkh: 'f'.repeat(40) });
  assert.equal(eng.pause(), false, 'a puzzle scan is not paused (the pool stops it instead)');
  eng.startKangaroo(KP, 100);
  assert.equal(eng.pause(), true); eng.pause();
  assert.deepEqual(procs[0].lines.map((l) => l.split(' ')[0]), ['start', 'kangaroo', 'pause'], 'one pause line, however often it is asked');
  procs[0].emit('exit', 4, null);   // the worker crashes while paused
  await new Promise((r) => setTimeout(r, 30));
  procs[1].say({ ev: 'ready', gpu: 'fake', selftest: 'ok', threads: 4 });
  assert.deepEqual(procs[1].lines.map((l) => l.split(' ')[0]), ['kangaroo', 'pause'], 'resumed, and still held');
  eng.resume();
  eng.startKangaroo(KP, 100);   // already unpaused: nothing extra
  assert.deepEqual(procs[1].lines.map((l) => l.split(' ')[0]), ['kangaroo', 'pause', 'resume', 'kangaroo']);
  eng.pause(); eng.stopSearch();
  eng.startSearch({ rangeStart: '400', rangeEnd: '7ff', pkh: 'f'.repeat(40) });
  assert.deepEqual(procs[1].lines.slice(-4).map((l) => l.split(' ')[0]), ['pause', 'stop', 'resume', 'start'], 'a new search never starts held');
  eng.closing = true;
});

test('stopSearch with no worker process (waiting to restart) ends the search with the worker\'s own stopped event; nothing resumes', async () => {
  const VAN = { mode: 1, windows: [{ lo: '0'.repeat(40), hi: 'f'.repeat(40) }], residues: [], sufMod: '0', want: 3 };
  const cases = [
    ['puzzle', (e) => e.startSearch({ rangeStart: '400', rangeEnd: '7ff', pkh: 'f'.repeat(40) }), { ev: 'stopped', reason: 'stop' }],
    ['kangaroo', (e) => e.startKangaroo(KP, 100), { ev: 'stopped', kind: 'kangaroo', reason: 'stop' }],
    ['vanity', (e) => { e.startVanity(VAN, 100); e.vanity.found = 2; }, { ev: 'stopped', kind: 'vanity', reason: 'stop', found: 2 }],
  ];
  for (const [kind, begin, want] of cases) {
    const { spawnFn, procs } = fakeSpawner();
    const eng = new NativeEngine({ bin: 'w', spawnFn, backoffMs: 1, log: quiet });
    const ready = eng.start(); procs[0].say({ ev: 'ready', gpu: 'fake', selftest: 'ok', threads: 4 }); await ready;
    const seen = []; eng.on('event', (m, k) => { if (m.ev === 'stopped') seen.push([m, k]); });
    begin(eng);
    procs[0].emit('exit', 4, null);   // the worker dies: no process until the restart
    assert.equal(eng.proc, null);
    eng.stopSearch();
    assert.deepEqual(seen, [[want, kind]]);
    assert.equal(eng.kind, null); assert.equal(eng.desired, null);
    eng.stopSearch();
    assert.equal(seen.length, 1, 'nothing running: nothing more is emitted');
    await new Promise((r) => setTimeout(r, 30));
    procs[1].say({ ev: 'ready', gpu: 'fake', selftest: 'ok', threads: 4 });
    assert.deepEqual(procs[1].lines, [], 'nothing is resumed after the restart');
    eng.closing = true;
  }
});

test('shutdown waits until the last line of the worker was read: it can come after its exit, and may be a key', async () => {
  const { spawnFn, procs } = fakeSpawner();
  const eng = new NativeEngine({ bin: 'w', spawnFn, log: quiet }), seen = [];
  eng.on('event', (m) => seen.push(m.ev));
  eng._spawn();
  const down = eng.shutdown().then(() => seen.push('down'));
  assert.deepEqual(procs[0].lines, ['quit']);
  procs[0].emit('exit', 0, null);
  await new Promise(setImmediate);
  procs[0].say({ ev: 'hit', priv: 'abc' });
  procs[0].emit('close', 0, null);
  await down;
  assert.deepEqual(seen, ['hit', 'down']);
});

// a worker that refuses the pattern search (an older build, or a line it cannot read): a shell script that says it is
// ready and answers the vanitydfa line with `answer`
const DFA = { mode: 'dfa', want: 1, dfa: { atype: 0, cut: 0, rep: 1, nstate: 2, nsym: 2, start: 0, accept: '01', cls: '-', next: '01010101' } };
const READY = { ev: 'ready', gpu: 'fake', selftest: 'ok', threads: 4, engine: 'cuda', patterns: true };
const refusing = async (t, answer) => {
  const script = `echo '${JSON.stringify(READY)}'; while read -r line; do case "$line" in vanitydfa*) echo '${JSON.stringify(answer)}';; esac; done`;
  const eng = new NativeEngine({ bin: '/bin/sh', args: ['-c', script], log: quiet });
  t.after(() => eng.shutdown());
  await eng.start();
  const seen = []; eng.on('event', (m, k) => seen.push([m, k]));
  const answered = once(eng, (m) => m.ev === 'error', 20000);
  eng.startVanity(DFA, 100);
  await answered;
  await new Promise(setImmediate);
  return { eng, seen };
};

for (const [what, msg, text] of [['does not know the command', 'unknown command: vanitydfa', ENGINE_TOO_OLD],
  ['cannot read the command', 'bad vanity command', 'The GPU engine refused this search (bad vanity command).']]) {
  test(`a worker that ${what} ends the vanity search as refused`, async (t) => {
    const error = { ev: 'error', msg, cmd: 'vanitydfa' };
    const { eng, seen } = await refusing(t, error);
    assert.deepEqual(seen, [[error, 'vanity'], [{ ev: 'stopped', kind: 'vanity', reason: 'refused', found: 0, msg: text }, 'vanity']]);
    assert.equal(eng.kind, null); assert.equal(eng.desired, null);
    assert.doesNotThrow(() => eng.startSearch({ rangeStart: '400', rangeEnd: '7ff', pkh: 'f'.repeat(40) }));
  });
}

test('an error that is not about the running search\'s command ends nothing', async (t) => {
  for (const error of [{ ev: 'error', msg: 'something else' }, { ev: 'error', msg: 'bad kangaroo command', cmd: 'kangaroo' }]) {
    const { eng, seen } = await refusing(t, error);
    assert.deepEqual(seen, [[error, 'vanity']]);
    assert.equal(eng.kind, 'vanity');
  }
});

test('a CUDA worker built before pattern searches is named in the log, once', async (t) => {
  for (const [patterns, lines] of [[undefined, 1], [true, 0]]) {
    const { spawnFn, procs } = fakeSpawner();
    const logs = [];
    const eng = new NativeEngine({ bin: 'w', spawnFn, log: (l) => logs.push(String(l)) });
    const ready = eng.start(); procs[0].say({ ...READY, patterns }); await ready;
    assert.equal(logs.filter((l) => l === '[native] this GPU engine was built before pattern searches: rebuild it (npm run build:native) or install the app again').length, lines);
    eng.closing = true;
  }
});
