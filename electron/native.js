'use strict';
// Supervisor for the native CUDA worker (native/src/worker.cu). Pure Node, no Electron imports.
//   * spawns the worker, parses its JSON-lines stdout, re-emits every message as 'event';
//   * remembers the active search ("desired") and RESUMES it after an unexpected worker exit
//     (driver reset, OOM-kill, crash), with exponential backoff and a restart budget;
//   * a self-test failure or missing binary is permanent: no restart loop;
//   * never logs the private key.
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const HEX = /^[0-9a-f]{1,30}$/i;
const HEX40 = /^[0-9a-f]{40}$/i, HEXS = /^(?:[0-9a-f]{2})+$/i;
const ENGINE_TOO_OLD = 'The GPU engine is older than the app and can\'t run this kind of search. Rebuild it (npm run build:native) or install the app again, then restart the app.';

class NativeEngine extends EventEmitter {
  constructor({ bin, args = [], spawnFn = spawn, maxRestarts = 6, backoffMs = 1000, readyTimeoutMs = 180000, log = console.log } = {}) {
    super();
    Object.assign(this, { bin, args, spawnFn, maxRestarts, backoffBase: backoffMs, readyTimeoutMs, log });
    this.proc = null; this.info = null; this.permanentError = null; this.closing = false;
    this.desired = null; this.restarts = []; this.buf = ''; this.waiters = [];
    this.kind = null;           // 'puzzle' | 'vanity' | 'kangaroo' | null: the worker runs one session at a time
    this.vanity = null;         // the running vanity request, kept so a resume after a crash asks only for what is left
    this.paused = false;        // a kangaroo search held in place (pause): the worker keeps its herd and walks no further
  }

  start() { this._spawn(); return this.whenReady(); }

  whenReady(timeoutMs = this.readyTimeoutMs) {
    if (this.info) return Promise.resolve(this.info);
    if (this.permanentError) return Promise.reject(new Error(this.permanentError));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, t: setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error('native engine did not become ready in time')); }, timeoutMs) };
      this.waiters.push(w);
    });
  }
  _settle(err, info) {
    for (const w of this.waiters.splice(0)) { clearTimeout(w.t); err ? w.reject(err) : w.resolve(info); }
  }

  _spawn() {
    this.info = null; this.buf = '';
    let p;
    try { p = this.spawnFn(this.bin, this.args, { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return this._permanent(`cannot start native engine: ${e.message}`); }
    this.proc = p;
    p.stdout.on('data', (d) => this._onData(d));
    p.stderr.on('data', (d) => this.log(`[native] ${String(d).trim()}`));
    p.stdin.on('error', () => { /* worker already gone: handled by exit */ });
    p.on('error', (e) => { if (this.proc === p) this._permanent(`cannot start native engine (${this.bin}): ${e.message}`); });
    p.on('exit', (code, sig) => { if (this.proc === p) this._onExit(code, sig); });
  }

  _onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { this.log(`[native] unparseable line: ${line.slice(0, 80)}`); continue; }
      this._handle(msg);
    }
    if (this.buf.length > 1 << 20) this.buf = '';
  }

  _handle(msg) {
    const kind = this.kind;     // which kind of session this message belongs to (captured before any state change)
    let refusal = null;         // why the worker would not start the running vanity search
    switch (msg.ev) {
      case 'ready':
        this.info = msg; this.log(`[native] ready: ${msg.gpu} | ${msg.selftest} | ${msg.threads} threads`);
        if (msg.engine === 'cuda' && msg.patterns !== true) this.log('[native] this GPU engine was built before pattern searches: rebuild it (npm run build:native) or install the app again');
        this._settle(null, msg);
        if (this.desired) this._write(this.desired);   // resume after a restart
        if (this.paused) this._write('pause');          // (a restarted worker has a fresh herd, still held)
        break;
      case 'fatal': this.log(`[native] fatal: ${msg.msg}`); this.fatalMsg = msg.msg; break;
      case 'hit': this.desired = null; this.kind = null; this.log('[native] hit reported (key not logged)'); break;
      case 'cc': this.log('[native] closest call reported (key not logged)'); break;
      case 'vhit':
        this.log('[native] vanity candidate reported (key not logged)');
        if (this.vanity) { this.vanity.found++; this.desired = this._vanityLine(); }
        break;
      case 'stopped':
        // A vanity 'stopped' only ever ends a vanity session and a puzzle/idle one only a puzzle session, so a late
        // event from the previous session can never switch off the one that has just started.
        if (msg.kind === 'vanity') {
          if (kind === 'vanity' && (msg.reason === 'stop' || msg.reason === 'done')) { this.desired = null; this.kind = null; this.vanity = null; }
        } else if (kind !== 'vanity' && (msg.reason === 'hit' || msg.reason === 'stop')) { this.desired = null; this.kind = null; }
        break;
      case 'error':
        // only an error that names the running search's own start command: nothing else says that search is not running
        if (kind === 'vanity' && this.desired && typeof msg.cmd === 'string' && msg.cmd === this.desired.split(' ')[0]) {
          refusal = String(msg.msg).startsWith('unknown command') ? ENGINE_TOO_OLD : `The GPU engine refused this search (${msg.msg}).`;
        }
        break;
      default: break;
    }
    this.emit('event', msg, kind);
    if (refusal) this._refuseVanity(refusal);
  }

  // The worker never started the search, so it will never send 'stopped' for it: the session ends here, as a stop does.
  _refuseVanity(text) {
    const found = this.vanity ? this.vanity.found : 0;
    this.desired = null; this.kind = null; this.vanity = null;
    this.log(`[native] vanity search refused: ${text}`);
    this.emit('event', { ev: 'stopped', kind: 'vanity', reason: 'refused', found, msg: text }, 'vanity');
  }

  _permanent(reason) {
    this.permanentError = reason; this.desired = null; this.kind = null; this.vanity = null;
    this.log(`[native] ${reason}`);
    this._settle(new Error(reason));
    this.emit('event', { ev: 'fatal', msg: reason, permanent: true });
  }

  _onExit(code, sig) {
    this.proc = null;
    if (this.closing) return;
    const why = sig ? `signal ${sig}` : `exit code ${code}`;
    if (code === 3) return this._permanent(this.fatalMsg || `native engine refused to start (${why})`);   // self-test / GPU init failure
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 10 * 60 * 1000);
    if (this.restarts.length >= this.maxRestarts) return this._permanent(`native engine keeps failing (${why}); giving up after ${this.maxRestarts} restarts`);
    const delay = Math.min(30000, this.backoffBase * 2 ** this.restarts.length);
    this.restarts.push(now);
    this.emit('event', { ev: 'status', msg: `Native engine stopped unexpectedly (${why}); restarting in ${Math.round(delay / 1000)}s${this.desired ? ' and resuming the search' : ''}.` });
    setTimeout(() => { if (!this.closing && !this.permanentError) this._spawn(); }, delay).unref?.();
  }

  _write(line) { try { if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(line + '\n'); } catch { /* exit handler deals with it */ } }

  startSearch({ rangeStart, rangeEnd, pkh, throttle = 100 }) {
    if (!HEX.test(rangeStart) || !HEX.test(rangeEnd) || !HEX40.test(pkh)) throw new Error('invalid search parameters');
    this._unpause();
    if (this.kind === 'vanity') throw new Error('A vanity address search is running. Stop it first: the GPU runs one search at a time.');
    this.kind = 'puzzle';
    const duty = Number.isInteger(throttle) && throttle >= 1 && throttle <= 100 ? throttle : 100;
    this.desired = `start ${rangeStart} ${rangeEnd} ${pkh} ${duty}`;
    this.desiredDuty = duty;
    if (this.info) this._write(this.desired);   // else sent on 'ready'
  }
  // With no worker process (it is waiting to restart) nobody would ever answer the stop: the search ends here, with the
  // same 'stopped' event the worker would have sent, so whoever waits for it (the pool's Stop) is not left hanging.
  stopSearch() {
    this.desired = null;
    if (this.proc) { this._write('stop'); return; }
    const kind = this.kind; if (!kind) return;
    const found = this.vanity ? this.vanity.found : 0;
    this.kind = null; this.vanity = null;
    const msg = kind === 'vanity' ? { ev: 'stopped', kind: 'vanity', reason: 'stop', found }
      : kind === 'kangaroo' ? { ev: 'stopped', kind: 'kangaroo', reason: 'stop' } : { ev: 'stopped', reason: 'stop' };
    this.emit('event', msg, kind);
  }

  // Hold a kangaroo search in place (the heat and battery guard): the worker stops walking but keeps its herd, which a
  // stop would throw away along with every walk since its last distinguished point. Other searches are simply stopped.
  pause() { if (this.kind === 'kangaroo' && !this.paused) { this.paused = true; this._write('pause'); } return this.paused; }
  resume() { if (this.paused) { this.paused = false; this._write('resume'); } }
  // a new search never starts held (a pause left over from the last one is lifted first)
  _unpause() { if (this.paused) this.resume(); }

  // Kangaroo (public-key puzzles). k = { qx, qy (64 hex), start, width (hex), dpBits, jumps: [3 x 512 hex: tables 1, 2, 3]
  // (app/src/kangaroo.js) }. A restarted worker
  // resumes with fresh kangaroos (the stored distinguished points keep all earlier work).
  startKangaroo(k, throttle = 100) {
    if (this.kind === 'vanity') throw new Error('A vanity address search is running. Stop it first: the GPU runs one search at a time.');
    const H64 = /^[0-9a-f]{64}$/i, HX = /^[0-9a-f]{1,64}$/i, J = /^[0-9a-f]{1,32}$/i;
    const ok = k && H64.test(k.qx) && H64.test(k.qy) && HX.test(k.start) && HX.test(k.width) && Number.isInteger(k.dpBits) && k.dpBits >= 0 && k.dpBits <= 40 &&
      Array.isArray(k.jumps) && k.jumps.length === 3 * 512 && k.jumps.every((j) => J.test(j) && /[1-9a-f]/i.test(j));
    if (!ok) throw new Error('invalid kangaroo parameters');
    this._unpause();
    const duty = Number.isInteger(throttle) && throttle >= 1 && throttle <= 100 ? throttle : 100;
    this.kind = 'kangaroo'; this.kangaroo = k; this.desiredDuty = duty;
    this.desired = this._kangarooLine();
    if (this.info) this._write(this.desired);
  }
  _kangarooLine() { const k = this.kangaroo; return ['kangaroo', k.qx, k.qy, k.start, k.width, k.dpBits, this.desiredDuty || 100, ...k.jumps].join(' '); }
  // kangaroos that merged with one of their own kind: start them again
  reseed(indices) {
    const ok = (Array.isArray(indices) ? indices : [indices]).filter((i) => Number.isInteger(i) && i >= 0 && i < 2 ** 31);
    if (ok.length && this.kind === 'kangaroo') this._write(`kreseed ${ok.join(' ')}`);
  }

  // Vanity address search. plan = { mode 1|2, plo, phi (40 hex or '-'), sufMod, sufRes (decimal strings), want }, a bc1q
  // plan (type p2wpkh, mode 1|3, windows, rows), or a pattern machine (mode 'dfa', dfa: app/src/vanity-dfa.js encodeMachine).
  startVanity(plan, throttle = 100) {
    if (this.kind === 'puzzle') throw new Error('The puzzle search is running. Stop it first: the GPU runs one search at a time.');
    if (this.kind === 'vanity') throw new Error('A vanity search is already running.');
    const duty = Number.isInteger(throttle) && throttle >= 1 && throttle <= 100 ? throttle : 100;
    this._unpause();
    if (plan && plan.mode === 'dfa') {
      // the same checks as the worker's: one byte per state and class, every next state and class in range
      const d = plan.dfa || {}, A = d.atype === 1 ? 32 : 58, int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
      const bytes = (s) => (typeof s === 'string' && HEXS.test(s) ? s.match(/../g).map((x) => parseInt(x, 16)) : null);
      const cls = d.rep === 0 ? bytes(d.cls) : null, next = bytes(d.next);
      const okD = (d.atype === 0 || d.atype === 1) && (d.atype === 1 ? [0, 6] : [0, 7, 8]).includes(d.cut) && (d.rep === 0 || d.rep === 1) &&
        int(d.nstate, 1, 256) && (d.rep === 1 ? d.nsym === 2 && d.cls === '-' : int(d.nsym, 1, A) && !!cls && cls.length === A && cls.every((k) => k < d.nsym)) &&
        int(d.start, 0, d.nstate - 1) && typeof d.accept === 'string' && d.accept.length === d.nstate && /^[01]+$/.test(d.accept) &&
        !!next && next.length === d.nstate * d.nsym && next.every((q) => q < d.nstate) && int(plan.want, 1, 1000);
      if (!okD) throw new Error('invalid vanity parameters');
      return this._beginVanity({ type: d.atype === 1 ? 'p2wpkh' : 'p2pkh', mode: 'dfa', want: plan.want,
        dfa: { atype: d.atype, cut: d.cut, rep: d.rep, nstate: d.nstate, nsym: d.nsym, start: d.start, accept: d.accept, cls: d.cls, next: d.next } }, duty);
    }
    if (plan && plan.type === 'p2wpkh') {
      // bc1q: mode 1 = one prefix window (+ optional parity rows), mode 3 = parity rows only
      const wins = Array.isArray(plan.windows) ? plan.windows : null, rows = Array.isArray(plan.rows) ? plan.rows : null;
      const okB = (plan.mode === 1 || plan.mode === 3) && wins && rows &&
        (plan.mode === 1 ? wins.length === 1 : wins.length === 0 && rows.length >= 1) && rows.length <= 60 &&
        wins.every((w) => w && HEX40.test(w.lo) && HEX40.test(w.hi) && w.lo.toLowerCase() <= w.hi.toLowerCase()) &&
        rows.every((r) => r && HEX40.test(r.row) && /[1-9a-f]/i.test(r.row) && (r.bit === 0 || r.bit === 1)) &&
        Number.isInteger(plan.want) && plan.want >= 1 && plan.want <= 1000;
      if (!okB) throw new Error('invalid vanity parameters');
      return this._beginVanity({ type: 'p2wpkh', mode: plan.mode, windows: wins.map((w) => ({ lo: w.lo, hi: w.hi })), rows: rows.map((r) => ({ row: r.row, bit: r.bit })), want: plan.want }, duty);
    }
    const dec = (v) => typeof v === 'string' && /^\d{1,15}$/.test(v);
    const okMode = plan && (plan.mode === 1 || plan.mode === 2);
    const wins = okMode && Array.isArray(plan.windows) ? plan.windows : null, res = okMode && Array.isArray(plan.residues) ? plan.residues : null;
    const okWin = wins && wins.length <= 32 && (plan.mode === 2 ? wins.length === 0 : wins.length >= 1) &&
      wins.every((w) => w && HEX40.test(w.lo) && HEX40.test(w.hi) && w.lo.toLowerCase() <= w.hi.toLowerCase());
    const okRes = res && res.length <= 64 && res.every(dec) && dec(plan.sufMod) && (res.length === 0 ? plan.sufMod === '0' && plan.mode === 1 : BigInt(plan.sufMod) >= 2n && res.every((r) => BigInt(r) < BigInt(plan.sufMod)));
    if (!okMode || !okWin || !okRes || !Number.isInteger(plan.want) || plan.want < 1 || plan.want > 1000) throw new Error('invalid vanity parameters');
    this._beginVanity({ mode: plan.mode, windows: plan.windows.map((w) => ({ lo: w.lo, hi: w.hi })), residues: [...plan.residues], sufMod: plan.sufMod, want: plan.want }, duty);
  }
  // A checked vanity session (startVanity), from its first address on
  _beginVanity(v, duty) {
    this.kind = 'vanity'; this.vanity = { ...v, found: 0 };
    this.desiredDuty = duty; this.desired = this._vanityLine();
    if (this.info) this._write(this.desired);   // else sent on 'ready'
  }
  _vanityLine() {
    const v = this.vanity, left = Math.max(1, v.want - v.found);
    if (v.mode === 'dfa') { const d = v.dfa; return ['vanitydfa', d.atype, left, this.desiredDuty || 100, d.cut, d.rep, d.nstate, d.nsym, d.start, d.accept, d.cls, d.next].join(' '); }
    const wins = v.windows.map((w) => `${w.lo} ${w.hi}`).join(' ');
    if (v.type === 'p2wpkh') {
      return ['vanitybech', v.mode, left, this.desiredDuty || 100, v.windows.length, v.rows.length, wins, v.rows.map((r) => `${r.row} ${r.bit}`).join(' ')].filter((x) => x !== '').join(' ');
    }
    return ['vanityset', v.mode, left, this.desiredDuty || 100, v.sufMod, v.windows.length, v.residues.length, wins, v.residues.join(' ')].filter((x) => x !== '').join(' ');
  }
  setThrottle(n) {
    if (!(Number.isInteger(n) && n >= 1 && n <= 100)) return;
    // a resume after a restart keeps the new duty. Only the puzzle line ends with its duty; a vanity line is rebuilt
    // (its last field is a remainder or a window, which must never be overwritten)
    this.desiredDuty = n;
    if (this.desired) this.desired = this.vanity && this.kind === 'vanity' ? this._vanityLine() : this.kind === 'kangaroo' && this.kangaroo ? this._kangarooLine() : this.desired.replace(/\d+$/, String(n));
    this._write(`throttle ${n}`);
  }

  // Graceful, then forceful: never leave an orphan keeping the GPU busy.
  async shutdown() {
    this.closing = true; this.desired = null;
    const p = this.proc; if (!p) return;
    this._write('quit');
    await new Promise((resolve) => {
      const t1 = setTimeout(() => { try { p.kill('SIGTERM'); } catch {} }, 2000);
      const t2 = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(); }, 5000);
      // 'close', not 'exit': only then has everything the worker printed been read, and its last line may be a key
      p.once('close', () => { clearTimeout(t1); clearTimeout(t2); resolve(); });
    });
  }
}

module.exports = { NativeEngine, ENGINE_TOO_OLD };
