'use strict';
const assert = require('node:assert');
const test = require('node:test');
const http = require('node:http');
const path = require('node:path');
const { isValidBitcoinAddress: v } = require('../electron/address');
const { initialStatus, reduceStatus, redact, formatRate, parseClaimLine, claimNotification } = require('../electron/status');
const { startServer } = require('../electron/server');

test('addresses', () => {
  for (const a of ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
    '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
    '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU']) assert.ok(v(a), a);
  for (const a of ['', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3',
    'Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'bc1pw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx', ' 1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'])
    assert.ok(!v(a), a);
});

test('status parsing', () => {
  let s = initialStatus();
  for (const l of ['[PuzzleBox] Console mode: starting capability check on app start', '[PuzzleBox] GPU adapter: nvidia ada',
    '[PuzzleBox] RESULT capability check PASSED']) s = reduceStatus(s, l);
  assert.equal(s.phase, 'ready'); assert.equal(s.gpu, 'nvidia ada');
  s = reduceStatus(s, '[PuzzleBox] SEARCH START range=0x1..0x2 target=1x');
  s = reduceStatus(s, '[PuzzleBox] CHECKED total=123456 keys, rate=2,500,000,000 keys/s, chunk=0xabc');
  assert.equal(s.phase, 'searching'); assert.equal(s.rate, 2.5e9); assert.equal(formatRate(s.rate), '2.5 Gkeys/s');
  s = reduceStatus(s, '[PuzzleBox] CHECKED total=1 keys, rate=—, chunk=0x1'); assert.equal(s.rate, null);
  s = reduceStatus(s, '[PuzzleBox] HIT verified priv=0xdead address=1x'); assert.ok(s.hit);
  s = reduceStatus(s, '[PuzzleBox] ERROR  WebGPU unavailable, x'); assert.equal(s.phase, 'error');
  assert.ok(!redact('HIT verified priv=0xdeadBEEF address=1x').includes('dead'));
});

test('server', async () => {
  const lines = [];
  const srv = await startServer({ root: path.join(__dirname, '..', 'app'), onLog: (l) => lines.push(l) });
  const req = (method, p, { body, headers } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: srv.port, method, path: p, headers }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ code: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(c) }));
    }); r.on('error', reject); r.end(body);
  });
  let r = await req('GET', '/'); assert.equal(r.code, 200); assert.match(r.type, /html/);
  r = await req('GET', '/src/main.js'); assert.equal(r.code, 200); assert.match(r.type, /javascript/);
  r = await req('GET', '/fonts/anton-latin.woff2'); assert.equal(r.code, 200);
  // files that exist ONLY outside app/ (electron/main.js, native/src/fe.h): every traversal spelling must fail
  for (const p of ['/%2e%2e/electron/main.js', '/..%2felectron/main.js', '/../electron/main.js', '/%2e%2e%2fnative/src/fe.h',
    '/src/..%2f..%2felectron/main.js', '/%252e%252e/electron/main.js', '/..\\electron\\main.js']) {
    r = await req('GET', p); assert.notEqual(r.code, 200, p);
    assert.ok(!r.body.toString().includes('require('), p);
  }
  r = await req('GET', '/', { headers: { host: 'evil.example' } }); assert.equal(r.code, 403);
  r = await req('POST', '/__puzzlebox_log', { body: JSON.stringify({ line: '[PuzzleBox] hi' }) }); assert.equal(r.code, 204);
  r = await req('POST', '/__puzzlebox_log', { body: '{}', headers: { origin: 'http://evil.example' } }); assert.equal(r.code, 404);
  r = await req('POST', '/other', { body: '{}' }); assert.equal(r.code, 404);
  assert.deepEqual(lines, ['[PuzzleBox] hi']);
  await srv.close();
});

test('claim-watch log lines: parsed, mapped to notifications, and only warn/critical/success notify', () => {
  const line = (lvl, kind, msg) => `[PuzzleBox] CLAIM ${lvl} ${kind} ${msg}`;
  assert.deepEqual(parseClaimLine(line('critical', 'lost-race', 'ALERT: prize input x:0 was spent')), { level: 'critical', kind: 'lost-race', msg: 'ALERT: prize input x:0 was spent' });
  assert.equal(parseClaimLine('[PuzzleBox] SEARCH START range=1'), null);
  assert.equal(parseClaimLine('[PuzzleBox] CLAIM bogus kind msg'), null);
  assert.equal(claimNotification(parseClaimLine(line('info', 'started', 'Watching'))), null, 'info stays in the log');
  const lost = claimNotification(parseClaimLine(line('critical', 'lost-race', 'ALERT')));
  assert.equal(lost.urgency, 'critical'); assert.equal(lost.raise, true); assert.match(lost.title, /may have been taken/);
  const conf = claimNotification(parseClaimLine(line('success', 'confirmed', 'CONFIRMED: in block 5')));
  assert.equal(conf.urgency, 'normal'); assert.equal(conf.raise, false); assert.match(conf.title, /confirmed/);
  assert.equal(claimNotification(parseClaimLine(line('warn', 'stalled', 'No confirmation'))).urgency, 'normal');
  assert.ok(claimNotification(parseClaimLine(line('warn', 'stalled', 'x'.repeat(500)))).body.length <= 230, 'long messages are truncated');
  const st = reduceStatus(initialStatus(), line('warn', 'stalled', 'No confirmation yet'));
  assert.deepEqual(st.claim, { level: 'warn', kind: 'stalled', msg: 'No confirmation yet' });
  assert.equal(st.phase, 'starting', 'a claim event does not disturb the search state');
});
