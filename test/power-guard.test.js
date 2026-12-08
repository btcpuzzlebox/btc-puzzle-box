'use strict';
// electron/power-guard.js: which GPUs hold off searching (battery, heat), with a 10 °C gap before a hot GPU resumes.
const test = require('node:test');
const assert = require('node:assert');
const { createPowerGuard, COOL_GAP } = require('../electron/power-guard');

test('on battery every GPU holds; on the charger they carry on; the battery pause can be switched off', () => {
  const g = createPowerGuard();
  assert.deepEqual(g.decide({ onBattery: true, temps: { 0: 60, 1: null } }), { 0: 'battery', 1: 'battery' });
  assert.deepEqual(g.decide({ onBattery: false, temps: { 0: 60, 1: null } }), { 0: null, 1: null });
  g.configure({ pauseOnBattery: false });
  assert.deepEqual(g.decide({ onBattery: true, temps: { 0: 60 } }), { 0: null }, 'off: battery is ignored');
});

test('a GPU at the limit holds until it is 10 °C cooler, then resumes (no flicking at the limit)', () => {
  const g = createPowerGuard({ tempLimit: 85 });
  assert.equal(COOL_GAP, 10);
  const at = (t) => g.decide({ temps: { 0: t, 1: 60 } })[0];
  assert.equal(at(84), null);
  assert.equal(at(85), 'heat', 'at the limit');
  assert.equal(at(80), 'heat', 'still within the gap');
  assert.equal(at(76), 'heat');
  assert.equal(at(75), null, '10 °C cooler: carries on');
  assert.equal(at(84), null, 'below the limit again: no hold');
  assert.equal(g.decide({ temps: { 0: 90, 1: 60 } })[1], null, 'each GPU on its own');
});

test('the limit can be switched off (0); an unknown value falls back to 85; a new limit judges afresh', () => {
  const g = createPowerGuard({ tempLimit: 0 });
  assert.equal(g.decide({ temps: { 0: 99 } })[0], null, 'off: never held for heat');
  assert.equal(createPowerGuard({ tempLimit: 87 }).settings().tempLimit, 85);
  g.configure({ tempLimit: 80 });
  assert.equal(g.decide({ temps: { 0: 82 } })[0], 'heat');
  g.configure({ tempLimit: 90 });
  assert.equal(g.decide({ temps: { 0: 82 } })[0], null, 'raised limit: the old hold is not kept');
  g.configure({ tempLimit: 0 });
  assert.equal(g.decide({ temps: { 0: 95 } })[0], null);
});

test('no temperature reading: never held for heat; battery still applies', () => {
  const g = createPowerGuard();
  g.decide({ temps: { 0: 90 } });
  assert.equal(g.decide({ temps: { 0: null } })[0], null, 'a reading that stops does not keep a GPU held');
  assert.equal(g.decide({ onBattery: true, temps: { 0: null } })[0], 'battery');
});

// ---- When to search: always, away (no input for N minutes), set hours
const { readIdleSeconds, parseMutter } = require('../electron/idle');
const { DEFAULT_HOURS } = require('../electron/power-guard');

test('when to search: "always" never holds, whatever the idle time or hour', () => {
  const g = createPowerGuard();
  assert.equal(g.settings().searchWhen, 'always');
  assert.deepEqual(g.decide({ temps: { 0: 60 }, idleSeconds: 0, minuteOfDay: 12 * 60 }), { 0: null });
});

test('when to search: "away" holds every GPU while the computer is in use, and searches after N idle minutes', () => {
  const g = createPowerGuard({ searchWhen: 'away', awayMinutes: 5 });
  assert.deepEqual(g.decide({ temps: { 0: 60, 1: null }, idleSeconds: 10 }), { 0: 'active', 1: 'active' });
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: 5 * 60 - 1 })[0], 'active');
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: 5 * 60 })[0], null, 'idle long enough');
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: 3 })[0], 'active', 'input again: held at once');
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: null })[0], null, 'no idle reading: never held forever');
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: null, idlePending: true })[0], 'active', 'the first reading not back yet: held');
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: 3600, idlePending: true })[0], 'active');
  g.configure({ awayMinutes: 2 });
  assert.equal(g.decide({ temps: { 0: 60 }, idleSeconds: 120 })[0], null);
  g.configure({ awayMinutes: 7 });
  assert.equal(g.settings().awayMinutes, 5, 'a value not offered falls back to 5');
});

test('when to search: "hours" holds outside one daily window, which may run past midnight', () => {
  const g = createPowerGuard({ searchWhen: 'hours' });
  assert.deepEqual([g.settings().hoursFrom, g.settings().hoursTo], [DEFAULT_HOURS.from, DEFAULT_HOURS.to], '23:00 to 07:00');
  const at = (h, m = 0) => g.decide({ temps: { 0: 60 }, minuteOfDay: h * 60 + m })[0];
  assert.equal(at(23), null, 'the start is inside');
  assert.equal(at(2), null);
  assert.equal(at(6, 59), null);
  assert.equal(at(7), 'hours', 'the end is outside');
  assert.equal(at(12), 'hours');
  assert.equal(at(22, 59), 'hours');
  g.configure({ hoursFrom: 9 * 60, hoursTo: 17 * 60 });
  assert.equal(at(9), null); assert.equal(at(16, 59), null); assert.equal(at(17), 'hours'); assert.equal(at(3), 'hours');
  g.configure({ hoursTo: 9 * 60 });
  assert.deepEqual([g.settings().hoursFrom, g.settings().hoursTo], [DEFAULT_HOURS.from, DEFAULT_HOURS.to], 'equal ends: the default window');
  assert.equal(g.decide({ temps: { 0: 60 } })[0], null, 'no clock reading: not held');
});

test('when to search: battery comes first, then the schedule, then heat; heat is still tracked under a schedule hold', () => {
  const g = createPowerGuard({ searchWhen: 'away', tempLimit: 85 });
  assert.equal(g.decide({ onBattery: true, temps: { 0: 90 }, idleSeconds: 0 })[0], 'battery');
  assert.equal(g.decide({ temps: { 0: 90 }, idleSeconds: 0 })[0], 'active');
  assert.equal(g.decide({ temps: { 0: 80 }, idleSeconds: 3600 })[0], 'heat', 'still within the gap after the schedule hold');
});

test('idle time: GNOME\'s reading when it answers, else Electron\'s; either may be missing', async () => {
  assert.equal(parseMutter('(uint64 125430,)\n'), 125);
  assert.equal(parseMutter('garbage'), null);
  const mutter = (out, err) => (bin, args, opts, cb) => { assert.equal(bin, 'gdbus'); cb(err || null, out); };
  assert.equal(await readIdleSeconds({ electronIdle: () => 0, execFileFn: mutter('(uint64 400000,)'), platform: 'linux' }), 400, 'Wayland: Electron sees no idle time');
  assert.equal(await readIdleSeconds({ electronIdle: () => 600, execFileFn: mutter('(uint64 2000,)'), platform: 'linux' }), 2, 'Wayland: Electron\'s idle time grows while someone types');
  assert.equal(await readIdleSeconds({ electronIdle: () => 30, execFileFn: mutter('', new Error('no gdbus')), platform: 'linux' }), 30);
  assert.equal(await readIdleSeconds({ electronIdle: () => { throw new Error('x'); }, execFileFn: mutter('', new Error('x')), platform: 'linux' }), null);
  assert.equal(await readIdleSeconds({ electronIdle: () => 12, execFileFn: () => { throw new Error('not asked'); }, platform: 'win32' }), 12, 'GNOME is asked on Linux only');
});
