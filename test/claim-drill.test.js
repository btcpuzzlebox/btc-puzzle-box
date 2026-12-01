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
