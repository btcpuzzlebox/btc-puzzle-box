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
