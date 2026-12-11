'use strict';
// A small rotating log file, so errors survive on Windows (a GUI app has no console) and a user can send them along.
// Lines are redacted before they are written, whatever the caller did. Pure Node, testable; never throws.
const fs = require('node:fs');
const path = require('node:path');

const NAME = 'puzzlebox.log';

function createLogFile({ dir, maxBytes = 512 * 1024, keep = 3, redact = (s) => s, now = () => new Date() }) {
  const file = path.join(dir, NAME);
  let size = null;
  let broken = false;
  const rotated = (n) => `${file}.${n}`;

  function rotate() {
    try { fs.rmSync(rotated(keep), { force: true }); } catch { /* best effort */ }
    for (let i = keep - 1; i >= 1; i--) { try { fs.renameSync(rotated(i), rotated(i + 1)); } catch { /* missing is fine */ } }
    fs.renameSync(file, rotated(1));
    size = 0;
  }

  function write(level, args) {
    if (broken) return;
    try {
      const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a))).join(' ');
      const line = `${now().toISOString()} ${level} ${redact(text).replace(/\r?\n/g, '\n    ')}\n`;
      if (size === null) { fs.mkdirSync(dir, { recursive: true }); size = fs.existsSync(file) ? fs.statSync(file).size : 0; }
      if (size + line.length > maxBytes) rotate();
      fs.appendFileSync(file, line, { mode: 0o600 });
      size += line.length;
    } catch { broken = true; }   // a full disk or a read-only folder must never stop the search
  }

  // the log files that exist, oldest first, so a copy reads in time order
  const files = () => {
    const out = [];
    for (let i = keep; i >= 1; i--) if (fs.existsSync(rotated(i))) out.push(rotated(i));
    if (fs.existsSync(file)) out.push(file);
    return out;
  };
  const readAll = () => files().map((f) => fs.readFileSync(f, 'utf8')).join('');

  return { file, dir, write, files, readAll };
}

// Also copy what console.log / warn / error print into the file.
function tee(log, consoleObj = console) {
  for (const [m, level] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
    const orig = consoleObj[m].bind(consoleObj);
    consoleObj[m] = (...args) => { log.write(level, args); orig(...args); };
  }
}

module.exports = { createLogFile, tee, NAME };
