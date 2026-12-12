'use strict';
// electron/power-source.js: battery or charger from the kernel's power-supply files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readOnBatteryLinux } = require('../electron/power-source');

function supplies(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-'));
  for (const [name, files] of Object.entries(spec)) {
    fs.mkdirSync(path.join(dir, name));
    for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, name, f), v + '\n');
  }
  return dir;
}

test('charger online: not on battery; charger offline with a battery: on battery', () => {
  assert.equal(readOnBatteryLinux(supplies({ BAT0: { type: 'Battery' }, AC0: { type: 'Mains', online: 1 } })), false);
  assert.equal(readOnBatteryLinux(supplies({ BAT0: { type: 'Battery' }, AC0: { type: 'Mains', online: 0 } })), true);
});

test('no battery (desktop), no files, or no charger reading: unknown; a mouse battery does not count', () => {
  assert.equal(readOnBatteryLinux(supplies({ AC0: { type: 'Mains', online: 0 } })), null);
  assert.equal(readOnBatteryLinux('/nonexistent/dir'), null);
  assert.equal(readOnBatteryLinux(supplies({ BAT0: { type: 'Battery' } })), null);
  assert.equal(readOnBatteryLinux(supplies({ hidpp: { type: 'Battery', scope: 'Device' }, AC0: { type: 'Mains', online: 0 } })), null);
});

test('USB-C charging counts as a charger', () => {
  assert.equal(readOnBatteryLinux(supplies({ BAT0: { type: 'Battery' }, 'ucsi-1': { type: 'USB', online: 1 } })), false);
});
