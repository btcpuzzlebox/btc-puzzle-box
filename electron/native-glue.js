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

function setupNative({ ipcMain, engine, getWebContents, isTrustedUrl, userDataDir, onHit = () => {}, log = () => {} }) {
  engine.on('event', (m, kind) => {
    if (m.ev === 'vhit' || m.kind === 'vanity' || kind === 'vanity') return;   // vanity traffic goes to the vanity window only
    if (m.ev === 'dp' || m.ev === 'kready') return;   // kangaroo internals: the runner handles them; the page gets 'kstats'
    if (m.ev === 'hit') {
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
  ipcMain.handle('native:start', guard((o) => {
    if (!o || typeof o !== 'object') throw new Error('invalid parameters');
    engine.startSearch({ rangeStart: o.rangeStart, rangeEnd: o.rangeEnd, pkh: o.pkh, throttle: o.throttle });
    return true;
  }));
  ipcMain.handle('native:stop', guard(() => { if (engine.kind !== 'vanity') engine.stopSearch(); return true; }));   // the puzzle page must not end a vanity search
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
