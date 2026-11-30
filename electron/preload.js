'use strict';
// Exposed to the page only when the native engine is active. Deliberately tiny: four calls and one
// event stream. All validation happens in the main process; the page is not trusted with raw IPC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('krackpotNative', {
  info: () => ipcRenderer.invoke('native:info'),
  start: (o) => ipcRenderer.invoke('native:start', {
    rangeStart: String(o.rangeStart), rangeEnd: String(o.rangeEnd), pkh: String(o.pkh), throttle: Number(o.throttle) | 0,
    puzzle: Number(o.puzzle) | 0, payout: String(o.payout || ''),
  }),
  stop: () => ipcRenderer.invoke('native:stop'),
  throttle: (n) => ipcRenderer.invoke('native:throttle', Number(n) | 0),
  gpus: () => ipcRenderer.invoke('native:gpus'),
  startKangaroo: (puzzle, payout) => ipcRenderer.invoke('native:start-kangaroo', { puzzle: Number(puzzle) | 0, payout: String(payout || '') }),
  kangarooStats: () => ipcRenderer.invoke('native:kangaroo-stats'),
  claimDrill: () => ipcRenderer.invoke('app:claim-drill'),
  // claims in progress (electron/claim-supervisor.js): the main process keeps the record; the page runs and reports
  claimReady: () => ipcRenderer.invoke('claim:ready'),
  claimBegin: (o) => ipcRenderer.invoke('claim:begin', { priv: String(o.priv), puzzle: Number(o.puzzle) | 0, payout: String(o.payout || ''), verified: o.verified === true }),
  claimUpdate: (id, o) => ipcRenderer.invoke('claim:update', String(id), o),
  claimAccepted: (id, pools) => ipcRenderer.invoke('claim:accepted', String(id), pools),
  claimFailed: (id, o) => ipcRenderer.invoke('claim:failed', String(id), { error: String(o && o.error || '').slice(0, 300), offline: !!(o && o.offline) }),
  claimDismiss: (id, reason) => ipcRenderer.invoke('claim:dismiss', String(id), String(reason || '').slice(0, 200)),
  claimList: () => ipcRenderer.invoke('claim:list'),
  onClaimRun: (cb) => { const h = (_e, r) => { try { cb(r); } catch { /* page handler */ } }; ipcRenderer.on('claim:run', h); return () => ipcRenderer.removeListener('claim:run', h); },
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

// Vanity tab of the main window (app/src/vanity.js); the puzzle code never uses this.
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
