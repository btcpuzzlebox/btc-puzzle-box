'use strict';
// Exposed to the page only when the native engine is active. Deliberately tiny: four calls and one
// event stream. All validation happens in the main process; the page is not trusted with raw IPC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('krackpotNative', {
  info: () => ipcRenderer.invoke('native:info'),
  start: (o) => ipcRenderer.invoke('native:start', {
    rangeStart: String(o.rangeStart), rangeEnd: String(o.rangeEnd), pkh: String(o.pkh), throttle: Number(o.throttle) | 0,
  }),
  stop: () => ipcRenderer.invoke('native:stop'),
  throttle: (n) => ipcRenderer.invoke('native:throttle', Number(n) | 0),
  gpus: () => ipcRenderer.invoke('native:gpus'),
  startKangaroo: (puzzle) => ipcRenderer.invoke('native:start-kangaroo', { puzzle: Number(puzzle) | 0 }),
  kangarooStats: () => ipcRenderer.invoke('native:kangaroo-stats'),
  claimDrill: () => ipcRenderer.invoke('app:claim-drill'),
  openDrillReport: (file) => ipcRenderer.invoke('app:open-drill-report', String(file)),
  saveClaimKey: () => ipcRenderer.invoke('app:save-claim-key'),
  restoreClaimKey: () => ipcRenderer.invoke('app:restore-claim-key'),
  readClaimCopies: () => ipcRenderer.invoke('app:read-claim-copies'),
  openCopiesReport: (file) => ipcRenderer.invoke('app:open-copies-report', String(file)),
  setGpu: (o) => ipcRenderer.invoke('native:gpu-set', { index: Number(o.index) | 0,
    ...(typeof o.enabled === 'boolean' ? { enabled: o.enabled } : {}), ...(o.duty === null || Number.isInteger(o.duty) ? { duty: o.duty } : {}) }),
  // cb receives every worker event ({ev:'progress'|'hit'|'stopped'|'status'|...}); returns an unsubscribe function.
  on: (cb) => {
    const h = (_e, m) => { try { cb(m); } catch { /* page handler errors must not break the channel */ } };
    ipcRenderer.on('native:event', h);
    return () => ipcRenderer.removeListener('native:event', h);
  },
});

// Vanity address page only (it is a separate window; the puzzle page never uses this).
contextBridge.exposeInMainWorld('krackpotVanity', {
  info: () => ipcRenderer.invoke('vanity:info'),
  start: (o) => ipcRenderer.invoke('vanity:start', { prefix: String(o.prefix || ''), suffix: String(o.suffix || ''), want: Number(o.want), ignoreCase: o.ignoreCase === true, type: o.type === 'p2wpkh' ? 'p2wpkh' : 'p2pkh' }),
  stop: () => ipcRenderer.invoke('vanity:stop'),
  list: () => ipcRenderer.invoke('vanity:list'),
  openFolder: () => ipcRenderer.invoke('vanity:open-folder'),
  on: (cb) => {
    const h = (_e, m) => { try { cb(m); } catch { /* page handler errors must not break the channel */ } };
    ipcRenderer.on('vanity:event', h);
    return () => ipcRenderer.removeListener('vanity:event', h);
  },
});
