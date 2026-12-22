'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  autoStartSearch: false, // start the search automatically on launch (needs a saved payout address)
  pay: '',                // payout address mirrored from the app, used for auto-start
  startHidden: false,     // launch straight to the tray
  throttle: 100,          // GPU duty cycle, percent
  keepAwake: true,        // block system suspend while searching
  pauseOnBattery: true,   // power guard: GPUs hold off while on battery (native engine)
  tempLimit: 85,          // power guard: a GPU at this many °C holds until 10 °C cooler; 0 = off
  searchWhen: 'always',   // power guard: 'always' | 'away' (no input for awayMinutes) | 'hours' (hoursFrom to hoursTo)
  awayMinutes: 5,         // 2 | 5 | 15 | 30
  hoursFrom: 1380,        // search window, minutes after midnight, local time (23:00 to 07:00)
  hoursTo: 420,
  smoothTarget: 78,       // Smooth mode: hold each GPU near this many °C by easing its load; 0 = off
  benchSeed: null,        // the loads Smooth mode starts at, from the benchmark the user applied: { [GPU key]: { name, load, target } }
  bench: null,            // the last benchmark: { at, target, results: { [GPU key]: { name, coldRate, sustainedRate, load, ... } }, applied }
  port: 0,                // preferred local port (keeps the app's localStorage origin stable)
  trayHintShown: false,
  engine: 'auto',         // 'auto' | 'native' | 'webgpu'
  nativeFallback: false,  // native engine failed: use WebGPU until the user retries it or the app is updated
  nativeFallbackVersion: null, // the app version that failed
  backupNagAt: null,      // when the 'save a copy of the claim key' reminder last showed
  gpu: { profile: 'default', tried: [], locked: false },
  lastDrill: null,         // last claim drill: { at, ok, summary, dest, version }
  gpus: {},               // per-GPU settings for the native engine: { [cuda index or "vulkan-<n>"]: { enabled, duty } }
};

function loadConfig(dir) {
  const file = path.join(dir, 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run or corrupt: use defaults */ }
  const merged = { ...DEFAULTS, ...cfg, gpu: { ...DEFAULTS.gpu, ...(cfg.gpu || {}) } };
  const t = Number(merged.throttle);
  merged.throttle = Number.isInteger(t) && t >= 1 && t <= 100 ? t : 100;
  return { cfg: merged, save: () => saveConfig(file, merged) };
}

function saveConfig(file, cfg) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) { console.error('[PuzzleBox] could not save config:', e.message); }
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// What "Reset options" sets, in the order it sets it: [setting, value] for electron/main.js changeSetting. The search hours
// go end first, so the start never equals the end it is checked against. Not touched: the payout address, the claim key and its
// copies, the benchmark and its Smooth starting loads, the per-GPU switches, and everything the page keeps (stats, achievements).
const resetPlan = (d = DEFAULTS) => [
  ['hoursTo', hhmm(d.hoursTo)], ['hoursFrom', hhmm(d.hoursFrom)], ['searchWhen', d.searchWhen], ['awayMinutes', d.awayMinutes],
  ['pauseOnBattery', d.pauseOnBattery], ['tempLimit', d.tempLimit], ['smoothTarget', d.smoothTarget], ['gpuLoad', d.throttle],
  ['keepAwake', d.keepAwake], ['startHidden', d.startHidden], ['autoStartSearch', d.autoStartSearch], ['launchAtLogin', false],
  ['engine', d.engine], ['gpuMode', 'auto'],
];

// Is the WebGPU fallback in force for this launch? Only in 'auto', and only for the version that failed (an update retries).
const nativeFallbackActive = (cfg, version, engine) => engine === 'auto' && !!cfg.nativeFallback && cfg.nativeFallbackVersion === version;

module.exports = { loadConfig, DEFAULTS, nativeFallbackActive, resetPlan };
