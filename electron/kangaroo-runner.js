'use strict';
// Runs a kangaroo search for a public-key puzzle on every GPU of the pool, and finds the key.
//
//   * The walk's parameters (jump table, DP bits, herd size) are fixed per puzzle and saved with its distinguished
//     points, so a search can stop and resume across restarts: every stored DP keeps counting, because a later kangaroo
//     that lands on an old trail meets the old DP. Parameters that do not match the store are never mixed with it.
//   * Every GPU's DPs go into ONE store (app/src/kangaroo.js DpStore), so kangaroos of different GPUs meet too.
//   * A collision that gives the key (tame/wild, or two wild kangaroos on mirrored points) is verified (k*G == Q, and k
//     inside the range) before it is reported as a 'hit', exactly like a puzzle-search hit, so the page verifies it
//     again and runs the claim.
//   * Merges that tell nothing re-seed that kangaroo on its GPU.
//   * Searches saved by the first walk (parameters version 1, the classic tame/wild walk) are set aside, never resumed:
//     their points cannot meet the new walk's. One DP in 256 is re-derived from scratch (scalar
//     multiplication in the reference code); a mismatch stops the search: a kernel fault must not waste days.
// Pure Node except the pool (injected). Stored per puzzle in `dir`: puzzle-<N>.json (parameters, totals) and
// puzzle-<N>.dpb (64-byte records, electron/dp-store.js: a small index in memory, the points on disk).
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { DpFileStore } = require('./dp-store');

// inside a packaged app, import() of an ES module needs the unpacked copy next to app.asar (package.json asarUnpack)
const SRC = path.join(__dirname, '..', 'app', 'src').replace(/app\.asar(?=$|[\\/])/, 'app.asar.unpacked');
const LIB = path.join(SRC, 'kangaroo.js');
const SECP = path.join(SRC, 'reference', 'secp.js');
const hex = (v) => v.toString(16);

// The parameters file holds the jump table and the work done; it is rewritten every few seconds for days. Written in
// place, a power cut mid-write leaves it empty or torn, the next start no longer recognises the store and sets every
// stored point aside (the work is lost to the count). So: a temp file, flushed to disk, then renamed over the old one
// (rename is atomic): the file is always either the old version or the new one.
function writeMeta(file, meta) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, JSON.stringify(meta, null, 1) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

class KangarooRunner extends EventEmitter {
  constructor({ pool, dir, log = () => {}, now = () => Date.now(), checkEvery = 256, flushMs = 2000, statsMs = 1000 } = {}) {
    super();
    Object.assign(this, { pool, dir, log, now, checkEvery, flushMs, statsMs });
    this.run = null;
    this._onEvent = (m, kind) => this._event(m, kind);
  }

  async _libs() {
    if (!this.lib) {
      const [k, s] = await Promise.all([import(pathToFileURL(LIB).href), import(pathToFileURL(SECP).href)]);
      this.lib = k; this.secp = s;
    }
    return this.lib;
  }
  files(puzzle) { return { meta: path.join(this.dir, `puzzle-${puzzle}.json`), dps: path.join(this.dir, `puzzle-${puzzle}.dpb`) }; }

  // { puzzle, pubkey (compressed hex), start, end (BigInt) }
  async start(o) {
    // two overlapping starts would register the event handler twice (every DP added twice, every kangaroo reseeded):
    // the second is refused at once, before anything awaits
    if (this.run || this._starting) throw new Error('A kangaroo search is already running.');
    this._starting = true;
    try { return await this._start(o); } finally { this._starting = false; }
  }

  async _start({ puzzle, pubkey, start, end }) {
    const lib = await this._libs();
    const Q = lib.decompressPubkey(pubkey);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.files(puzzle);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(f.meta, 'utf8')); } catch { meta = null; }
    // the jump tables come from fixed seeds: the saved herd size and DP bits rebuild them, and the id must come out the same
    let params = meta && meta.v === lib.VERSION && meta.pubkey === pubkey && meta.start === hex(start) && meta.end === hex(end) &&
      Number.isInteger(meta.kangaroos) && Number.isInteger(meta.dpBits) ? lib.kangarooParams({ start, end, kangaroos: meta.kangaroos, dpBits: meta.dpBits }) : null;
    if (!params || params.paramsId !== meta.paramsId) {
      const herd = this.pool.kangaroosPerGpu().reduce((a, g) => a + g.kangaroos, 0) || 1 << 17;
      params = lib.kangarooParams({ start, end, kangaroos: herd });
      // a store made with other parameters, or by the first walk (v1), or none, is set aside, never mixed in
      if (fs.existsSync(f.dps)) fs.renameSync(f.dps, `${f.dps}.old-${this.now()}`);
      if (meta && meta.v !== lib.VERSION) this.log(`kangaroo #${puzzle}: the saved search used the earlier walk (v${meta.v}); it is set aside and the search starts again`);
      meta = { v: lib.VERSION, puzzle, pubkey, start: hex(start), end: hex(end), paramsId: params.paramsId, kangaroos: params.kangaroos, dpBits: params.dpBits,
               jumpsAllSessions: '0', created: new Date(this.now()).toISOString() };
      writeMeta(f.meta, meta);
    }
    const Qc = lib.centredPoint(Q, params.centre);
    const store = new DpFileStore({ file: f.dps, resolve: (a, b) => lib.resolveCollision(a, b, Q, params.centre) });
    const run = { puzzle, pubkey, Q, Qc, params, store, meta, f, dpSeen: 0, jumpsBase: BigInt(meta.jumpsAllSessions || '0'),
                  sessionJumps: 0n, rate: 0, found: null, startedAt: this.now(), lastFlush: this.now(), lastStats: 0, bad: 0 };
    this.run = run;
    // rebuild the index from the stored points: a collision among them (a key found just before a crash) is reported at once
    run.found = store.load();
    this.log(`kangaroo #${puzzle}: ${store.size} stored DPs loaded, params ${params.paramsId}`);
    if (!run.found && !Qc) run.found = params.centre;   // the key is the range's centre: nothing to walk
    if (run.found) { this._found(run.found); return this.stats(); }
    this.pool.on('event', this._onEvent);
    try {
      this.pool.startKangaroo({ qx: Q[0].toString(16).padStart(64, '0'), qy: Q[1].toString(16).padStart(64, '0'),
        start: hex(start), width: hex(params.w), dpBits: params.dpBits, jumps: params.jumps.flat().map(hex) });
    } catch (e) {
      // refused (a vanity search is running, no GPU): nothing is running, so the next start must not be refused too
      this.pool.off('event', this._onEvent);
      store.close();
      this.run = null;
      throw e;
    }
    this._statsTimer = setInterval(() => this._emitStats(), this.statsMs); this._statsTimer.unref?.();
    return this.stats();
  }

  // Let go of the walk (meta flushed, handler off, store closed, timer cleared) without telling the GPUs: a new search
  // is about to take them over (native:start), and a stop sent now could arrive after it has begun.
  release() {
    const run = this.run; if (!run) return;
    this._flush(true);
    this.pool.off('event', this._onEvent);
    clearInterval(this._statsTimer);
    run.store.close();
    this.run = null;
  }

  stop() {
    if (!this.run) return;
    this.release();
    if (this.pool.kind === 'kangaroo') this.pool.stopSearch();
  }

  stats() {
    const r = this.run; if (!r) return null;
    const all = r.jumpsBase + r.sessionJumps, exp = r.params.expectedJumps;
    return { ev: 'kstats', puzzle: r.puzzle, dps: r.store.size, tame: r.store.tame, wild: r.store.wild, dpBits: r.params.dpBits,
             jumpsSession: r.sessionJumps.toString(), jumpsAll: all.toString(), expected: exp.toString(),
             fraction: Number(all) / Number(exp), rate: r.rate, kangaroos: r.params.kangaroos, found: !!r.found };
  }

  _emitStats() {
    if (!this.run) return;
    this._flush(false);
    this.pool.emit('event', this.stats(), 'kangaroo');
  }

  _flush(force) {
    const r = this.run; if (!r) return;
    if (!force && this.now() - r.lastFlush < this.flushMs) return;   // the points themselves are written as they arrive
    r.lastFlush = this.now();
    try {
      r.meta.jumpsAllSessions = (r.jumpsBase + r.sessionJumps).toString();
      writeMeta(r.f.meta, r.meta);
    } catch (e) { this.log(`kangaroo store write failed: ${e.message}`); }
  }

  _event(m, kind) {
    const r = this.run; if (!r) return;
    if (m.ev === 'kprogress') { try { r.sessionJumps = BigInt(m.jumps); } catch { /* keep */ } r.rate = Number(m.rate) || 0; return; }
    if (m.ev === 'stopped' && kind === 'kangaroo') { this._flush(true); return; }
    if (m.ev !== 'dp') return;
    if (!/^[0-9a-f]{1,64}$/.test(String(m.x)) || !/^[0-9a-f]{1,64}$/.test(String(m.d)) || (m.t !== 0 && m.t !== 1)) return;
    const type = m.t ? 'wild' : 'tame';
    r.dpSeen++;
    if ((r.dpSeen - 1) % this.checkEvery === 0 && !this._check(type, m.x, m.d)) {   // the 1st DP, then every checkEvery-th
      r.bad++;
      this.pool.emit('event', { ev: 'fatal', msg: 'A distinguished point reported by the GPU does not match its distance (kernel or hardware error). The kangaroo search was stopped; nothing was stored from this point.' }, 'kangaroo');
      this.stop(); return;
    }
    const res = r.store.add({ x: m.x, type, dist: this.lib.parseDistance(m.d) });
    if (res === null) return;
    if (res.same) { this.pool.reseed(m.gpu, [m.i]); return; }
    if (res.key) this._found(res.key);
  }

  // re-derive a DP from its distance with the reference code (slow, so only a sample): tame d*G, wild Q' + d*G
  _check(type, x, d) {
    const P = this.lib.kangarooPoint(type === 'wild', this.lib.parseDistance(d), this.run.Qc);
    return !!P && P[0] === BigInt('0x' + x);
  }

  _found(k) {
    const r = this.run;
    if (k < r.params.start || k > r.params.end) { this.log(`kangaroo: a collision gave a key outside the range (ignored)`); return; }
    r.found = k;
    this._flush(true);
    try { r.meta.found = new Date(this.now()).toISOString(); writeMeta(r.f.meta, r.meta); } catch { /* the hit below carries the key */ }
    const priv = k.toString(16);
    this.pool.off('event', this._onEvent);
    clearInterval(this._statsTimer);
    r.store.close();
    this.run = null;
    if (this.pool.kind === 'kangaroo') this.pool.stopSearch();
    // same shape as a puzzle-search hit: native-glue saves a key copy, the page verifies it and claims
    this.pool.emit('event', { ev: 'hit', priv, kind: 'kangaroo' }, 'kangaroo');
  }
}

module.exports = { KangarooRunner, writeMeta };
