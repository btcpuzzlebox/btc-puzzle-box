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
  // cb receives every worker event ({ev:'progress'|'hit'|'stopped'|'status'|...}); returns an unsubscribe function.
  on: (cb) => {
    const h = (_e, m) => { try { cb(m); } catch { /* page handler errors must not break the channel */ } };
    ipcRenderer.on('native:event', h);
    return () => ipcRenderer.removeListener('native:event', h);
  },
});
