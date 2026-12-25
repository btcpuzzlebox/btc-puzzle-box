'use strict';
// The page's only way to the main process: named calls, never raw IPC. All validation happens in the main process.
const { contextBridge, ipcRenderer } = require('electron');

// Claims in progress (electron/claim-supervisor.js), in every engine mode: the main process keeps the record; the page
// runs it and reports. A key found by the WebGPU engine goes through the same record as one found by the worker.
contextBridge.exposeInMainWorld('puzzleboxClaims', {
  claimReady: () => ipcRenderer.invoke('claim:ready'),
  claimBegin: (o) => ipcRenderer.invoke('claim:begin', { priv: String(o.priv), puzzle: Number(o.puzzle) | 0, payout: String(o.payout || ''), verified: o.verified === true }),
  claimUpdate: (id, o) => ipcRenderer.invoke('claim:update', String(id), o),
  claimAccepted: (id, pools) => ipcRenderer.invoke('claim:accepted', String(id), pools),
  claimFailed: (id, o) => ipcRenderer.invoke('claim:failed', String(id), { error: String(o && o.error || '').slice(0, 300), offline: !!(o && o.offline) }),
  claimDismiss: (id, reason) => ipcRenderer.invoke('claim:dismiss', String(id), String(reason || '').slice(0, 200)),
  claimList: () => ipcRenderer.invoke('claim:list'),
  claimOurs: () => ipcRenderer.invoke('claim:ours'),
  claimSaveFile: (id) => ipcRenderer.invoke('claim:save-file', String(id)),
  onClaimRun: (cb) => { const h = (_e, r) => { try { cb(r); } catch { /* page handler */ } }; ipcRenderer.on('claim:run', h); return () => ipcRenderer.removeListener('claim:run', h); },
  onClaimStopped: (cb) => { const h = (_e, s) => { try { cb(s); } catch { /* page handler */ } }; ipcRenderer.on('claim:stopped', h); return () => ipcRenderer.removeListener('claim:stopped', h); },
});

// The desktop app itself (every engine mode): a restart, e.g. after installing a GPU driver. It waits for a claim in progress.
contextBridge.exposeInMainWorld('puzzleboxApp', {
  restart: () => ipcRenderer.invoke('app:restart'),
  // does a sealed claim record hold this key? (Linux keyring or Windows account; the page then keeps only its fingerprint)
  claimSealed: (priv) => ipcRenderer.invoke('app:claim-sealed', String(priv)),
});

// Block explorer GETs (app/src/explorer-fetch.js), in every engine mode: made by the main process, which drops a stalled
// connection to an explorer instead of letting every later lookup hang. The main process checks every URL.
contextBridge.exposeInMainWorld('puzzleboxNet', {
  explorerGet: (id, url) => ipcRenderer.invoke('net:explorer-get', String(id), String(url)),
  explorerAbort: (id) => ipcRenderer.send('net:explorer-abort', String(id)),
});

// The Options tab (app/src/options.js), in every engine mode: read the settings, change one, open chrome://gpu.
// The main process checks every key and value.
contextBridge.exposeInMainWorld('puzzleboxSettings', {
  get: () => ipcRenderer.invoke('settings:get'),
  set: (key, value) => ipcRenderer.invoke('settings:set', String(key), typeof value === 'boolean' || typeof value === 'number' ? value : String(value)),
  gpuDiagnostics: () => ipcRenderer.invoke('app:gpu-diagnostics'),
  reset: () => ipcRenderer.invoke('settings:reset'),
  openDataFolder: () => ipcRenderer.invoke('app:open-data-folder'),
  benchStart: () => ipcRenderer.invoke('settings:bench-start'),
  benchApply: () => ipcRenderer.invoke('settings:bench-apply'),
  benchCancel: () => ipcRenderer.invoke('settings:bench-cancel'),
});

// The claim key's tools, in every engine mode (the Windows build runs WebGPU only, and there a copy of the key can only
// be made this way: its file is sealed to the Windows user). The same calls are also on puzzleboxNative.
contextBridge.exposeInMainWorld('puzzleboxClaimKey', {
  saveClaimKey: () => ipcRenderer.invoke('app:save-claim-key'),
  restoreClaimKey: () => ipcRenderer.invoke('app:restore-claim-key'),
  readClaimCopies: () => ipcRenderer.invoke('app:read-claim-copies'),
  openCopiesReport: (file) => ipcRenderer.invoke('app:open-copies-report', String(file)),
});

// The native engine and the vanity tab only when the app runs the native engine: the page tells "native or WebGPU"
// by the presence of puzzleboxNative.
const native = ipcRenderer.sendSync('app:native-engine') === true;
if (native) contextBridge.exposeInMainWorld('puzzleboxNative', {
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
if (native) contextBridge.exposeInMainWorld('puzzleboxVanity', {
  info: () => ipcRenderer.invoke('vanity:info'),
  start: (o) => ipcRenderer.invoke('vanity:start', {
    kind: String(o.kind || 'ends'), type: o.type === 'p2wpkh' ? 'p2wpkh' : 'p2pkh', want: Number(o.want),
    prefix: String(o.prefix || ''), suffix: String(o.suffix || ''), ignoreCase: o.ignoreCase === true,                  // starts / ends with
    cls: String(o.cls || ''), except: Number(o.except), run: Number(o.run), char: String(o.char || ''),  // made only of, repeated
    source: String(o.source || ''),                                                                      // regexp
  }),
  stop: () => ipcRenderer.invoke('vanity:stop'),
  list: () => ipcRenderer.invoke('vanity:list'),
  openFolder: () => ipcRenderer.invoke('vanity:open-folder'),
  remove: (file) => ipcRenderer.invoke('vanity:delete', String(file || '')),   // asks the user first; to the trash
  on: (cb) => {
    const h = (_e, m) => { try { cb(m); } catch { /* page handler errors must not break the channel */ } };
    ipcRenderer.on('vanity:event', h);
    return () => ipcRenderer.removeListener('vanity:event', h);
  },
});
