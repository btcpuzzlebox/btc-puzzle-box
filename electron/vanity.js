'use strict';
// Vanity address search: main-process side. Pure Node (electron objects are injected) so it is testable.
//
//   * the page sends only the wanted pattern; the search parameters are recomputed HERE from app/src/vanity-pattern.js;
//   * every key the worker reports is re-derived into an address by an independent implementation
//     (app/src/reference/address.js, pure JS) and checked against the pattern (app/src/vanity-check.js, which shares no
//     code with the pattern compiler) before it is shown or counted;
//   * each verified key is written to its own file (0600, never overwritten) BEFORE the page hears about it;
//   * keys are never logged.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function base58(bytes) {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
// Wallet Import Format for a compressed-key address (what every wallet's "import private key" accepts).
function toWif(privHex) {
  const payload = Buffer.concat([Buffer.from([0x80]), Buffer.from(privHex.padStart(64, '0'), 'hex'), Buffer.from([0x01])]);
  return base58(Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]));
}

// Inside a packaged app the page modules are unpacked next to app.asar (package.json "asarUnpack"): dynamic import()
// of an ES module needs a real file.
const unpackedDir = (dir) => dir.replace(/app\.asar(?=$|[\\/])/, 'app.asar.unpacked');

const DIR_NAME = 'vanity-keys';
const keysDir = (userDataDir) => path.join(userDataDir, DIR_NAME);

// patternLine: app/src/vanity-check.js formatPattern, which keeps the line of earlier versions for starts / ends with.
function saveVanityKey(userDataDir, { addr, privHex, wif, patternLine, type = 'p2pkh' }, now = new Date()) {
  const segwit = type === 'p2wpkh';
  const dir = keysDir(userDataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `VANITY-${addr}-${now.toISOString().replace(/[:.]/g, '-')}.txt`);
  fs.writeFileSync(file,
    `BTC Puzzle Box vanity address\n` +
    `address: ${addr}\n` +
    `private key (WIF, compressed): ${wif}\n` +
    `private key (hex): ${privHex}\n` +
    `pattern: ${patternLine || '-'}\n` +
    `found: ${now.toISOString()}\n` +
    `Anyone who has this file can spend the coins sent to this address. Keep it private and back it up:\n` +
    (segwit
      ? `if it is lost, so is the address. This is a native SegWit (P2WPKH) address: a wallet must be told so, or it\n` +
        `will look at the 1... address of the same key and show nothing. Electrum / Sparrow: import  p2wpkh:${wif}\n` +
        `Bitcoin Core: importdescriptors with  wpkh(${wif})  (add the checksum from getdescriptorinfo).\n`
      : `if it is lost, so is the address. Import the WIF into a wallet to spend from it.\n`),
    { mode: 0o600, flag: 'wx' });
  return file;
}

function listVanityKeys(userDataDir, limit = 500) {
  const dir = keysDir(userDataDir);
  let names; try { names = fs.readdirSync(dir).filter((n) => /^VANITY-(?:[1-9A-HJ-NP-Za-km-z]+|bc1q[02-9ac-hj-np-z]+)-.+\.txt$/.test(n)); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const file = path.join(dir, name), t = fs.readFileSync(file, 'utf8');
      const g = (re) => (t.match(re) || [])[1] || '';
      const addr = g(/^address: (\S+)$/m), wif = g(/^private key \(WIF, compressed\): (\S+)$/m), priv = g(/^private key \(hex\): ([0-9a-f]{64})$/m);
      if (addr && wif && priv) out.push({ addr, wif, priv, file, at: g(/^found: (\S+)$/m), pattern: g(/^pattern: (.*)$/m) });
    } catch { /* unreadable file: skip */ }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, limit);
}

// A found key the user no longer wants: only a VANITY-*.txt file directly in the keys folder (never anything else),
// after the user confirms (confirmDelete shows the address), moved to the trash (trashItem), never erased outright.
// Returns true when it was moved, false when the user said no.
const VANITY_FILE = /^VANITY-(?:[1-9A-HJ-NP-Za-km-z]+|bc1q[02-9ac-hj-np-z]+)-.+\.txt$/;
async function deleteVanityKey(userDataDir, file, { trashItem, confirmDelete }) {
  const dir = keysDir(userDataDir), f = path.resolve(String(file || ''));
  if (path.dirname(f) !== dir || !VANITY_FILE.test(path.basename(f))) throw new Error('not a vanity key file');
  const addr = ((fs.readFileSync(f, 'utf8').match(/^address: (\S+)$/m)) || [])[1] || path.basename(f);
  if (!(await confirmDelete(addr))) return false;
  await trashItem(f);
  return true;
}

// Verify a worker-reported key independently. Returns { ok, addr, wif, privHex } or { ok:false, why }.
async function verifyVanityHit(msg, plan, { privToAddress, privToP2wpkhAddress, matchesPattern }) {
  const privHex = String(msg.priv || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(privHex)) return { ok: false, why: 'malformed key' };
  const k = BigInt('0x' + privHex);
  if (k <= 0n || k >= N) return { ok: false, why: 'key outside the valid range' };
  const derive = plan.type === 'p2wpkh' ? privToP2wpkhAddress : privToAddress;
  if (typeof derive !== 'function') return { ok: false, why: 'no reference encoder for this address type' };
  const addr = await derive(k);
  if (addr !== msg.addr) return { ok: false, why: 'address derived independently differs from the worker\'s' };
  if (!matchesPattern(addr, plan.pattern)) return { ok: false, why: 'address does not match the requested pattern' };
  return { ok: true, addr, privHex, wif: toWif(privHex) };
}

// Only these fields of the page's request, as plain values: the plan is built again from them here, and buildPlan
// refuses whatever is out of range.
const wishOf = (o) => ({
  kind: String(o.kind || 'ends'), type: o.type === 'p2wpkh' ? 'p2wpkh' : 'p2pkh', want: Number(o.want),
  prefix: String(o.prefix || ''), suffix: String(o.suffix || ''), ignoreCase: o.ignoreCase === true,   // starts / ends with
  cls: String(o.cls || ''), except: Number(o.except), run: Number(o.run), char: String(o.char || ''),  // made only of, repeated
  source: String(o.source || ''),                                                                      // regexp
});
// What electron/native.js startVanity takes for each kind of plan.
const workerPlan = (p) => {
  if (p.mode === 'dfa') return { type: p.type, mode: 'dfa', dfa: p.dfa, want: p.want };
  if (p.type === 'p2wpkh') return { type: 'p2wpkh', mode: p.mode, windows: p.windows, rows: p.rows, want: p.want };
  return { mode: p.mode, windows: p.windows, residues: p.residues, sufMod: p.sufMod, want: p.want };
};

function setupVanity({ ipcMain, engine, appDir, getVanityWebContents, isTrustedUrl, userDataDir, openFolder = () => {}, getThrottle = () => 100, log = () => {},
                       loadPattern, loadCheck, loadAddress, trashItem = async () => { throw new Error('deleting is not available'); }, confirmDelete = async () => false }) {
  const src = (...f) => pathToFileURL(path.join(unpackedDir(appDir), 'app', 'src', ...f)).href;
  const patternUrl = src('vanity-pattern.js'), checkUrl = src('vanity-check.js'), addressUrl = src('reference', 'address.js');
  const pattern = loadPattern || (() => import(patternUrl));
  const check = loadCheck || (() => import(checkUrl));
  const address = loadAddress || (() => import(addressUrl));
  let plan = null, found = 0, chain = Promise.resolve();

  const send = (m) => { const wc = getVanityWebContents(); if (wc && !wc.isDestroyed()) wc.send('vanity:event', m); };

  engine.on('event', (m, kind) => {
    const mine = kind === 'vanity' || m.kind === 'vanity' || m.ev === 'vhit';
    if (!mine) {
      // engine-level news the vanity page also needs
      if (m.ev === 'status' || (m.ev === 'fatal')) send(m);
      return;
    }
    if (m.ev === 'vhit') {
      const p = plan;
      chain = chain.then(async () => {
        if (!p) return;
        try {
          const [{ matchesPattern, formatPattern }, { privToAddress, privToP2wpkhAddress }] = [await check(), await address()];
          const v = await verifyVanityHit(m, p, { privToAddress, privToP2wpkhAddress, matchesPattern });
          if (!v.ok) { log(`vanity candidate rejected: ${v.why}`); send({ ev: 'reject', msg: `A candidate failed independent verification and was discarded (${v.why}).` }); return; }
          let file = null, fileError = null;
          try { file = saveVanityKey(userDataDir, { addr: v.addr, privHex: v.privHex, wif: v.wif, patternLine: formatPattern(p.pattern), type: p.type }); log(`vanity key file written: ${file}`); }
          catch (e) { fileError = e.message; log(`could not write vanity key file: ${e.message}`); }
          found++;
          send({ ev: 'vfound', n: found, want: p.want, type: p.type, pattern: formatPattern(p.pattern), addr: v.addr, wif: v.wif, priv: v.privHex, file, fileError, at: new Date().toISOString() });
        } catch (e) { log(`vanity verification error: ${e.message}`); send({ ev: 'reject', msg: `Verification failed: ${e.message}` }); }
      });
      return;
    }
    if (m.ev === 'stopped') { chain = chain.then(() => send(m)); return; }   // after every pending key has been delivered
    send(m);
  });

  const trusted = (e) => !!(e && e.senderFrame && isTrustedUrl(String(e.senderFrame.url || '')));
  const guard = (fn) => (e, ...a) => { if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a); };

  ipcMain.handle('vanity:info', guard(async () => {
    const info = await engine.whenReady();
    // puzzleRunning: the GPU is busy with the puzzle search, public-key (kangaroo) puzzles included
    return { gpu: info.gpu, selftest: info.selftest, running: engine.kind === 'vanity', puzzleRunning: engine.kind === 'puzzle' || engine.kind === 'kangaroo' };
  }));
  ipcMain.handle('vanity:start', guard(async (o) => {
    if (!o || typeof o !== 'object') throw new Error('invalid parameters');
    const { buildPlan } = await pattern();
    const p = buildPlan(wishOf(o));
    if (p.error) throw new Error(p.error);
    await engine.whenReady();
    if (engine.kind === 'kangaroo') throw new Error('The puzzle search is running. Stop it first: the GPU runs one search at a time.');
    engine.startVanity(workerPlan(p), getThrottle());
    plan = { type: p.type, want: p.want, pattern: p.pattern }; found = 0;
    return { type: p.type, kind: p.kind, pattern: p.pattern, prefix: p.prefix, suffix: p.suffix, want: p.want, ignoreCase: p.ignoreCase, expectedKeys: p.expectedKeys };
  }));
  ipcMain.handle('vanity:stop', guard(() => { if (engine.kind === 'vanity') engine.stopSearch(); return true; }));
  ipcMain.handle('vanity:list', guard(() => listVanityKeys(userDataDir)));
  ipcMain.handle('vanity:delete', guard(async (file) => {
    const done = await deleteVanityKey(userDataDir, file, { trashItem, confirmDelete });
    if (done) log(`vanity key file moved to the trash: ${path.basename(String(file))}`);
    return done;
  }));
  ipcMain.handle('vanity:open-folder', guard(() => { fs.mkdirSync(keysDir(userDataDir), { recursive: true, mode: 0o700 }); openFolder(keysDir(userDataDir)); return true; }));
}

module.exports = { unpackedDir, setupVanity, saveVanityKey, listVanityKeys, deleteVanityKey, verifyVanityHit, toWif, keysDir };
