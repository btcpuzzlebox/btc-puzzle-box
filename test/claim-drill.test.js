'use strict';
// electron/claim-drill.js: the claim drill as the app runs it (separate process, network refused, report on disk).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { runClaimDrill } = require('../electron/claim-drill');

const ROOT = path.join(__dirname, '..');
const vendored = fs.existsSync(path.join(ROOT, 'app', 'vendor', 'MANIFEST.json'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kp-drill-'));

const TEST_NPUB = 'npub1crymvx2l03c8a3992n6z6waelafc2huww0z0wrwuqdpspswdgscqlrnrj6';

test('the real drill passes on this machine and writes a private report', { skip: !vendored && 'run npm run vendor:claim first', timeout: 200000 }, async () => {
  const dir = tmp();
  // a fixed throwaway claim key (public half only), so the relay copy is rehearsed on every machine, not only on one that
  // happens to have its own claim key file
  const r = await runClaimDrill({ root: ROOT, dest: 'not an address', npub: TEST_NPUB, reportDir: dir });
  assert.equal(r.ok, true, `${r.summary} ${r.error || ''} ${(r.failed || []).join(' ')}`);
  assert.equal(r.dest, null, 'an invalid payout address is not used');
  assert.match(r.summary, /^(\d+)\/\1 checks passed$/);
  assert.ok(r.results.length >= 50, `${r.results.length} checks`);
  assert.ok(r.results.some((c) => /claim key is a valid npub/.test(c.name)), 'the relay copy to the claim key is rehearsed');
  assert.equal(fs.statSync(r.reportFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(r.reportFile, 'utf8'), /Result: PASSED[\s\S]*could not reach the network/);
});

test('with a payout address the drill rehearses paying that address', { skip: !vendored && 'run npm run vendor:claim first', timeout: 200000 }, async () => {
  const r = await runClaimDrill({ root: ROOT, dest: ' bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4 ', reportDir: tmp() });
  assert.equal(r.ok, true, r.summary);
  assert.equal(r.dest, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  assert.ok(r.results.some((c) => /your address/.test(c.name)), 'checks name the given address');
});

test('the network guard refuses every way out', () => {
  const p = spawnSync(process.execPath, ['--import', path.join(ROOT, 'scripts', 'no-network.mjs'), '-e', `
    const out = [];
    const t = (n, f) => { try { f(); out.push(n + ':open'); } catch (e) { out.push(n + ':' + (/refused/.test(e.message) ? 'refused' : e.message)); } };
    t('https', () => require('node:https').get('https://example.com'));
    t('http', () => require('node:http').request('http://example.com'));
    t('net', () => require('node:net').connect(80, 'example.com'));
    t('tls', () => require('node:tls').connect(443, 'example.com'));
    t('ws', () => new WebSocket('wss://relay.example'));
    fetch('https://example.com').then(() => out.push('fetch:open'), (e) => out.push('fetch:' + (/refused/.test(e.message) ? 'refused' : e.message))).then(() => console.log(out.join(' ')));
  `], { encoding: 'utf8' });
  assert.equal(p.stdout.trim(), 'https:refused http:refused net:refused tls:refused ws:refused fetch:refused');
});

// a fake child process
const fakeSpawn = (stdout, code = 0, { hang = false, throws = false } = {}) => () => {
  if (throws) throw new Error('ENOENT');
  const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => c.emit('close', null);
  if (!hang) setImmediate(() => { c.stdout.emit('data', stdout); c.emit('close', code); });
  return c;
};

test('anything but a clean pass is a failure, with the reason', async () => {
  const dir = tmp();
  const bad = { ok: false, summary: '56/57 checks passed; 1 FAILED', results: [{ section: '3. builders', name: 'signatures valid', ok: false, detail: 'input 2' }, { section: '1', name: 'x', ok: true }] };
  let r = await runClaimDrill({ root: ROOT, reportDir: dir, spawnFn: fakeSpawn(JSON.stringify(bad), 1) });
  assert.equal(r.ok, false); assert.deepEqual(r.failed, ['[3. builders] signatures valid (input 2)']);
  assert.match(fs.readFileSync(r.reportFile, 'utf8'), /Result: FAILED[\s\S]*FAIL  \[3. builders\] signatures valid/);
  r = await runClaimDrill({ root: ROOT, reportDir: dir, spawnFn: fakeSpawn('garbage, no json', 0) });
  assert.equal(r.ok, false); assert.match(r.summary, /without a result/);
  r = await runClaimDrill({ root: ROOT, reportDir: dir, spawnFn: fakeSpawn(JSON.stringify({ ...bad, ok: true, results: [] }), 3) });
  assert.equal(r.ok, false, 'a non-zero exit is never a pass');
  r = await runClaimDrill({ root: ROOT, reportDir: dir, spawnFn: fakeSpawn('', 0, { hang: true }), timeoutMs: 50 });
  assert.equal(r.ok, false); assert.equal(r.error, 'timeout');
  r = await runClaimDrill({ root: ROOT, reportDir: dir, spawnFn: fakeSpawn('', 0, { throws: true }) });
  assert.equal(r.ok, false); assert.match(r.summary, /could not start/);
});

// a fake Electron utility process: 'exit' (no 'close'), pipes that end on their own, kill() without a signal
const fakeFork = (stdout, code = 0, { exitFirst = true } = {}) => {
  const calls = [];
  const fork = (modulePath, args, opts) => {
    calls.push({ modulePath, args, opts });
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => true;
    setImmediate(() => {
      if (exitFirst) c.emit('exit', code);          // the process can exit before its last output is read
      c.stdout.emit('data', stdout); c.stdout.emit('end'); c.stderr.emit('end');
      if (!exitFirst) c.emit('exit', code);
    });
    return c;
  };
  return { fork, calls };
};

test('in the app the drill is a utility process started at the entry script, its output read to the end', async () => {
  const pass = { ok: true, summary: '57/57 checks passed', results: [{ section: '1', name: 'x', ok: true }] };
  const { fork, calls } = fakeFork(JSON.stringify(pass), 0);
  const r = await runClaimDrill({ root: ROOT, reportDir: tmp(), fork, npub: TEST_NPUB });
  assert.equal(r.ok, true, 'a pass whose output arrives after the exit still counts');
  assert.equal(calls[0].modulePath, path.join(ROOT, 'scripts', 'claim-drill-entry.mjs'));
  assert.equal(calls[0].opts.execArgv, undefined, 'no --import: a utility process ignores it');
  assert.ok(calls[0].args.includes('--json') && calls[0].args.includes('--npub'));
  const bad = await runClaimDrill({ root: ROOT, reportDir: tmp(), fork: fakeFork(JSON.stringify(pass), 1, { exitFirst: false }).fork });
  assert.equal(bad.ok, false, 'a non-zero exit is never a pass');
});

test('the app never starts its own binary as plain Node: the drill uses utilityProcess, and RunAsNode is off', () => {
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.match(main, /runClaimDrill\(\{ fork: utilityProcess \? \(m, a, o\) => utilityProcess\.fork\(m, a, o\) : null,/);
  for (const dir of ['electron', 'scripts']) for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => /\.(m?js)$/.test(n)))
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, f), 'utf8'), /ELECTRON_RUN_AS_NODE/, `${dir}/${f}`);
  assert.equal(require('../package.json').build.electronFuses.runAsNode, false);
});

test('the entry script loads the no-network guard, and only then the rehearsal', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'scripts', 'claim-drill-entry.mjs'), 'utf8').split('\n').filter((l) => /^\s*(await )?import/.test(l));
  assert.deepEqual(entry, ['await import("./no-network.mjs");', 'await import("./claim-rehearsal.mjs");']);
  assert.ok(require('../package.json').build.files.includes('scripts/claim-drill-entry.mjs'), 'it ships in the packages');
});

test('the app records its version with a drill, and the page words this version, an older one and none', async () => {
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.match(main, /cfg\.lastDrill = \{[^}]*version: app\.getVersion\(\) \}/);
  assert.match(main, /appVersion: app\.getVersion\(\), lastDrill: [^\n]*version: cfg\.lastDrill\.version \|\| null/);
  const { drillLine } = await import('../app/src/ready-check.js');
  const at = '2026-12-14T10:00:00.000Z';
  assert.deepEqual(drillLine({ at, ok: true, version: '5.2.0' }, '5.2.0'), { state: 'cc-ok', text: 'Claim drill passed on this version (Dec 14)' });
  assert.deepEqual(drillLine({ at, ok: true, version: '5.1.0' }, '5.2.0'), { state: 'cc-warn', text: 'Claim drill passed on 5.1.0: run it again' });
  assert.deepEqual(drillLine({ at, ok: true }, '5.2.0'), { state: 'cc-warn', text: 'Claim drill passed on an older version: run it again' });
  assert.equal(drillLine({ at, ok: false, version: '5.2.0' }, '5.2.0').state, 'cc-bad');
});
