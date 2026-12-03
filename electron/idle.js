'use strict';
// How long the computer has had no keyboard or mouse input, for When to search: "Only when I'm away"
// (electron/power-guard.js). Electron's own reading (powerMonitor.getSystemIdleTime) comes from X11, and under a
// Wayland session it may not see the input at all; on GNOME (Ubuntu's desktop) Mutter's idle monitor knows, so it is
// asked too, and the larger of the two answers wins. Never throws: no reading at all is null.

const { execFile } = require('node:child_process');

const MUTTER = ['call', '--session', '--dest', 'org.gnome.Mutter.IdleMonitor', '--object-path', '/org/gnome/Mutter/IdleMonitor/Core',
  '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime'];

// Mutter answers "(uint64 12345,)" in milliseconds
const parseMutter = (out) => {
  const m = /\(uint64 (\d+),\)/.exec(String(out || ''));
  return m ? Math.floor(Number(m[1]) / 1000) : null;
};

const mutterIdle = (execFileFn) => new Promise((resolve) => {
  try { execFileFn('gdbus', MUTTER, { timeout: 2000 }, (err, stdout) => resolve(err ? null : parseMutter(stdout))); } catch { resolve(null); }
});

// electronIdle: () => seconds (powerMonitor.getSystemIdleTime)
async function readIdleSeconds({ electronIdle, execFileFn = execFile, platform = process.platform } = {}) {
  let own = null;
  try { const s = electronIdle && electronIdle(); own = Number.isFinite(s) && s >= 0 ? s : null; } catch { own = null; }
  const gnome = platform === 'linux' ? await mutterIdle(execFileFn) : null;
  if (own === null) return gnome;
  return gnome === null ? own : Math.max(own, gnome);
}

module.exports = { readIdleSeconds, parseMutter };
