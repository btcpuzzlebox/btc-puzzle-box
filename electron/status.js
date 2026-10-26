'use strict';
// Turns the "[Krackpot] ..." lines the web app posts to /__krackpot_log into a
// small status object for the tray. Pure functions, no Electron imports.

const PREFIX = '[Krackpot] ';
const GPU_FAILURE_RE = /WebGPU unavailable|SOFTWARE renderer|could not get a WebGPU device/;

const initialStatus = () => ({
  phase: 'starting', // starting | checking | ready | searching | stopped | error
  gpu: '', rate: null, total: null, error: '', hit: false,
});

const stripPrefix = (l) => (l.startsWith(PREFIX) ? l.slice(PREFIX.length) : l);

function reduceStatus(st, rawLine) {
  const line = stripPrefix(String(rawLine).trim());
  const s = { ...st };
  let m;
  if ((m = /^GPU adapter: (.*)$/.exec(line))) { s.gpu = m[1]; s.error = ''; }
  else if (/^Console mode: starting capability check/.test(line)) s.phase = 'checking';
  else if (/^RESULT capability check PASSED/.test(line)) { if (s.phase !== 'searching') s.phase = 'ready'; }
  else if (/^RESULT capability check FAILED/.test(line)) { s.phase = 'error'; s.error = 'GPU capability check failed'; }
  else if (/^SEARCH START/.test(line)) { s.phase = 'searching'; s.error = ''; }
  else if ((m = /^CHECKED total=(\d+) keys, rate=(.+?), chunk=/.exec(line))) {
    const digits = m[2].replace(/[^\d]/g, '');
    s.rate = digits ? Number(digits) : null;
    s.total = m[1];
  }
  else if (/^search loop ended/.test(line)) { s.phase = 'stopped'; s.rate = null; }
  else if (/^HIT verified/.test(line)) s.hit = true;
  else if ((m = /^ERROR\s+(.*)$/.exec(line))) { s.phase = 'error'; s.error = m[1].slice(0, 160); }
  else if (/^Autostart skipped/.test(line)) { s.phase = 'error'; s.error = 'Auto-start skipped: capability check failed'; }
  return s;
}

// Never let a private key reach stdout, journald or a log file.
const redact = (line) => String(line).replace(/priv=0x[0-9a-fA-F]+/g, 'priv=0x<hidden>');

function formatRate(n) {
  if (n == null) return '';
  const u = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k']];
  for (const [v, p] of u) if (n >= v) return `${(n / v).toFixed(n / v >= 100 ? 0 : 1)} ${p}keys/s`;
  return `${n} keys/s`;
}

module.exports = { initialStatus, reduceStatus, redact, formatRate, GPU_FAILURE_RE };
