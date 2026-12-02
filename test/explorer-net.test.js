'use strict';
// electron/explorer-net.js: explorer GETs in one session per explorer; a stall drops only that explorer's connections.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createExplorerNet, explorerUrl } = require('../electron/explorer-net');

// A fake Electron session per host: fetch answers by plan ('ok', 'hang', 'fail', or a status), counts the drops.
function fakeSessions(plan) {
  const s = {};
  for (const host of ['mempool.space', 'blockstream.info']) {
    s[host] = {
      drops: 0, calls: [],
      closeAllConnections: async () => { s[host].drops++; },
      fetch: (url, init) => {
        s[host].calls.push({ url, init });
        const how = plan(host, url);
        if (how === 'hang') return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
        if (how === 'fail') return Promise.reject(new Error('net::ERR_CONNECTION_RESET'));
        const status = typeof how === 'number' ? how : 200;
        return Promise.resolve({ status, statusText: 'x', text: async () => `{"from":"${host}"}` });
      },
    };
  }
  return s;
}

test('only https GETs of a listed explorer\'s /api/ are made', () => {
  assert.equal(explorerUrl('https://mempool.space/api/address/1abc').hostname, 'mempool.space');
  assert.equal(explorerUrl('https://blockstream.info/api/fee-estimates').hostname, 'blockstream.info');
  for (const bad of ['http://mempool.space/api/x', 'https://evil.example/api/x', 'https://mempool.space/address/x',
    'https://mempool.space:8443/api/x', 'https://u:p@mempool.space/api/x', 'https://mempool.space.evil.example/api/x', 'not a url'])
    assert.throws(() => explorerUrl(bad), /not an explorer URL/, bad);
});

test('an answer comes back as status and text, with no cache and no redirects; nothing is dropped', async () => {
  const s = fakeSessions(() => 'ok');
  const net = createExplorerNet({ sessionFor: (h) => s[h] });
  assert.deepEqual(await net.get('1:1', 'https://mempool.space/api/address/a'), { status: 200, statusText: 'x', body: '{"from":"mempool.space"}' });
  const init = s['mempool.space'].calls[0].init;
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(s['mempool.space'].drops, 0);
  assert.equal(net.inflight(), 0);
});

test('an HTTP error is an answer, not a stall: the connection is kept', async () => {
  const s = fakeSessions(() => 429);
  const net = createExplorerNet({ sessionFor: (h) => s[h] });
  assert.equal((await net.get('1:1', 'https://mempool.space/api/address/a')).status, 429);
  assert.equal(s['mempool.space'].drops, 0);
});

test('a request with no answer in time drops that explorer\'s connections, and only that explorer\'s', async () => {
  const s = fakeSessions((h) => (h === 'mempool.space' ? 'hang' : 'ok'));
  const logs = [];
  const net = createExplorerNet({ sessionFor: (h) => s[h], timeoutMs: 20, log: (l) => logs.push(l) });
  await assert.rejects(net.get('1:1', 'https://mempool.space/api/address/a'), /no answer in/);
  assert.equal(s['mempool.space'].drops, 1);
  assert.equal(s['blockstream.info'].drops, 0, 'the other explorer keeps its connections');
  assert.match(logs.join('\n'), /mempool\.space: no answer in .* dropped, the next request opens a fresh one/);
  assert.equal(net.inflight(), 0);
});

test('the page giving up (abort) ends the request here and drops the stalled connection', async () => {
  const s = fakeSessions(() => 'hang');
  const net = createExplorerNet({ sessionFor: (h) => s[h] });
  const p = net.get('7:3', 'https://blockstream.info/api/tx/ab/hex');
  assert.equal(net.inflight(), 1);
  net.abort('7:3');
  await assert.rejects(p, /the page gave up waiting/);
  assert.equal(s['blockstream.info'].drops, 1);
  net.abort('7:3');   // already over: nothing happens
  net.abort('nope');
});

test('a network failure drops the connections too; a burst of failures is one drop', async () => {
  let t = 1000;
  const s = fakeSessions(() => 'fail');
  const net = createExplorerNet({ sessionFor: (h) => s[h], now: () => t, resetGapMs: 10000 });
  await assert.rejects(net.get('1:1', 'https://mempool.space/api/a/1'), /request failed \(net::ERR_CONNECTION_RESET\)/);
  await assert.rejects(net.get('1:2', 'https://mempool.space/api/a/2'));
  assert.equal(s['mempool.space'].drops, 1, 'within the gap: one drop');
  t += 10000;
  await assert.rejects(net.get('1:3', 'https://mempool.space/api/a/3'));
  assert.equal(s['mempool.space'].drops, 2);
});

test('a URL that is not an explorer\'s is refused before anything is asked; ids are not reused while running', async () => {
  const s = fakeSessions(() => 'hang');
  const net = createExplorerNet({ sessionFor: (h) => s[h] });
  await assert.rejects(net.get('1:1', 'https://slipstream.mara.com/api/x'), /not an explorer URL/);
  assert.equal(s['mempool.space'].calls.length + s['blockstream.info'].calls.length, 0);
  const p = net.get('1:1', 'https://mempool.space/api/a');
  await assert.rejects(net.get('1:1', 'https://mempool.space/api/b'), /already running/);
  net.abort('1:1');
  await assert.rejects(p);
});

test('the app: one in-memory session per explorer, trusted-sender IPC, bridged in every engine mode', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.js'), 'utf8');
  const fn = main.slice(main.indexOf('function startExplorerNet()'), main.indexOf('// ---------------------------------------------------------------- power guard'));
  assert.match(fn, /session\.fromPartition\(`explorer-\$\{h\}`\)/, 'one session per explorer, not persisted');
  assert.match(fn, /ipcMain\.handle\('net:explorer-get', \(e, id, url\) => \{ if \(!trusted\(e\)\) throw new Error\('untrusted sender'\); return explorers\.get\(key\(e, id\), String\(url\)\)\.catch\(\(err\) => \(\{ error: err\.message \}\)\)/);
  assert.match(fn, /ipcMain\.on\('net:explorer-abort', \(e, id\) => \{ if \(trusted\(e\)\)/);
  assert.match(main, /\n {2}startExplorerNet\(\);[^\n]*\n {2}startClaims\(\);/, 'started beside the claims, in every engine mode');
  const bridge = preload.slice(preload.indexOf("exposeInMainWorld('puzzleboxNet'"));
  assert.ok(preload.indexOf("exposeInMainWorld('puzzleboxNet'") < preload.indexOf('const native = '), 'not only with the native engine');
  assert.match(bridge, /explorerGet: \(id, url\) => ipcRenderer\.invoke\('net:explorer-get', String\(id\), String\(url\)\)/);
  assert.match(bridge, /explorerAbort: \(id\) => ipcRenderer\.send\('net:explorer-abort', String\(id\)\)/);
});
