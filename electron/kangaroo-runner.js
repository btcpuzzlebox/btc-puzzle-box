'use strict';
// Runs a kangaroo search for a public-key puzzle on every GPU of the pool, and finds the key.
//
//   * The walk's parameters (jump table, DP bits, herd size) are fixed per puzzle and saved with its distinguished
//     points, so a search can stop and resume across restarts: every stored DP keeps counting, because a later kangaroo
//     that lands on an old trail meets the old DP. Parameters that do not match the store are never mixed with it.
//   * Every GPU's DPs go into ONE store (app/src/kangaroo.js DpStore), so kangaroos of different GPUs meet too.
//   * A tame/wild collision gives the key; it is verified (k*G == Q, and k inside the range) before it is reported as a
//     'hit', exactly like a puzzle-search hit, so the page verifies it again and runs the claim.
//   * Same-kind merges re-seed that kangaroo on its GPU. One DP in 256 is re-derived from scratch (scalar
//     multiplication in the reference code); a mismatch stops the search: a kernel fault must not waste days.
// Pure Node except the pool (injected). Stored per puzzle in `dir`: puzzle-<N>.json (parameters, totals) and
// puzzle-<N>.dps (one line per DP: "t|w <x hex> <distance hex>").
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

// inside a packaged app, import() of an ES module needs the unpacked copy next to app.asar (package.json asarUnpack)
const SRC = path.join(__dirname, '..', 'app', 'src').replace(/app\.asar(?=$|[\\/])/, 'app.asar.unpacked');
const LIB = path.join(SRC, 'kangaroo.js');
const SECP = path.join(SRC, 'reference', 'secp.js');
const hex = (v) => v.toString(16);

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
  files(puzzle) { return { meta: path.join(this.dir, `puzzle-${puzzle}.json`), dps: path.join(this.dir, `puzzle-${puzzle}.dps`) }; }

  // { puzzle, pubkey (compressed hex), start, end (BigInt) }
  async start({ puzzle, pubkey, start, end }) {
    if (this.run) throw new Error('A kangaroo search is already running.');
    const lib = await this._libs();
    const Q = lib.decompressPubkey(pubkey);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.files(puzzle);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(f.meta, 'utf8')); } catch { meta = null; }
    const matches = meta && meta.v === 1 && meta.pubkey === pubkey && meta.start === hex(start) && meta.end === hex(end) && Array.isArray(meta.jumps) && meta.jumps.length === 32;
    let params;
    if (matches) {
      params = { start, end, w: end - start + 1n, sqrtW: lib.bigSqrt(end - start + 1n), dpBits: meta.dpBits, jumps: meta.jumps.map((j) => BigInt('0x' + j)), paramsId: meta.paramsId, kangaroos: meta.kangaroos };
      params.expectedJumps = 2n * params.sqrtW;
    } else {
      const herd = this.pool.kangaroosPerGpu().reduce((a, g) => a + g.kangaroos, 0) || 1 << 17;
      params = lib.kangarooParams({ start, end, kangaroos: herd });
      // a store made with other parameters (or none) is set aside, never mixed in
      if (fs.existsSync(f.dps)) fs.renameSync(f.dps, `${f.dps}.old-${this.now()}`);
      meta = { v: 1, puzzle, pubkey, start: hex(start), end: hex(end), paramsId: params.paramsId, kangaroos: params.kangaroos, dpBits: params.dpBits,
               jumps: params.jumps.map(hex), jumpsAllSessions: '0', created: new Date(this.now()).toISOString() };
      fs.writeFileSync(f.meta, JSON.stringify(meta, null, 1) + '\n', { mode: 0o600 });
    }
    const store = new lib.DpStore({ Q, paramsId: params.paramsId });
    const run = { puzzle, pubkey, Q, params, store, meta, f, pending: [], dpSeen: 0, jumpsBase: BigInt(meta.jumpsAllSessions || '0'),
                  sessionJumps: 0n, rate: 0, found: null, startedAt: this.now(), lastFlush: this.now(), lastStats: 0, bad: 0 };
    this.run = run;
    // load earlier DPs: a collision among them (a key found just before a crash) is reported at once
    if (fs.existsSync(f.dps)) {
      for (const line of fs.readFileSync(f.dps, 'utf8').split('\n')) {
        const [t, x, d] = line.split(' ');
        if (!x || !d || (t !== 't' && t !== 'w') || !/^[0-9a-f]{1,64}$/.test(x) || !/^[0-9a-f]{1,64}$/.test(d)) continue;
        const r = store.add({ x, type: t === 't' ? 'tame' : 'wild', dist: d });
        if (r && r.key && !run.found) run.found = r.key;
      }
    }
    this.log(`kangaroo #${puzzle}: ${store.size} stored DPs loaded, params ${params.paramsId}`);
    if (run.found) { this._found(run.found); return this.stats(); }
    this.pool.on('event', this._onEvent);
    this.pool.startKangaroo({ qx: Q[0].toString(16).padStart(64, '0'), qy: Q[1].toString(16).padStart(64, '0'),
      start: hex(start), width: hex(params.w), dpBits: params.dpBits, jumps: params.jumps.map(hex) });
    this._statsTimer = setInterval(() => this._emitStats(), this.statsMs); this._statsTimer.unref?.();
    return this.stats();
  }

  stop() {
    const run = this.run; if (!run) return;
    this._flush(true);
    this.pool.off('event', this._onEvent);
    clearInterval(this._statsTimer);
    this.run = null;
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
    if (!force && this.now() - r.lastFlush < this.flushMs && r.pending.length < 500) return;
    r.lastFlush = this.now();
    try {
      if (r.pending.length) { fs.appendFileSync(r.f.dps, r.pending.join(''), { mode: 0o600 }); r.pending.length = 0; }
      r.meta.jumpsAllSessions = (r.jumpsBase + r.sessionJumps).toString();
      fs.writeFileSync(r.f.meta, JSON.stringify(r.meta, null, 1) + '\n', { mode: 0o600 });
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
    const res = r.store.add({ x: m.x, type, dist: m.d });
    if (res === null) { r.pending.push(`${type[0]} ${m.x} ${m.d}\n`); if (r.pending.length >= 500) this._flush(true); return; }
    if (res.same) { this.pool.reseed(m.gpu, [m.i]); return; }
    if (res.key) this._found(res.key);
  }

  // re-derive a DP from its distance with the reference code (slow, so only a sample)
  _check(type, x, d) {
    const s = this.secp, dist = BigInt('0x' + d);
    const P = type === 'tame' ? s.scalarMul(dist) : (dist === 0n ? this.run.Q : s.pointAdd(this.run.Q, s.scalarMul(dist)));
    return !!P && P[0] === BigInt('0x' + x);
  }

  _found(k) {
    const r = this.run;
    if (k < r.params.start || k > r.params.end) { this.log(`kangaroo: a collision gave a key outside the range (ignored)`); return; }
    r.found = k;
    this._flush(true);
    try { r.meta.found = new Date(this.now()).toISOString(); fs.writeFileSync(r.f.meta, JSON.stringify(r.meta, null, 1) + '\n', { mode: 0o600 }); } catch { /* the hit below carries the key */ }
    const priv = k.toString(16);
    this.pool.off('event', this._onEvent);
    clearInterval(this._statsTimer);
    this.run = null;
    if (this.pool.kind === 'kangaroo') this.pool.stopSearch();
    // same shape as a puzzle-search hit: native-glue saves a key copy, the page verifies it and claims
    this.pool.emit('event', { ev: 'hit', priv, kind: 'kangaroo' }, 'kangaroo');
  }
}

module.exports = { KangarooRunner };
