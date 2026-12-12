'use strict';
// Is the computer running on battery? Electron's powerMonitor says so through an 'on-battery' event, and on some Linux
// desktops that event never arrives (the app then keeps searching on battery). So the app also reads the kernel's
// power-supply files every few seconds: some mains supply online -> on the charger; a battery and no mains online -> on
// battery; no battery at all (a desktop), or no files (not Linux) -> null, unknown.
const fs = require('fs');
const path = require('path');

function readOnBatteryLinux(dir = '/sys/class/power_supply') {
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  let battery = false, mains = false, known = false;
  for (const n of names) {
    const read = (f) => { try { return fs.readFileSync(path.join(dir, n, f), 'utf8').trim(); } catch { return null; } };
    const type = read('type');
    if (type === 'Battery' && read('scope') !== 'Device') battery = true;   // scope Device: a mouse or headset, not this computer
    else if (type === 'Mains' || type === 'USB' || type === 'USB_PD' || type === 'USB_C') {
      const online = read('online');
      if (online === '1') mains = true;
      if (online !== null) known = true;
    }
  }
  if (!battery) return null;
  if (mains) return false;
  return known ? true : null;
}

module.exports = { readOnBatteryLinux };
