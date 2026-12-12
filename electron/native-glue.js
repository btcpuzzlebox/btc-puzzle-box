'use strict';
// Connects a NativeEngine to the page: IPC handlers with sender validation, event forwarding, and a
// last-resort copy of any key the worker reports. Pure Node (ipcMain etc. are injected) so it is testable.
const fs = require('node:fs');
const path = require('node:path');
const { sealChecked, sealerLabel } = require('./key-sealer');

// If the renderer crashes or is reloaded at the wrong moment, the page never gets to store the key. The
// worker has already verified it on the CPU, so persist it (0600, never overwritten) before anything else.
// With a sealer (the Linux login keyring, or the Windows account) the file is written plain first, as ever; then the key
// is sealed, opened again and compared, and only if it matches the file is rewritten (temp file, rename, 0600) with the
// sealed key line. If any step fails it stays plain, and says so in the log.
const sealedLine = (label) => `private key (sealed with ${label.with}): `;
const SEALED_RE = /^private key \(sealed with [^)\n]+\): ([A-Za-z0-9+/=]+)\s*$/m;   // any label: Linux and Windows files alike
const PLAIN_LINE = 'private key (hex): ';
const foundKeyText = (line, now) => `BTC Puzzle Box found a key that matches the target address.\n${line}\nfound: ${now.toISOString()}\n` +
  'Keep this file private. The app also keeps the key in its own storage and uses it to build the claim.\n';
// Windows: only the tray item, as the app's .exe is not on the PATH there
const sealedHelp = (label) => `The key is ${label.where}: this file alone does not open it. To see it, use the tray menu's "Show found key…"` +
  (label.storage === 'windows' ? '.\n' : ' or run: btc-puzzle-box --show-found-key\n');
function saveFoundKey(dir, privHex, now = new Date(), sealer = null, log = () => {}) {
  if (!/^[0-9a-f]{1,64}$/i.test(privHex)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `FOUND-KEY-${now.toISOString().replace(/[:.]/g, '-')}.txt`);
  fs.writeFileSync(file, foundKeyText(PLAIN_LINE + privHex, now), { mode: 0o600, flag: 'wx' });
  if (sealer) {
    const sealed = sealChecked(sealer, privHex);
    const label = sealerLabel(sealer.backend);
    if (!sealed) log('found-key file: the seal did not check out; the key stays in the plain 0600 file');
    else {
      const tmp = `${file}.tmp`;
      try {
        try { fs.unlinkSync(tmp); } catch { /* none */ }
        const fd = fs.openSync(tmp, 'wx', 0o600);
        try { fs.writeSync(fd, foundKeyText(sealedLine(label) + sealed, now) + sealedHelp(label)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
      } catch (e) { try { fs.unlinkSync(tmp); } catch { /* none */ } log(`found-key file: could not rewrite it sealed (${e.message}); it stays plain`); }
    }
  }
  return file;
}

// The FOUND-KEY files in dir, for the tray and `--show-found-key`: [{ file, key, ok, sealed }]. A plain file gives its key;
// a sealed one is opened with the sealer, and one that will not open (a locked keyring, a reset Windows password) has ok
// false and no key. Nothing is changed.
function listFoundKeys(dir, sealer = null) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^FOUND-KEY-.*\.txt$/.test(n)).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { out.push({ file, key: null, ok: false, sealed: false }); continue; }
    const plain = /^private key \(hex\): ([0-9a-f]{1,64})\s*$/im.exec(text);
    const sealedM = SEALED_RE.exec(text);
    if (plain) out.push({ file, key: plain[1].toLowerCase(), ok: true, sealed: false });
    else if (sealedM) {
      let key = null;
      try { const k = sealer ? sealer.open(sealedM[1]) : null; if (typeof k === 'string' && /^[0-9a-f]{1,64}$/i.test(k)) key = k.toLowerCase(); } catch { /* locked or reset */ }
      out.push({ file, key, ok: !!key, sealed: true });
    } else out.push({ file, key: null, ok: false, sealed: false });
  }
  return out;
}

// Every found key the user can ask to see: the FOUND-KEY files, and the claim records sealed with the sealer (opened or
// not), each with its puzzle and address when a claim record knows them. -> [{ key|null, ok, file, puzzle, address, sealed }]
function gatherFoundKeys({ dir, sealer = null, store = null }) {
  let records = [], receipts = [];
  try { if (store) { records = store.active(); receipts = store.receipts(); } } catch { /* the files alone */ }
  const fp = (k) => (store ? store.fingerprint(k) : null);
  const about = (key) => {
    const f = key && fp(key);
    const r = f && (records.find((x) => (x.privFp || (x.priv && fp(x.priv))) === f) || receipts.find((x) => x.privFp === f));
    return r ? { puzzle: r.puzzle, address: r.address } : {};
  };
  const files = listFoundKeys(dir, sealer).map((e) => ({ ...e, ...about(e.key) }));
  const shown = new Set(files.filter((e) => e.ok).map((e) => fp(e.key)));
  const fromClaims = records.filter((r) => (r.sealed || r.sealedUnopened) && !shown.has(r.privFp || fp(r.priv)))
    .map((r) => ({ file: store.fileOf(r.id), key: r.priv || null, ok: !!r.priv, sealed: true, puzzle: r.puzzle, address: r.address }));
  return [...files, ...fromClaims];
}

// what `--show-found-key` prints: plain keys for the ones that open, file paths for the ones that do not. label: the
// sealer's wording (key-sealer.js sealerLabel); the login keyring by default
function formatFoundKeys(list, label = sealerLabel()) {
  if (!list.length) return 'No found key on this computer.\n';
  return list.map((e) => {
    const head = `${e.puzzle ? `puzzle #${e.puzzle}` : 'found key'}${e.address ? `, address ${e.address}` : ''}`;
    return e.ok ? `${head}\nprivate key (hex): ${e.key}\nfile: ${e.file}\n`
      : `${head}\nThe key is in this file, but ${label.opener} could not open it here: ${e.file}\nNothing was changed.\n`;
  }).join('\n');
}

// claims (electron/claim-supervisor.js): with it, a search needs the puzzle and a valid payout address at Start. They are
// kept as the search's context (the target address from the main process's own puzzle table, never the page's), and a
// key found becomes a claim record with that context at once, before the page hears of it. A later edit of the payout
// field changes nothing; a hit just after a Stop still has its context.
// The page is gone (reloaded, crashed, closed): nobody can see or stop the search any more, so end it. Hits, DPs and
// vanity keys are already saved by the main process. Nothing running: nothing is sent to the workers.
function stopOnPageGone({ engine, runner }) {
  if (runner && runner.run) runner.stop();
  else if (engine && engine.kind) engine.stopSearch();
}

function setupNative({ ipcMain, engine, getWebContents, isTrustedUrl, userDataDir, runner = null, kangarooTarget = null, onHit = () => {}, log = () => {},
                       claims = null, sealer = null, puzzleAddress = async () => null, isValidAddress = () => false, practiceTarget = async () => null }) {
  let context = null;   // { puzzle, address, payout } of the last search started
  // The practice puzzle (already solved) is searched like any other, but never claimed. Its target and range come from the
  // main process's own table, and a search is only practice if it searches exactly those. A key found is told apart by
  // its value: the practice range holds no prize puzzle's key, so a late hit is never taken for the other search's.
  let practice = null;
  const isPracticeKey = (priv) => {
    if (!practice || !/^[0-9a-f]{1,64}$/i.test(priv)) return false;
    const k = BigInt(`0x${priv}`);
    return k >= practice.start && k <= practice.end;
  };
  const arm = async (o, source) => {
    const p = Number.isInteger(o.puzzle) ? await practiceTarget(o.puzzle) : null;
    if (p) {
      const same = (hex, v) => /^[0-9a-f]{1,64}$/i.test(String(hex)) && BigInt(`0x${hex}`) === v;
      if (source !== 'scan' || String(o.pkh).toLowerCase() !== p.pkh || !same(o.rangeStart, p.start) || !same(o.rangeEnd, p.end)) {
        throw new Error('invalid parameters: not the practice puzzle\'s target and range');
      }
      if (claims && (typeof o.payout !== 'string' || !isValidAddress(o.payout.trim()))) throw new Error('a valid payout address is required');
      practice = p;   // no claim context: the last real search keeps its own
      return;
    }
    if (!claims) return;
    if (!Number.isInteger(o.puzzle)) throw new Error('invalid parameters: puzzle');
    if (typeof o.payout !== 'string' || !isValidAddress(o.payout.trim())) throw new Error('a valid payout address is required');
    const address = await puzzleAddress(o.puzzle);
    if (!address) throw new Error(`puzzle #${o.puzzle} is not known`);
    context = { puzzle: o.puzzle, address, payout: o.payout.trim(), source };
  };
  engine.on('event', (m, kind) => {
    if (m.ev === 'vhit' || m.kind === 'vanity' || kind === 'vanity') return;   // vanity traffic goes to the vanity window only
    if (m.ev === 'dp' || m.ev === 'kready') return;   // kangaroo internals: the runner handles them; the page gets 'kstats'
    if (m.ev === 'hit') {
      // each step on its own: one failing must not skip the next
      if (isPracticeKey(String(m.priv))) log('practice puzzle: key found, claiming is disabled');
      else if (claims && context) {
        try { const r = claims.onHit(String(m.priv), { ...context, source: m.kind === 'kangaroo' ? 'kangaroo' : 'scan' }); log(`claim in progress: ${r.id}`); }
        catch (e) { log(`could not write the claim record: ${e.message}`); }
      } else if (claims) log('a key was found with no search context; the page will start its claim');
      try { const f = saveFoundKey(userDataDir, String(m.priv), new Date(), sealer, log); log(`key safety copy written: ${f}`); }
      catch (e) { log(`could not write key safety copy: ${e.message}`); }
      try { onHit(); } catch { /* UI only */ }
    }
    const wc = getWebContents();
    if (wc && !wc.isDestroyed()) wc.send('native:event', m);
  });

  const trusted = (e) => !!(e && e.senderFrame && isTrustedUrl(String(e.senderFrame.url || '')));
  const guard = (fn) => (e, ...a) => { if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a); };

  ipcMain.handle('native:info', guard(() => engine.whenReady()));
  ipcMain.handle('native:start', guard(async (o) => {
    if (!o || typeof o !== 'object') throw new Error('invalid parameters');
    await arm(o, 'scan');
    if (typeof engine.whenStopped === 'function') await engine.whenStopped();   // a stop still being answered goes first
    if (runner && runner.run) runner.release();   // the scan replaces the walk; no stop to the GPUs, it would race the new start
    engine.startSearch({ rangeStart: o.rangeStart, rangeEnd: o.rangeEnd, pkh: o.pkh, throttle: o.throttle });
    return true;
  }));
  ipcMain.handle('native:stop', guard(() => {
    if (runner && runner.run) runner.stop();
    else if (engine.kind !== 'vanity') engine.stopSearch();   // the puzzle page must not end a vanity search
    return true;
  }));
  // Kangaroo for a public-key puzzle. The page names the puzzle only; the key and range come from the main process's own
  // copy of the on-chain data (kangarooTarget), never from the page.
  ipcMain.handle('native:start-kangaroo', guard(async (o) => {
    if (!runner || !kangarooTarget) throw new Error('kangaroo search is not available');
    if (!o || !Number.isInteger(o.puzzle)) throw new Error('invalid parameters');
    const t = await kangarooTarget(o.puzzle);
    if (!t) throw new Error(`puzzle #${o.puzzle} is not a public-key puzzle`);
    await arm(o, 'kangaroo');
    if (typeof engine.whenStopped === 'function') await engine.whenStopped();
    return runner.start(t);
  }));
  ipcMain.handle('native:kangaroo-stats', guard(() => (runner ? runner.stats() : null)));
  ipcMain.handle('native:throttle', guard((n) => { engine.setThrottle(n); return true; }));
  // multi-GPU: the list with live stats, and per-GPU settings (enabled, duty; duty null = follow the global throttle)
  ipcMain.handle('native:gpus', guard(() => (typeof engine.gpuList === 'function' ? engine.gpuList() : [])));
  ipcMain.handle('native:gpu-set', guard((o) => {
    if (typeof engine.configure !== 'function') throw new Error('this engine has one GPU');
    if (!o || !Number.isInteger(o.index)) throw new Error('invalid parameters');
    const change = {};
    if (typeof o.enabled === 'boolean') change.enabled = o.enabled;
    if (o.duty === null || Number.isInteger(o.duty)) change.duty = o.duty;
    return engine.configure(o.index, change);
  }));
}

module.exports = { setupNative, stopOnPageGone, saveFoundKey, listFoundKeys, gatherFoundKeys, formatFoundKeys };

