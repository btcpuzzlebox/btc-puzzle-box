'use strict';
// Connects a NativeEngine to the page: IPC handlers with sender validation, event forwarding, and a
// last-resort copy of any key the worker reports. Pure Node (ipcMain etc. are injected) so it is testable.
const fs = require('node:fs');
const path = require('node:path');

// If the renderer crashes or is reloaded at the wrong moment, the page never gets to store the key. The
// worker has already verified it on the CPU, so persist it (0600, never overwritten) before anything else.
function saveFoundKey(dir, privHex, now = new Date()) {
  if (!/^[0-9a-f]{1,64}$/i.test(privHex)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `FOUND-KEY-${now.toISOString().replace(/[:.]/g, '-')}.txt`);
  fs.writeFileSync(file,
    `BTC Puzzle Box found a key that matches the target address.\nprivate key (hex): ${privHex}\nfound: ${now.toISOString()}\n` +
    'Keep this file private. The app also keeps the key in its own storage and uses it to build the claim.\n',
    { mode: 0o600, flag: 'wx' });
  return file;
}

// claims (electron/claim-supervisor.js): with it, a search needs the puzzle and a valid payout address at Start. They are
// kept as the search's context (the target address from the main process's own puzzle table, never the page's), and a
// key found becomes a claim record with that context at once, before the page hears of it. A later edit of the payout
// field changes nothing; a hit just after a Stop still has its context.
function setupNative({ ipcMain, engine, getWebContents, isTrustedUrl, userDataDir, runner = null, kangarooTarget = null, onHit = () => {}, log = () => {},
                       claims = null, puzzleAddress = async () => null, isValidAddress = () => false, practiceTarget = async () => null }) {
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
      try { const f = saveFoundKey(userDataDir, String(m.priv)); log(`key safety copy written: ${f}`); }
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

module.exports = { setupNative, saveFoundKey };

