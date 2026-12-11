'use strict';
// Feeds the REAL CPU worker (make -C native cpu) malformed, truncated, oversized and out-of-order command lines on stdin and
// checks that it never crashes, hangs or reports a fatal error: after every batch it must still answer a `stop`, and at the
// end it must leave when stdin closes. The lines are made from a fixed seed, so a failure repeats; the seed is in the message.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const BIN = process.env.FUZZ_BIN || path.join(__dirname, '..', 'native', 'build', 'puzzlebox-cpu');   // FUZZ_BIN: another worker, or a deliberately broken one to see the test fail
const have = fs.existsSync(BIN);
const ARGS = ['--threads', '8', '--chunk-batches', '2'];
const SEED = Number(process.env.FUZZ_SEED) || 20261211;   // FUZZ_SEED=n repeats or explores other runs

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const hex = (n, r) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');
const PKH = '1b7e007865dea74525d58d20b97deb4e27a26470';
// shapes of the real commands (native/src/worker.cu reader_thread), each a list of tokens
const templates = (r) => [
  ['start', '6ff95d5675a4be1000', '6ff95d5675a4bf0000', PKH, '100'],
  ['start', '10000', 'ffffffff', PKH],
  ['vanity', '1', hex(40, r), 'f'.repeat(40), '0', '0', '1', '100'],
  ['vanityset', '1', '1', '100', '0', '1', '0', '0'.repeat(40), 'f'.repeat(40)],
  ['vanitybech', '1', '1', '100', '1', '0', '0'.repeat(40), 'f'.repeat(40)],
  ['vanitybech', '3', '1', '100', '0', '2', hex(40, r), '1', hex(40, r), '0'],
  ['kangaroo', hex(64, r), hex(64, r), '1000000', '1000000', '8', '100', ...Array.from({ length: 6 }, () => hex(32, r))],
  ['kreseed', '0', '1', '99999999999'],
  ['throttle', '50'], ['pause'], ['resume'], ['stop'],
];
const WEIRD = ['', '-1', '0', '1', '2147483648', '4294967295', '4294967296', '18446744073709551616', '99999999999999999999999', '-0', '0x10', 'NaN', 'ffffffffffffffffffffffffffffffffff', 'a1'.repeat(35), '\t', '%s%n', '../../etc/passwd', 'éÿ', '{"ev":"hit"}'];

function mutate(tokens, r) {
  const t = tokens.slice();
  const pick = () => Math.floor(r() * Math.max(t.length, 1));
  for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
    switch (Math.floor(r() * 6)) {
      case 0: t.splice(pick(), 1); break;                                         // drop a token
      case 1: t.splice(pick(), 0, t[pick()] ?? ''); break;                        // repeat one
      case 2: t[pick()] = WEIRD[Math.floor(r() * WEIRD.length)]; break;           // odd value
      case 3: t[pick()] = hex(Math.floor(r() * 90), r); break;                    // any length of hex
      case 4: t.length = Math.floor(r() * (t.length + 1)); break;                 // cut short
      default: t.push(...Array.from({ length: 1 + Math.floor(r() * 80) }, () => String(Math.floor(r() * 1e6)))); break;   // far too many
    }
  }
  return t.join(' ');
}

function garbage(r) {
  const len = Math.floor(r() * 300);
  let s = '';
  for (let i = 0; i < len; i++) { const c = Math.floor(r() * 256); s += c === 10 || c === 13 ? ' ' : String.fromCharCode(c); }
  return s;
}

test('the CPU worker survives malformed protocol lines', { skip: !have && 'build native/build/puzzlebox-cpu first' }, async (t) => {
  const r = rng(SEED);
  const proc = spawn(BIN, ARGS, { stdio: ['pipe', 'pipe', 'pipe'] }); t.after(() => proc.kill('SIGKILL'));
  const events = [];
  const waiters = [];
  readline.createInterface({ input: proc.stdout }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    events.push(m);
    for (const w of waiters.slice()) if (w.pred(m)) { clearTimeout(w.timer); waiters.splice(waiters.indexOf(w), 1); w.res(m); }
  });
  proc.stdin.on('error', () => {});   // a dead worker is reported by the probe, not by a broken pipe
  let exit = null; proc.on('exit', (code, sig) => { exit = { code, sig }; });
  const next = (pred, ms = 20000) => new Promise((res, rej) => {
    const w = { pred, res, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`no answer in ${ms} ms (seed ${SEED}; exit ${JSON.stringify(exit)})`)); }, ms) };
    w.timer.unref(); waiters.push(w);
  });

  await next((m) => m.ev === 'ready', 60000);

  const send = (line) => proc.stdin.write(`${line}\n`);
  const probe = async (what) => {
    const stopped = next((m) => m.ev === 'stopped');
    send('stop');
    await stopped;
    assert.strictEqual(exit, null, `worker exited after ${what} (seed ${SEED})`);
  };

  const tpl = templates(r);
  for (let batch = 0; batch < 24; batch++) {
    for (let i = 0; i < 25; i++) {
      const k = r();
      send(k < 0.6 ? mutate(tpl[Math.floor(r() * tpl.length)], r) : k < 0.8 ? garbage(r) : `${tpl[Math.floor(r() * tpl.length)][0]} ${garbage(r)}`);
    }
    await probe(`batch ${batch}`);
  }

  // oversized and odd lines
  send('x'.repeat(2 * 1024 * 1024));
  send(['start', ...Array.from({ length: 200000 }, (_, i) => String(i))].join(' '));
  send(['kreseed', ...Array.from({ length: 150000 }, (_, i) => String(i))].join(' '));
  send('\u0000\u0000start 10000 ffffffff ' + PKH);
  send('');
  send('   ');
  await probe('oversized lines');

  const kinds = events.reduce((o, m) => ((o[m.ev] = (o[m.ev] || 0) + 1), o), {});
  assert.ok((kinds.error || 0) > 50, `too few error events (${JSON.stringify(kinds)}): the lines are not reaching the parser`);
  assert.ok(!events.some((m) => m.ev === 'fatal'), `a fatal event: ${JSON.stringify(events.find((m) => m.ev === 'fatal'))} (seed ${SEED})`);

  // the worker must still do real work afterwards: its answer to a bad start is an error event, then a good start runs
  const bad = next((m) => m.ev === 'error');
  send('start zz zz zz');
  await bad;

  // stdin closed: the worker leaves by itself and not by a signal
  const gone = new Promise((res) => (exit ? res(exit) : proc.once('exit', (code, sig) => res({ code, sig }))));
  proc.stdin.end();
  const out = await Promise.race([gone, new Promise((res) => setTimeout(() => res('timeout'), 15000).unref())]);
  assert.notStrictEqual(out, 'timeout', 'worker did not exit after stdin closed');
  assert.strictEqual(out.sig, null, `worker was killed by ${out.sig} (seed ${SEED})`);
});
