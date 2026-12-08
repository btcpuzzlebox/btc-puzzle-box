'use strict';
// electron/benchmark.js createBenchControl: the main process's side of Options > Benchmark (refusals, a search that
// starts mid-run, saving the result and seeding Smooth mode, cancel on quit).
const test = require('node:test');
const assert = require('node:assert');
const { createBenchControl, suggestTarget } = require('../electron/benchmark');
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

const finished = async (s, results = { 0: { name: 'GPU A', load: 62, coldRate: 3e8, sustainedRate: 2e8, settled: true } }) => {
  s.c.start(); s.runs[s.runs.length - 1].finish(results); await tick();
};
const dropTo = (sm) => sm.step({ 0: { tempC: 80, running: true } })[0];

test('a finished run is saved unapplied by GPU key and seeds nothing; state shows it', async () => {
  const s = setup();
  s.c.start();
  assert.equal(s.c.state().running, true);
  assert.equal(s.c.state().elapsedMs, 4000);
  s.runs[0].finish({ 0: { name: 'GPU A', load: 62, coldRate: 3e8, sustainedRate: 2e8, settled: true } });
  await tick();
  assert.deepEqual(s.cfg.bench, { at: 5000, target: 78, results: { k0: { name: 'GPU A', load: 62, coldRate: 3e8, sustainedRate: 2e8, settled: true } }, applied: false });
  assert.equal(s.saves(), 1);
  const st = s.c.state();
  assert.equal(st.running, false); assert.equal(st.stopped, null); assert.equal(st.at, 5000); assert.equal(st.results[0].load, 62);
  assert.equal(st.applied, false); assert.equal(st.suggestTarget, 78);
  assert.equal(dropTo(s.smoother), 94, 'not seeded: drops from 100');
});

test('apply seeds matching GPUs, saves benchSeed, marks the run applied; startup then seeds from it', async () => {
  const pool = mkPool([{ index: 0, key: 'k0', name: 'GPU A', enabled: true, state: 'ready' }, { index: 1, key: 'k1', name: 'GPU B', enabled: true, state: 'ready' }]);
  const s = setup({ pool });
  await finished(s, { 0: { name: 'GPU A', load: 62, settled: true }, 1: { name: 'GPU B', load: 50, settled: true } });
  pool.gpus[1].name = 'GPU C';   // changed card: skipped
  const before = s.saves();
  assert.equal(s.c.apply(), true);
  assert.equal(s.saves(), before + 1);
  assert.deepEqual(s.cfg.benchSeed, { k0: { name: 'GPU A', load: 62, target: 78 } });
  assert.equal(s.cfg.bench.applied, true); assert.equal(s.cfg.smoothTarget, 78);
  assert.equal(s.c.state().applied, true);
  assert.equal(dropTo(s.smoother), 56);
  assert.equal(s.smoother.step({ 1: { tempC: 80, running: true } })[1], 94);

  const fresh = createSmoother({ target: 78 });
  createBenchControl({ useNative: true, engine: () => mkPool(), smoother: fresh, getCfg: () => s.cfg }).seedFromSaved();
  assert.equal(dropTo(fresh), 56);
  const other = createSmoother({ target: 78 });
  createBenchControl({ useNative: true, engine: () => mkPool([{ index: 0, key: 'k0', name: 'GPU Z', enabled: true, state: 'ready' }]), smoother: other, getCfg: () => s.cfg }).seedFromSaved();
  assert.equal(dropTo(other), 94);
});

test('apply with a GPU that did not settle moves Smooth mode up one step; at the top it stays', async () => {
  const bad = { 0: { name: 'GPU A', load: 40, settled: false } };
  const s = setup();
  await finished(s, bad);
  assert.equal(s.c.state().suggestTarget, 80);
  s.c.apply();
  assert.equal(s.smoother.target(), 80); assert.equal(s.cfg.smoothTarget, 80);
  const top = setup({ smoother: createSmoother({ target: 85 }) });
  await finished(top, bad);
  top.c.apply();
  assert.equal(top.cfg.smoothTarget, 85);
  assert.equal(suggestTarget({ target: 78, results: bad }), 80);
  assert.equal(suggestTarget({ target: 85, results: bad }), 85);
  assert.equal(suggestTarget({ target: 78, results: { a: { settled: true } } }), 78);
  assert.equal(suggestTarget({ target: 0, results: bad }), null);
});

test('apply with Smooth mode Off now turns it back on at the run\'s target', async () => {
  const s = setup();
  await finished(s);
  s.smoother.setTarget(0);
  s.c.apply();
  assert.equal(s.smoother.target(), 78); assert.equal(s.cfg.smoothTarget, 78);
});

test('apply refuses: no run, already applied, no target, benchmark running, search running', async () => {
  const noPool = createBenchControl({ useNative: true, engine: () => null, smoother: createSmoother({ target: 78 }), getCfg: () => ({ bench: { at: 1, target: 78, results: {}, applied: false } }) });
  assert.throws(() => noPool.apply(), /not running/);
  const s = setup();
  assert.throws(() => s.c.apply(), /no benchmark/);
  await finished(s);
  s.pool.kind = 'search';
  assert.throws(() => s.c.apply(), /Stop the search/);
  s.pool.kind = null;
  s.c.apply();
  assert.throws(() => s.c.apply(), /already applied/);
  s.c.start();
  assert.throws(() => s.c.apply(), /running/);
  const n = setup({ smoother: createSmoother({ target: 0 }) });
  await finished(n);
  assert.throws(() => n.c.apply(), /off/);
});

test('seedFromSaved: benchSeed wins; an unapplied run seeds nothing; a run saved before Apply existed seeds and reads as applied', () => {
  const seeded = (cfg) => { const sm = createSmoother({ target: 78 }); createBenchControl({ useNative: true, engine: () => mkPool(), smoother: sm, getCfg: () => cfg }).seedFromSaved(); return dropTo(sm); };
  const run = (load, extra = {}) => ({ at: 1, target: 78, results: { k0: { name: 'GPU A', load } }, ...extra });
  assert.equal(seeded({ benchSeed: { k0: { name: 'GPU A', load: 62 } }, bench: run(40, { applied: false }) }), 56);
  assert.equal(seeded({ bench: run(40, { applied: false }) }), 94);
  assert.equal(seeded({ bench: run(70) }), 64);
  const old = setup(); old.cfg.bench = run(70);
  assert.equal(old.c.state().applied, true);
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

test('a new run keeps the applied loads until it is applied, also those of a run saved before Apply existed', async () => {
  const seeded = (cfg) => { const sm = createSmoother({ target: 78 }); createBenchControl({ useNative: true, engine: () => mkPool(), smoother: sm, getCfg: () => cfg }).seedFromSaved(); return dropTo(sm); };
  const s = setup();
  await finished(s);   // load 62
  s.c.apply();
  await finished(s, { 0: { name: 'GPU A', load: 40, settled: true } });
  assert.equal(s.cfg.bench.applied, false);
  assert.equal(seeded(s.cfg), 56, 'still the applied 62%');
  const old = setup(); old.cfg.bench = { at: 1, target: 78, results: { k0: { name: 'GPU A', load: 70 } } };
  await finished(old, { 0: { name: 'GPU A', load: 40, settled: true } });
  assert.deepEqual(old.cfg.benchSeed, { k0: { name: 'GPU A', load: 70, target: 78 } });
  assert.equal(seeded(old.cfg), 64);
});

test('seedFromSaved skips loads applied at another Smooth mode temperature', () => {
  const sm = createSmoother({ target: 78 });
  createBenchControl({ useNative: true, engine: () => mkPool(), smoother: sm, getCfg: () => ({ benchSeed: { k0: { name: 'GPU A', load: 62, target: 85 } } }) }).seedFromSaved();
  assert.equal(dropTo(sm), 94, 'not seeded: drops from 100');
});

test('state names the GPUs the table leaves out: switched off, not ready, or switched on since the run', async () => {
  const gpus = [
    { index: 0, key: 'k0', name: 'GPU A', enabled: true, state: 'ready' },
    { index: 1, key: 'vulkan-0', name: 'AMD iGPU', enabled: false, state: 'disabled' },
    { index: 2, key: 'k2', name: 'GPU C', enabled: true, state: 'failed' },
  ];
  const s = setup({ pool: mkPool(gpus) });
  assert.deepEqual(s.c.state().skipped, [{ name: 'AMD iGPU', why: 'off' }, { name: 'GPU C', why: 'not-ready' }], 'before any run');
  await finished(s);
  assert.deepEqual(s.c.state().skipped, [{ name: 'AMD iGPU', why: 'off' }, { name: 'GPU C', why: 'not-ready' }]);
  gpus[1].enabled = true; gpus[1].state = 'ready';
  assert.deepEqual(s.c.state().skipped, [{ name: 'AMD iGPU', why: 'new' }, { name: 'GPU C', why: 'not-ready' }]);
  assert.deepEqual(setup({ engine: () => null }).c.state().skipped, []);
});
