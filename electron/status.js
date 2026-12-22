'use strict';
// Turns the "[PuzzleBox] ..." lines the web app posts to /__puzzlebox_log into a
// small status object for the tray. Pure functions, no Electron imports.

const PREFIX = '[PuzzleBox] ';
const GPU_FAILURE_RE = /WebGPU unavailable|SOFTWARE renderer|could not get a WebGPU device/;

const initialStatus = () => ({
  phase: 'starting', // starting | checking | ready | searching | stopped | error
  gpu: '', rate: null, total: null, error: '', hit: false,
  claim: null,         // latest claim-watch event: { level, kind, msg }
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
  else if ((m = /^CLAIM (info|success|warn|critical) (\S+) (.*)$/.exec(line))) s.claim = { level: m[1], kind: m[2], msg: m[3] };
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

// The claim watch logs `CLAIM <level> <kind> <message>` (public information only). The window is usually hidden, so
// warn/critical/success events become desktop notifications; a lost-race alert also raises the window.
function parseClaimLine(rawLine) {
  const m = /^CLAIM (info|success|warn|critical) (\S+) (.*)$/.exec(stripPrefix(String(rawLine).trim()));
  return m ? { level: m[1], kind: m[2], msg: m[3] } : null;
}
const CLAIM_TITLES = {
  'lost-race': 'BTC Puzzle Box ALERT: the prize may have been taken',
  'puzzle-solved': 'BTC Puzzle Box: this puzzle was solved by someone else',
  'puzzle-spending': 'BTC Puzzle Box: someone is claiming this puzzle right now',
  confirmed: 'BTC Puzzle Box: claim confirmed',
  final: 'BTC Puzzle Box: claim final',
  stalled: 'BTC Puzzle Box: claim not confirming yet',
  unverifiable: 'BTC Puzzle Box: cannot verify the claim',
  reorg: 'BTC Puzzle Box: claim block was reorganized',
  'ladder-refused': 'BTC Puzzle Box: higher-fee claim not sent',
};
function claimNotification(c) {
  if (!c || c.level === 'info') return null;                       // informational events stay in the log
  return {
    title: CLAIM_TITLES[c.kind] || `BTC Puzzle Box: claim ${c.kind}`,
    body: c.msg.length > 230 ? `${c.msg.slice(0, 227)}...` : c.msg,
    urgency: c.level === 'critical' ? 'critical' : 'normal',
    raise: c.kind === 'lost-race' || c.kind === 'puzzle-solved' || c.kind === 'puzzle-spending',
  };
}

module.exports = { initialStatus, reduceStatus, redact, formatRate, GPU_FAILURE_RE, parseClaimLine, claimNotification };
