'use strict';
// electron/benchmark.js createBenchControl: the main process's side of Options > Benchmark (refusals, a search that
// starts mid-run, saving the result and seeding Smooth mode, cancel on quit).
const test = require('node:test');
const assert = require('node:assert');
const { createBenchControl } = require('../electron/benchmark');
const { createSmoother } = require('../electron/smooth');

// a fake pool, and a fake runner whose run the test ends by hand
const mkPool = (gpus = [{ index: 0, key: 'k0', name: 'GPU A', enabled: true, state: 'ready', sensors: { tempC: 70 } }]) => ({ kind: null, gpus, gpuList() { return this.gpus; }, benchEngine: (i) => ({ i }) });
const mkRun = () => {
  const runs = [];
  const run = (opts) => {
    let end, cancelled = null;
    const r = { opts, done: new Promise((res) => { end = res; }), status: () => ({ startedAt: 1000, durationMs: 180000, gpus: [] }),
      cancel(reason = 'cancelled') { cancelled = reason; end({ results: {}, cancelled: true, reason }); },
      finish(results) { end({ results, cancelled: false, reason: null }); }, get cancelledWith() { return cancelled; } };
    runs.push(r); return r;
  };
  return { run, runs };
};
const tick = () => new Promise((r) => setImmediate(r));
const setup = (over = {}) => {
  const pool = over.pool || mkPool(), cfg = {}, smoother = createSmoother({ target: 78 }), { run, runs } = mkRun();
  let saves = 0, refreshes = 0, busy = false;
  const c = createBenchControl({ useNative: true, engine: () => pool, claimsBusy: () => busy, smoother, getCfg: () => cfg,
    save: () => { saves++; }, refresh: () => { refreshes++; }, now: () => 5000, run, ...over });
  return { c, pool, cfg, smoother, runs, saves: () => saves, refreshes: () => refreshes, setBusy: (b) => { busy = b; } };
};

test('refusals: no native engine, a search running, a prize claim, no GPU ready, already running', () => {
  assert.throws(() => setup({ useNative: false }).c.start(), /native engine/);
  assert.throws(() => setup({ engine: () => null }).c.start(), /native engine/);
  const s = setup();
  s.pool.kind = 'search';
  assert.throws(() => s.c.start(), /Stop the search first/);
  s.pool.kind = null; s.setBusy(true);
  assert.throws(() => s.c.start(), /prize claim/);
  s.setBusy(false);
  s.pool.gpus = [{ index: 0, key: 'k0', name: 'GPU A', enabled: false, state: 'ready' }, { index: 1, key: 'k1', name: 'GPU B', enabled: true, state: 'failed' }];
  assert.throws(() => s.c.start(), /No GPU is ready/);
  assert.equal(s.runs.length, 0, 'nothing was started');
  const t = setup();
  assert.equal(t.c.start(), true);
  assert.throws(() => t.c.start(), /already running/);
  assert.equal(t.runs.length, 1);
});

test('only enabled, ready GPUs run, with the Smooth mode target; their temperature is read from the pool', () => {
  const pool = mkPool([
    { index: 0, key: 'k0', name: 'GPU A', enabled: true, state: 'ready', sensors: { tempC: 66 } },
    { index: 1, key: 'k1', name: 'GPU B', enabled: false, state: 'ready' },
  ]);
  const s = setup({ pool });
  s.c.start();
  const o = s.runs[0].opts;
  assert.deepEqual(o.gpus.map((g) => g.index), [0]);
  assert.equal(o.target, 78);
  assert.equal(o.readTemp(0), 66); assert.equal(o.readTemp(1), null);
  assert.deepEqual(o.makeEngine(0), { i: 0 });
});

test('a search that starts mid-run ends it: abort() reports it, and nothing is saved', async () => {
  const s = setup();
  s.c.start();
  const r = s.runs[0];
  assert.equal(r.opts.abort(), null);
  s.pool.kind = 'search';
  assert.equal(r.opts.abort(), 'a search started');
  r.cancel(r.opts.abort());
  await tick();
  assert.equal(s.c.running(), false);
  assert.equal(s.cfg.bench, undefined); assert.equal(s.saves(), 0);
  const st = s.c.state();
  assert.equal(st.running, false); assert.equal(st.stopped, 'a search started'); assert.deepEqual(st.results, []);
});

test('a finished run is saved by GPU key and seeds Smooth mode; state shows it; startup seeds from it', async () => {
  const s = setup();
  s.c.start();
  assert.equal(s.c.state().running, true);
  assert.equal(s.c.state().elapsedMs, 4000);
  s.runs[0].finish({ 0: { name: 'GPU A', load: 62, coldRate: 3e8, sustainedRate: 2e8, settled: true } });
  await tick();
  assert.deepEqual(s.cfg.bench, { at: 5000, target: 78, results: { k0: { name: 'GPU A', load: 62, coldRate: 3e8, sustainedRate: 2e8, settled: true } } });
  assert.equal(s.saves(), 1);
  const st = s.c.state();
  assert.equal(st.running, false); assert.equal(st.stopped, null); assert.equal(st.at, 5000); assert.equal(st.results[0].load, 62);
  // the smoother starts GPU 0 at 62%: hot, it drops from there rather than from 100
  assert.equal(s.smoother.step({ 0: { tempC: 80, running: true } })[0], 62 - 6);

  // the next app start: the same GPU (key and name) gets its saved load; a different card does not
  const fresh = createSmoother({ target: 78 });
  const again = createBenchControl({ useNative: true, engine: () => mkPool(), smoother: fresh, getCfg: () => s.cfg });
  again.seedFromSaved();
  assert.equal(fresh.step({ 0: { tempC: 80, running: true } })[0], 56);
  const other = createSmoother({ target: 78 });
  createBenchControl({ useNative: true, engine: () => mkPool([{ index: 0, key: 'k0', name: 'GPU Z', enabled: true, state: 'ready' }]), smoother: other, getCfg: () => s.cfg }).seedFromSaved();
  assert.equal(other.step({ 0: { tempC: 80, running: true } })[0], 94, 'not seeded: drops from 100');
});

test('cancel (the button, quitting, restarting) answers the run\'s end; with no run it does nothing', async () => {
  const s = setup();
  assert.equal(s.c.cancel('the app is quitting'), null);
  s.c.start();
  const d = await s.c.cancel('the app is quitting');
  assert.deepEqual([d.cancelled, d.reason], [true, 'the app is quitting']);
  await tick();
  assert.equal(s.c.running(), false);
  assert.equal(s.c.state().stopped, 'the app is quitting');
});
