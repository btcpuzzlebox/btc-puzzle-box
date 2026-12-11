'use strict';
// Options > "Reset options to defaults" and "Open data folder": the reset plan must only use settings the main process
// accepts, with values it offers, and must leave the payout address, claim key and benchmark alone. The wiring between the
// page, the preload bridge and the main process is checked as text (Electron is not started here).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { resetPlan, DEFAULTS } = require('../electron/config');
const guard = require('../electron/power-guard');
const smooth = require('../electron/smooth');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const main = read('electron', 'main.js');
const plan = Object.fromEntries(resetPlan());

test('every setting in the plan is one changeSetting handles', () => {
  const body = main.slice(main.indexOf('async function changeSetting'), main.indexOf('function openGpuDiagnostics'));
  const handled = new Set([...body.matchAll(/case '(\w+)'/g)].map((m) => m[1]));
  for (const k of Object.keys(plan)) assert.ok(handled.has(k), `${k} is not handled by changeSetting`);
});

test('the plan uses the defaults, and values the options offer', () => {
  assert.strictEqual(plan.tempLimit, DEFAULTS.tempLimit); assert.ok(guard.TEMP_LIMITS.includes(plan.tempLimit));
  assert.ok(guard.SEARCH_WHEN.includes(plan.searchWhen)); assert.ok(guard.AWAY_MINUTES.includes(plan.awayMinutes));
  assert.ok(smooth.TARGETS.includes(plan.smoothTarget));
  const loads = main.match(/const GPU_LOADS = \[([\d, ]+)\]/)[1].split(',').map(Number);
  assert.ok(loads.includes(plan.gpuLoad));
  assert.deepStrictEqual([plan.engine, plan.gpuMode], ['auto', 'auto']);
  assert.match(plan.hoursFrom, /^([01]\d|2[0-3]):[0-5]\d$/); assert.match(plan.hoursTo, /^([01]\d|2[0-3]):[0-5]\d$/);
  assert.notStrictEqual(plan.hoursFrom, plan.hoursTo);
});

test('the search hours are set end first, so the start never meets the old end', () => {
  const keys = resetPlan().map(([k]) => k);
  assert.ok(keys.indexOf('hoursTo') < keys.indexOf('hoursFrom'));
});

test('the plan never touches the payout address, claim key or benchmark', () => {
  for (const k of ['pay', 'bench', 'benchSeed', 'gpus', 'port', 'lastDrill']) assert.ok(!(k in plan), `${k} must be kept`);
});

test('page, preload and main process are wired together', () => {
  const preload = read('electron', 'preload.js');
  assert.match(preload, /reset: \(\) => ipcRenderer\.invoke\('settings:reset'\)/);
  assert.match(preload, /openDataFolder: \(\) => ipcRenderer\.invoke\('app:open-data-folder'\)/);
  assert.match(main, /handle\('settings:reset', /); assert.match(main, /handle\('app:open-data-folder', /);
  assert.match(main, /label: 'Open data folder'/);
  const html = read('app', 'index.html'), js = read('app', 'src', 'options.js');
  for (const id of ['opt-reset', 'opt-openData', 'opt-reset-note']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(js, /api\.reset\(\)/); assert.match(js, /api\.openDataFolder\(\)/);
});

test('the reset asks first in a native dialog and cancel changes nothing', () => {
  const fn = main.slice(main.indexOf('async function resetSettings'), main.indexOf('function openGpuDiagnostics'));
  assert.ok(fn.indexOf('dialog.showMessageBox') < fn.indexOf('changeSetting('));
  assert.match(fn, /if \(response !== 1\) return \{ cancelled: true/);
});
