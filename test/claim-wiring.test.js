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

// ---- the page's recoveredKeys copy (app/src/claim-queue.js): the fingerprint only when the main process says it is sealed
const mem = () => { const m = new Map(); globalThis.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; return m; };
const saved = (m) => JSON.parse(m.get('puzzlecrack.recoveredKeys') || '[]');

test('recoveredKeys: sealed in the app -> only the fingerprint; no answer, an error, or no bridge -> the full entry', async () => {
  const { saveRecoveredKeyOrSealed } = await import('../app/src/claim-queue.js');
  const entry = { privHex: 'ab'.repeat(32), address: '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU' };
  let m = mem();
  assert.deepEqual(await saveRecoveredKeyOrSealed(entry, { puzzle: 71, claimSealed: async () => ({ sealed: true, privFp: '0123abcd' }) }), { kept: 'sealed', storage: 'keyring' });
  let [e] = saved(m);
  assert.deepEqual(Object.keys(e).sort(), ['address', 'privFp', 'puzzle', 'savedAt', 'sealedInApp']);
  assert.equal(e.sealedInApp, true); assert.equal(e.privFp, '0123abcd'); assert.ok(!m.get('puzzlecrack.recoveredKeys').includes(entry.privHex));
  for (const claimSealed of [async () => ({ sealed: false }), async () => { throw new Error('ipc'); }, () => new Promise(() => {}), undefined, async () => ({ sealed: true, privFp: 'nonsense' })]) {
    m = mem();
    assert.deepEqual(await saveRecoveredKeyOrSealed(entry, { puzzle: 71, claimSealed, timeoutMs: 20 }), { kept: 'full', storage: null });
    [e] = saved(m);
    assert.equal(e.privHex, entry.privHex); assert.equal(e.privFp, undefined); assert.equal(e.sealedInApp, undefined);
  }
});

test('recoveredKeys: the storage field passes through; a Windows-sealed answer saves only the fingerprint', async () => {
  const { saveRecoveredKeyOrSealed } = await import('../app/src/claim-queue.js');
  const entry = { privHex: 'cd'.repeat(32), address: '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU' };
  const m = mem();
  assert.deepEqual(await saveRecoveredKeyOrSealed(entry, { puzzle: 71, claimSealed: async () => ({ sealed: true, privFp: '89abcdef', storage: 'windows' }) }), { kept: 'sealed', storage: 'windows' });
  const [e] = saved(m);
  assert.deepEqual(Object.keys(e).sort(), ['address', 'privFp', 'puzzle', 'savedAt', 'sealedInApp']);
  assert.ok(!m.get('puzzlecrack.recoveredKeys').includes(entry.privHex));
  mem();   // anything but "windows" is the keyring's wording
  assert.deepEqual(await saveRecoveredKeyOrSealed(entry, { puzzle: 71, claimSealed: async () => ({ sealed: true, privFp: '89abcdef', storage: '<b>x</b>' }) }), { kept: 'sealed', storage: 'keyring' });
  // the page's note and banner pick their wording from it
  const page = fs.readFileSync(path.join(__dirname, '..', 'app', 'src', 'main.js'), 'utf8');
  assert.match(page, /keyStorage === "windows" \? "sealed to your Windows account \(only you, on this computer, can open it\)"/);
  // the claim record goes when the claim ends, the key's file stays: the note names the folder
  assert.match(page, /in the app's folder; open it with the tray's "Show found key…"/);
  assert.doesNotMatch(page, /in the app's claim record/);
  assert.match(page, /r\.storage === "windows"/);
});

test('Windows: the shared sealer seals the claim key (no inline DPAPI sealer); app:claim-sealed says what sealed it', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.doesNotMatch(main, /safeStorage\.(encryptString|decryptString)/, 'no inline sealer left');
  assert.match(main, /if \(keySealer\) claimKeyMod\.setKeySealer\(keySealer\)/);
  const h = main.slice(main.indexOf("ipcMain.handle('app:claim-sealed'"), main.indexOf("ipcMain.handle('app:claim-drill'"));
  assert.match(h, /storage: sealWords\(\)\.storage/);
});

test('--show-found-key: Windows opens the tray dialog and quits; Linux prints', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  const cli = main.slice(main.indexOf('function showFoundKeyCli()'), main.indexOf('// ---------------------------------------------------------------- claims in progress'));
  const win = cli.slice(cli.indexOf("if (process.platform === 'win32')"), cli.indexOf('process.stdout.write'));
  assert.match(win, /showFoundKeys\(store\)/); assert.match(win, /app\.exit\(0\)/); assert.doesNotMatch(win, /stdout/);
  assert.ok(cli.indexOf("process.platform === 'win32'") < cli.indexOf('process.stdout.write'), 'Windows returns before printing');
  assert.match(main, /async function showFoundKeys\(store = claimStore\)[\s\S]*?dialog\.showMessageBox/);
});

test('the preload exposes app:claim-sealed and main.js checks the sender and answers only for sealed records', () => {
  const root = path.join(__dirname, '..', 'electron');
  assert.match(fs.readFileSync(path.join(root, 'preload.js'), 'utf8'), /claimSealed: \(priv\) => ipcRenderer\.invoke\('app:claim-sealed'/);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const h = main.slice(main.indexOf("ipcMain.handle('app:claim-sealed'"), main.indexOf("ipcMain.handle('app:claim-drill'"));
  assert.match(h, /untrusted sender/); assert.match(h, /r\.sealed \|\| r\.sealedUnopened/);
  assert.match(main, /process\.argv\.includes\('--show-found-key'\)/);
});
