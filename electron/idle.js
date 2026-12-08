'use strict';
// How long the computer has had no keyboard or mouse input, for When to search: "Only when I'm away"
// (electron/power-guard.js). Electron's own reading (powerMonitor.getSystemIdleTime) comes from X11, and under a
// Wayland session it may not see the input at all (input to Wayland windows never reaches XWayland, so its idle time
// can stand still or keep growing while someone types). On GNOME (Ubuntu's desktop) Mutter's idle monitor sees all
// input, so when it answers, its answer is the one used; Electron's is the fallback. Never throws: no reading at all is null.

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
  return gnome !== null ? gnome : own;
}

module.exports = { readIdleSeconds, parseMutter };
