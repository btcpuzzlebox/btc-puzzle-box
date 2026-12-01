'use strict';
// Claim drill: runs the offline claim rehearsal (scripts/claim-rehearsal.mjs) from the app, on this computer, and reports
// the result. The REAL claim code signs transactions for a throwaway key against synthetic UTXOs the size of the real
// prize; an independent implementation of the Bitcoin rules checks every one; the orchestrator runs with pools and relays
// replaced by recorders. No money is involved and the drill cannot reach the network: it runs in a separate process
// started with scripts/no-network.mjs, which makes every network API throw.
//
// When a valid payout address is set, the drill builds its transactions to THAT address (--dest), so it rehearses the
// claim you would really get.
//
// In the app the drill runs as an Electron utility process (fork: utilityProcess.fork, passed by main.js), so the app
// never has to start its own binary as plain Node (the RunAsNode fuse is off). Under plain Node (the tests) it is
// spawned with node itself. Either way it starts at scripts/claim-drill-entry.mjs, which loads no-network.mjs before
// the rehearsal (a utility process ignores --import, so the guard cannot be a command-line flag).
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

// A utility process looks like a child process here: its 'exit' becomes 'close' once both pipes have ended, so the last
// line of output is never lost (a pipe that never ends is given up on after 2 s).
function asChild(utility) {
  const ev = new EventEmitter();
  let code = null, outDone = !utility.stdout, errDone = !utility.stderr, closed = false;
  const close = () => { if (!closed && code !== null && outDone && errDone) { closed = true; ev.emit('close', code); } };
  if (utility.stdout) utility.stdout.on('end', () => { outDone = true; close(); });
  if (utility.stderr) utility.stderr.on('end', () => { errDone = true; close(); });
  utility.on('exit', (c) => { code = c; close(); setTimeout(() => { outDone = errDone = true; close(); }, 2000).unref?.(); });
  utility.on('error', (type) => ev.emit('error', new Error(`the drill process failed (${type})`)));
  return { stdout: utility.stdout, stderr: utility.stderr, on: (n, f) => ev.on(n, f), kill: () => utility.kill() };
}

const ADDRESS = /^(1|3)[1-9A-HJ-NP-Za-km-z]{25,34}$|^bc1[02-9ac-hj-np-z]{11,87}$/;

// root: the folder holding scripts/ and app/ (in a packaged app, the app.asar.unpacked copy)
function runClaimDrill({ root, dest = '', npub = '', reportDir, fork = null, execPath = process.execPath, spawnFn = spawn, timeoutMs = 180000, now = () => new Date() } = {}) {
  return new Promise((resolve) => {
    const started = now();
    const script = path.join(root, 'scripts', 'claim-drill-entry.mjs');
    const args = ['--json'];
    const useDest = typeof dest === 'string' && ADDRESS.test(dest.trim());
    if (useDest) args.push('--dest', dest.trim());
    if (typeof npub === 'string' && /^npub1[02-9ac-hj-np-z]{58}$/.test(npub)) args.push('--npub', npub);   // this install's claim key
    let out = '', err = '', done = false, child;
    const finish = (r) => {
      if (done) return; done = true; clearTimeout(timer);
      const result = { at: started.toISOString(), seconds: Math.round((now() - started) / 100) / 10, dest: useDest ? dest.trim() : null, ...r };
      try {
        fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
        const file = path.join(reportDir, `claim-drill-${started.toISOString().replace(/[:.]/g, '-')}.txt`);
        const lines = [`Claim drill ${result.at} (${result.seconds} s)`, `Destination: ${result.dest || 'the test addresses (no valid payout address was set)'}`,
          `Result: ${result.ok ? 'PASSED' : 'FAILED'}: ${result.summary}`, '', ...(result.results || []).map((c) => `${c.ok ? 'PASS' : 'FAIL'}  [${c.section}] ${c.name}${c.detail ? `  (${c.detail})` : ''}`)];
        if (result.error) lines.push('', `Error: ${result.error}`);
        lines.push('', 'No money was involved and the drill could not reach the network.');
        fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
        result.reportFile = file;
      } catch (e) { result.reportError = e.message; }
      resolve(result);
    };
    // record the timeout first: killing the child makes it 'close', which must not be read as a result
    const timer = setTimeout(() => { finish({ ok: false, summary: `did not finish within ${timeoutMs / 1000} s`, error: 'timeout', results: [] }); try { child && child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    try {
      child = fork
        ? asChild(fork(script, args, { cwd: root, stdio: 'pipe', serviceName: 'BTC Puzzle Box claim drill' }))
        : spawnFn(execPath, [script, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return finish({ ok: false, summary: 'could not start the drill', error: e.message, results: [] }); }
    child.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
    child.stderr.on('data', (d) => { err += d; if (err.length > 1e5) err = err.slice(-1e5); });
    child.on('error', (e) => finish({ ok: false, summary: 'could not start the drill', error: e.message, results: [] }));
    child.on('close', (code) => {
      const line = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      let j = null; try { j = JSON.parse(line); } catch { j = null; }
      if (!j || !Array.isArray(j.results)) return finish({ ok: false, summary: `the drill stopped without a result (exit ${code})`, error: err.trim().split('\n').slice(-3).join(' | ').slice(0, 400), results: [] });
      const failed = j.results.filter((c) => !c.ok);
      finish({ ok: !!j.ok && code === 0, summary: j.summary, results: j.results, failed: failed.map((c) => `[${c.section}] ${c.name}${c.detail ? ` (${c.detail})` : ''}`) });
    });
  });
}

module.exports = { runClaimDrill };
