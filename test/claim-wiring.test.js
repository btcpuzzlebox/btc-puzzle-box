'use strict';
// Static checks that keep the claim code and the loader honest with each other.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const SRC = path.join(__dirname, '..', 'app', 'src');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');

test('no module imports third-party code from a URL except the loader (claim-libs.js)', () => {
  const offenders = fs.readdirSync(SRC).filter((f) => f.endsWith('.js') && f !== 'claim-libs.js')
    .filter((f) => /(\bfrom\s+|\bimport\s*\()\s*["'`]https?:\/\//.test(read(f)));
  assert.deepEqual(offenders, [], 'these still import from a URL: ' + offenders.join(', '));
});

test('prize-claim.js and claim-relay.js go through the loader', () => {
  assert.match(read('prize-claim.js'), /import \{ loadBtcSigner \} from "\.\/claim-libs\.js"/);
  assert.match(read('prize-claim.js'), /const \{ btc, hex \} = await loadBtcSigner\(\)/);
  assert.match(read('claim-relay.js'), /import \{ loadNostrTools \} from "\.\/claim-libs\.js"/);
  assert.match(read('main.js'), /claimLibsPreflight\(\)/, 'startup preflight is called');
});

test('everything the claim code calls on the libraries is covered by the loader\'s export check', async () => {
  const { EXPECTED_EXPORTS } = await import('../app/src/claim-libs.js');
  const uniq = (a) => [...new Set(a)];
  const btcUsed = uniq([...read('prize-claim.js').matchAll(/\bbtc\.([A-Za-z_]\w*)/g)].map((m) => m[1]));
  assert.ok(btcUsed.length > 0);
  for (const n of btcUsed) assert.ok(EXPECTED_EXPORTS.btc.includes(n), `prize-claim.js uses btc.${n} but the loader does not verify it`);
  const hexUsed = uniq([...read('prize-claim.js').matchAll(/\bhex\.([A-Za-z_]\w*)/g)].map((m) => m[1]));
  for (const n of hexUsed) assert.ok(EXPECTED_EXPORTS.base.includes(`hex.${n}`), `prize-claim.js uses hex.${n} but the loader does not verify it`);
  const relay = read('claim-relay.js');
  const destructured = uniq([...relay.matchAll(/const \{([^}]+)\} = await loadNostrTools\(\)/g)].flatMap((m) => m[1].split(',').map((s) => s.trim().split(':')[0].trim())).filter(Boolean));
  assert.ok(destructured.length > 0);
  const heads = EXPECTED_EXPORTS.nostr.map((p) => p.split('.')[0]);
  for (const n of destructured) assert.ok(heads.includes(n), `claim-relay.js uses ${n} from nostr-tools but the loader does not verify it`);
  // methods used on the destructured modules
  for (const m of relay.matchAll(/\b(nip19|nip59)\.(\w+)/g)) assert.ok(EXPECTED_EXPORTS.nostr.includes(`${m[1]}.${m[2]}`), `${m[1]}.${m[2]} is used but not verified`);
});

test('the app\'s local server delivers vendored files byte for byte, and answers 404 for a missing manifest', async () => {
  const http = require('node:http');
  const os = require('node:os');
  const crypto = require('node:crypto');
  const { startServer } = require('../electron/server');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-vend-'));
  fs.mkdirSync(path.join(root, 'vendor'));
  const bundle = Buffer.concat([Buffer.from('// h\u00e9llo \u2713 \u{1F512}\nexport const x = 1;\n', 'utf8'), Buffer.from([0x0d, 0x0a, 0x00, 0xff])]);
  fs.writeFileSync(path.join(root, 'vendor', 'btc-signer.js'), bundle);
  const srv = await startServer({ root });
  const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: srv.port, path: p }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ code: res.statusCode, type: res.headers['content-type'], cache: res.headers['cache-control'], body: Buffer.concat(c) }));
  }).on('error', reject));
  const miss = await get('/vendor/MANIFEST.json');
  assert.equal(miss.code, 404, 'absent manifest must be a plain 404 (the loader reads that as "not vendored")');
  const hit = await get('/vendor/btc-signer.js');
  assert.equal(hit.code, 200); assert.match(hit.type, /javascript/); assert.equal(hit.cache, 'no-cache');
  assert.equal(crypto.createHash('sha256').update(hit.body).digest('hex'), crypto.createHash('sha256').update(bundle).digest('hex'), 'bytes unchanged');
  fs.writeFileSync(path.join(root, 'vendor', 'MANIFEST.json'), '{"bundles":{}}');
  const mf = await get('/vendor/MANIFEST.json'); assert.equal(mf.code, 200); assert.match(mf.type, /json/);
  await srv.close();
});
