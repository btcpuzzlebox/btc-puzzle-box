'use strict';
// Benchmark (Options > Benchmark): how fast each GPU searches when it is cold, and how fast it can keep searching once it
// is warm, with Smooth mode holding it at its target temperature. Runs a separate worker per GPU on a search that
// cannot hit (hash160 of zeros), so nothing is counted in the search record and no key can turn up. All GPUs run at
// once, as they do in a real search: in a laptop they share the heat.
//
// It runs five minutes: a laptop GPU can take two to reach the target, and the last minute has to show where it settled.
// The answer, per GPU: coldRate (keys/s over seconds 10-40, at full load), sustainedRate and load (over the last
// minute, under Smooth mode), tempMax and tempEnd, and settled (the last minute stayed within 3 °C of the target, or cooler at full load).
// The run only reports. Its sustained loads reach Smooth mode when the user presses Apply (createBenchControl), so the
// next search starts at a load the GPU can keep; a GPU that did not settle also gets the next higher temperature.

const { createSmoother, TARGETS } = require('./smooth');

const BENCH_RANGE = { rangeStart: '400000000000000000', rangeEnd: '7fffffffffffffffff' };   // puzzle #71's range
const NO_TARGET = '0'.repeat(40);
const COLD = [10000, 40000];
const LAST = 60000;

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

// gpus: [{ index, name }]; makeEngine(index) -> a NativeEngine not yet started; readTemp(index) -> °C | null;
// abort() -> a reason to stop early (a search started) | null; onUpdate(status) after every step.
// Returns { cancel(), status(), done } where done resolves to { results, cancelled, reason }.
function runBenchmark({ gpus, makeEngine, readTemp, target, abort = () => null, onUpdate = () => {},
  durationMs = 300000, stepMs = 3000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const smoother = createSmoother({ target });
  const runs = gpus.map((g) => ({ g, e: makeEngine(g.index), rates: [], ticks: [], load: 100, rate: 0, temp: null }));
  let startedAt = null, timer = null, stopReason = null, finished = false;

  const status = () => ({
    running: !finished, startedAt, durationMs,
    gpus: runs.map((r) => ({ index: r.g.index, name: r.g.name, rate: r.rate, tempC: r.temp, load: r.load })),
  });

  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const finish = async () => {
    if (finished) return; finished = true;
    if (timer) clearTimer(timer);
    await Promise.all(runs.map((r) => r.e.shutdown().catch(() => {})));
    const results = {};
    if (!stopReason) {
      const end = now() - startedAt;
      for (const r of runs) {
        const last = r.ticks.filter((k) => k.t >= end - LAST);
        const temps = r.ticks.map((k) => k.temp).filter((t) => t !== null);
        const lastTemps = last.map((k) => k.temp).filter((t) => t !== null);
        results[r.g.index] = {
          name: r.g.name,
          coldRate: Math.round(mean(r.rates.filter((x) => x.t >= COLD[0] && x.t <= COLD[1]).map((x) => x.rate))),
          sustainedRate: Math.round(mean(r.rates.filter((x) => x.t >= end - LAST).map((x) => x.rate))),
          load: Math.round(mean(last.map((k) => k.load))) || 100,
          tempMax: temps.length ? Math.max(...temps) : null,
          tempEnd: lastTemps.length ? lastTemps[lastTemps.length - 1] : null,
          // within 3 °C of the target all last minute; a GPU that stays cooler at full load needed no easing, so it counts
          settled: !!target && lastTemps.length > 0 && lastTemps.every((t) => t <= target + 3)
            && (last.every((k) => k.load >= 100) || lastTemps.every((t) => t >= target - 3)),
        };
      }
    }
    onUpdate(status());
    resolveDone({ results, cancelled: !!stopReason, reason: stopReason });
  };

  const step = () => {
    timer = null;
    if (finished) return;
    const why = stopReason || abort();
    if (why) { stopReason = why; finish(); return; }
    const t = now() - startedAt;
    for (const r of runs) r.temp = readTemp(r.g.index);
    const caps = smoother.step(Object.fromEntries(runs.map((r) => [r.g.index, { tempC: r.temp, running: true }])));
    for (const r of runs) {
      const load = caps[r.g.index] || 100;
      if (load !== r.load) { r.load = load; r.e.setThrottle(load); }
      r.ticks.push({ t, temp: r.temp, load: r.load });
    }
    onUpdate(status());
    if (t >= durationMs) { finish(); return; }
    timer = setTimer(step, stepMs);
  };

  (async () => {
    try {
      for (const r of runs) {
        r.e.on('event', (m) => {
          if (m && m.ev === 'progress' && typeof m.rate === 'number' && startedAt !== null) { r.rate = m.rate; r.rates.push({ t: now() - startedAt, rate: m.rate }); }
        });
      }
      await Promise.all(runs.map((r) => r.e.start()));
      if (stopReason) { finish(); return; }
      startedAt = now();
      for (const r of runs) r.e.startSearch({ ...BENCH_RANGE, pkh: NO_TARGET, throttle: 100 });
      timer = setTimer(step, stepMs);
    } catch (e) {
      stopReason = `the GPU engine did not start: ${e.message}`;
      finish();
    }
  })();

  return {
    status,
    done,
    cancel(reason = 'cancelled') { if (finished) return; stopReason = reason; if (startedAt !== null) { if (timer) clearTimer(timer); finish(); } },
  };
}

// The loads Smooth mode starts at: cfg.benchSeed, { [GPU key]: { name, load, target } }, or a run saved before Apply
// existed (no `applied` field), which counted as applied. null: none.
function appliedLoads(cfg) {
  if (cfg.benchSeed) return cfg.benchSeed;
  const saved = cfg.bench;
  if (!saved || saved.applied === false || !saved.results) return null;
  return Object.fromEntries(Object.entries(saved.results).map(([k, r]) => [k, { name: r.name, load: r.load, target: saved.target }]));
}

// The Smooth mode temperature Apply suggests: the next higher one when a GPU in the run did not settle, else the run's own.
function suggestTarget(saved) {
  if (!saved || !saved.target) return null;
  const unsettled = Object.values(saved.results || {}).some((r) => !r.settled);
  const higher = TARGETS.find((t) => t > saved.target);
  return unsettled && higher ? higher : saved.target;
}

// The main process's side (Options > Benchmark): one run at a time, native engine only, never during a search or a
// prize claim; a search that starts meanwhile ends it. A finished run is kept in the config (cfg.bench: { at, target,
// results: { [GPU key]: ... }, applied: false }). It reaches Smooth mode only through apply(), which seeds each GPU with
// the run's load, keeps those loads as cfg.benchSeed (what startup seeds from) and marks the run applied. A run saved
// before Apply existed has no `applied` field and counts as applied. engine() -> the engine pool (or null); claimsBusy() -> bool;
// getCfg()/save() the config; refresh() after any change; run defaults to runBenchmark (a test passes its own options).
function createBenchControl({ useNative, engine, claimsBusy = () => false, smoother, getCfg, save = () => {}, refresh = () => {},
  log = () => {}, now = Date.now, run = runBenchmark, runOptions = {} }) {
  let bench = null, last = null;   // the run going now; how the last run of this session ended
  const tempOf = (i) => { const g = engine().gpuList().find((x) => x.index === i); return g && g.sensors && typeof g.sensors.tempC === 'number' ? g.sensors.tempC : null; };

  function start() {
    const pool = engine();
    if (!useNative || !pool) throw new Error('The benchmark needs the native engine.');
    if (bench) throw new Error('A benchmark is already running.');
    if (pool.kind) throw new Error('Stop the search first: the benchmark needs the GPUs to itself.');
    if (claimsBusy()) throw new Error('A prize claim is in progress: the benchmark waits until it is done.');
    const gpus = pool.gpuList().filter((g) => g.enabled && g.state === 'ready' && !g.cpu);   // the CPU has no temperature to ease against
    if (!gpus.length) throw new Error('No GPU is ready.');
    const byIndex = new Map(gpus.map((g) => [g.index, g]));
    const target = smoother.target();
    const b = bench = run({
      ...runOptions, gpus, target,
      makeEngine: (i) => pool.benchEngine(i),
      readTemp: tempOf,
      abort: () => (pool.kind ? 'a search started' : null),
    });
    b.done.then(({ results, cancelled, reason }) => {
      if (!cancelled) {
        const keyed = {};
        for (const [i, r] of Object.entries(results)) { const g = byIndex.get(Number(i)); if (g) keyed[g.key] = r; }
        const cfg = getCfg();
        // a run saved before Apply existed holds the applied loads itself: keep them before the new run replaces it
        if (!cfg.benchSeed) { const old = appliedLoads(cfg); if (old) cfg.benchSeed = old; }
        cfg.bench = { at: now(), target, results: keyed, applied: false }; save();
      } else log(`[PuzzleBox] benchmark stopped: ${reason}`);
      last = { cancelled, reason };
      bench = null; refresh();
    });
    refresh();
    return true;
  }

  // The GPUs the table leaves out, so the panel can say why: [{ name, why }], why = 'off' (switched off in the GPU panel,
  // as an integrated GPU is by default), 'not-ready' (starting or failed), or 'new' (ready now, but not in the saved run).
  // While a run goes, only the GPUs it is not running on.
  function skipped(s, saved) {
    const pool = engine();
    if (!pool) return [];
    const inRun = s ? new Set(s.gpus.map((g) => g.index)) : null;
    const out = [];
    for (const g of pool.gpuList()) {
      if (g.cpu) continue;
      if (inRun ? inRun.has(g.index) : (saved && saved.results && saved.results[g.key])) continue;
      const why = !g.enabled ? 'off' : g.state !== 'ready' ? 'not-ready' : saved && saved.results && !inRun ? 'new' : null;
      if (why) out.push({ name: g.name, why });
    }
    return out;
  }

  // Apply the saved run to Smooth mode: the suggested temperature, and each GPU (same key and name) at the load it kept
  function apply() {
    const pool = engine(), saved = getCfg().bench;
    if (bench) throw new Error('A benchmark is running: apply it when it is done.');
    if (!pool) throw new Error('The GPU engine is not running.');
    if (pool.kind) throw new Error('Stop the search first: Smooth mode changes once it is stopped.');
    if (!saved || !saved.results) throw new Error('There is no benchmark to apply.');
    if (saved.applied !== false) throw new Error('This benchmark is already applied.');
    if (!saved.target) throw new Error('That benchmark ran with Smooth mode off, so it found no load to apply.');
    const cfg = getCfg(), seed = {};
    cfg.smoothTarget = smoother.setTarget(suggestTarget(saved));
    for (const g of pool.gpuList()) {
      const r = saved.results[g.key];
      if (r && r.name === g.name) { smoother.seed(g.index, r.load); seed[g.key] = { name: r.name, load: r.load, target: cfg.smoothTarget }; }
    }
    cfg.benchSeed = seed;
    saved.applied = true;
    save(); refresh();
    return true;
  }

  return {
    start,
    apply,
    running: () => !!bench,
    // cancel the run going now (no-op without one); answers its done promise, or null
    cancel(reason) { if (!bench) return null; const b = bench; b.cancel(reason); return b.done; },
    state() {
      const s = bench ? bench.status() : null, saved = getCfg().bench;
      return {
        running: !!bench, elapsedMs: s && s.startedAt ? now() - s.startedAt : 0, durationMs: s ? s.durationMs : 0, live: s ? s.gpus : [],
        at: saved ? saved.at : null, target: saved ? saved.target : null,
        results: saved ? Object.values(saved.results || {}) : [],
        stopped: last && last.cancelled ? last.reason : null,
        applied: !!saved && saved.applied !== false, suggestTarget: suggestTarget(saved),
        skipped: skipped(s, saved),
      };
    },
    // at startup: each GPU starts Smooth mode at the load that was applied (same GPU key and name, and the same Smooth
    // mode temperature it was applied at: a load kept at 85 °C would overshoot at 70). A run not applied yet seeds nothing.
    seedFromSaved() {
      const pool = engine(), from = appliedLoads(getCfg());
      if (!pool || !from) return;
      for (const g of pool.gpuList()) {
        const r = from[g.key];
        if (r && r.name === g.name && (!r.target || r.target === smoother.target())) smoother.seed(g.index, r.load);
      }
    },
  };
}

module.exports = { runBenchmark, createBenchControl, suggestTarget, BENCH_RANGE, NO_TARGET };
