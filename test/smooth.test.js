'use strict';
// electron/smooth.js (Smooth mode: hold a GPU near a temperature by easing its load) and electron/benchmark.js.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createSmoother, MIN_LOAD, WAIT_STEPS, RAISE_WAIT } = require('../electron/smooth');
const { runBenchmark, NO_TARGET } = require('../electron/benchmark');

test('too hot: the load drops at once, more the hotter; near the target it holds; cooler, it creeps back up to no cap', () => {
  const s = createSmoother({ target: 78 });
  const at = (t, running = true) => s.step({ 0: { tempC: t, running } })[0];
  const pass = (n, t) => { for (let i = 0; i < n; i++) at(t); };
  assert.equal(at(70), null, 'cool and at full load: no cap');
  assert.equal(at(79), 97, '1 °C over: the smallest drop (3)');
  pass(WAIT_STEPS, 78);   // the wait runs out at the target too
  assert.equal(at(83), 82, '5 °C over: 15');
  pass(WAIT_STEPS, 77);
  assert.equal(at(77), 82, 'within 2 °C under: holds');
  assert.equal(at(76), 82);
  assert.equal(at(75), 84, '3 °C under: +2');
  pass(RAISE_WAIT, 60);
  assert.equal(at(60), 88, 'far under: +4');
  pass(40, 60);
  assert.equal(at(60), null, 'back at full load: no cap');
});

test('after a move it waits for the temperature to answer: long after a drop, short after a rise', () => {
  assert.deepEqual([WAIT_STEPS, RAISE_WAIT], [8, 2]);
  const s = createSmoother({ target: 78 });
  const at = (t) => s.step({ 0: { tempC: t, running: true } })[0];
  assert.equal(at(80), 94, 'first drop: 6');
  for (let i = 0; i < WAIT_STEPS; i++) assert.equal(at(81), 94, 'still hot, waiting');
  assert.equal(at(79), 91, 'the wait is over: the next drop');
  // the RTX 4050 runs that prompted this: about 80 °C for 30 s took the load from 97 to 63 (no wait) and 88 to 58
  // (9 s wait); now a minute at 80 °C costs 18 points at most
  const r = createSmoother({ target: 78 });
  let d; for (let i = 0; i < 20; i++) d = r.step({ 0: { tempC: 80, running: true } })[0];
  assert.ok(d >= 82, `after 60 s at 80 °C: ${d}%`);
  // a GPU that cools well under during the wait comes back up, but only once that wait is over
  const c = createSmoother({ target: 78 });
  c.step({ 0: { tempC: 80, running: true } });
  for (let i = 0; i < WAIT_STEPS; i++) assert.equal(c.step({ 0: { tempC: 74, running: true } })[0], 94);
  assert.equal(c.step({ 0: { tempC: 74, running: true } })[0], 96);
  assert.equal(c.step({ 0: { tempC: 74, running: true } })[0], 96, 'a short wait after a rise');
});

test('the load never goes under the floor; a GPU without a reading or not searching keeps its load', () => {
  const s = createSmoother({ target: 70 });
  for (let i = 0; i < 80; i++) s.step({ 0: { tempC: 95, running: true } });
  assert.equal(s.step({ 0: { tempC: 95, running: true } })[0], MIN_LOAD);
  assert.equal(s.step({ 0: { tempC: null, running: true } })[0], MIN_LOAD, 'no reading: kept');
  assert.equal(s.step({ 0: { tempC: 40, running: false } })[0], MIN_LOAD, 'not searching: kept, so a held GPU restarts gently');
});

test('off (0) never caps and forgets the loads; an unknown target falls back to 78; seed starts a GPU lower', () => {
  const s = createSmoother({ target: 0 });
  assert.equal(s.step({ 0: { tempC: 99, running: true } })[0], null);
  assert.equal(s.setTarget(77), 78);
  s.seed(1, 64);
  assert.equal(s.step({ 1: { tempC: 77, running: true } })[1], 64, 'seeded, and holding near the target');
  s.seed(2, 5);
  assert.equal(s.step({ 2: { tempC: 70, running: false } })[2], MIN_LOAD, 'a seed is kept above the floor');
});

// a fake worker and a clock the test moves by hand
class FakeEngine extends EventEmitter {
  constructor() { super(); this.calls = []; this.down = false; }
  start() { return Promise.resolve({ ev: 'ready' }); }
  startSearch(p) { this.calls.push(['start', p]); }
  setThrottle(n) { this.calls.push(['throttle', n]); }
  shutdown() { this.down = true; return Promise.resolve(); }
}
const clockRig = () => {
  let t = 0, pending = null;
  return {
    now: () => t,
    setTimer: (fn, ms) => { pending = { fn, at: t + ms }; return pending; },
    clearTimer: (h) => { if (pending === h) pending = null; },
    async advance(ms, each = () => {}) {
      const end = t + ms;
      while (pending && pending.at <= end) { t = pending.at; each(t); const p = pending; pending = null; p.fn(); await new Promise((r) => setImmediate(r)); }
      t = end;
    },
  };
};

test('benchmark: cold and sustained speed, the load Smooth mode settled on, temperatures; a search that cannot hit', async () => {
  const c = clockRig();
  const e = new FakeEngine();
  let temp = 60;
  const b = runBenchmark({ gpus: [{ index: 0, name: 'GPU A' }], makeEngine: () => e, readTemp: () => temp, target: 78,
    durationMs: 120000, stepMs: 3000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  await new Promise((r) => setImmediate(r));
  assert.equal(e.calls[0][0], 'start'); assert.equal(e.calls[0][1].pkh, NO_TARGET); assert.equal(e.calls[0][1].throttle, 100);
  // warms up to 84 °C by 40 s, then sits at the target: speed follows the load
  await c.advance(120000, (t) => {
    temp = t < 40000 ? 60 + t / 2000 : 78;
    const load = (e.calls.filter((x) => x[0] === 'throttle').at(-1) || [0, 100])[1];
    e.emit('event', { ev: 'progress', rate: 3e8 * load / 100 });
  });
  const { results, cancelled } = await b.done;
  assert.equal(cancelled, false);
  const r = results[0];
  assert.equal(r.name, 'GPU A');
  assert.ok(r.coldRate >= 2.9e8, `cold ${r.coldRate}`);
  assert.ok(r.sustainedRate < r.coldRate && r.sustainedRate > 1e8, `sustained ${r.sustainedRate}`);
  assert.ok(r.load < 100 && r.load >= MIN_LOAD, `load ${r.load}`);
  assert.ok(r.tempMax >= 79, `peak ${r.tempMax}`);
  assert.equal(r.tempEnd, 78); assert.equal(r.settled, true);
  assert.equal(e.down, true, 'the worker is shut down');
  assert.equal(b.status().running, false);
});

test('benchmark: not settled when the load overshoots and the GPU ends well under the target; settled when cool at full load', async () => {
  const run = async (tempAt) => {
    const c = clockRig(), e = new FakeEngine();
    let temp = 60;
    const b = runBenchmark({ gpus: [{ index: 0, name: 'GPU A' }], makeEngine: () => e, readTemp: () => temp, target: 78,
      durationMs: 120000, stepMs: 3000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
    await new Promise((r) => setImmediate(r));
    await c.advance(120000, (t) => { temp = tempAt(t); e.emit('event', { ev: 'progress', rate: 1e8 }); });
    return (await b.done).results[0];
  };
  const swung = await run((t) => (t < 57000 ? 84 : 71));   // eased hard while hot, then far too cool
  assert.equal(swung.settled, false);
  const cool = await run(() => 65);
  assert.deepEqual([cool.settled, cool.load], [true, 100]);
});

test('benchmark: a search that starts meanwhile ends it, with no results', async () => {
  const c = clockRig();
  const e = new FakeEngine();
  let searching = false;
  const b = runBenchmark({ gpus: [{ index: 0, name: 'GPU A' }], makeEngine: () => e, readTemp: () => 70, target: 78,
    abort: () => (searching ? 'a search started' : null), now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  await new Promise((r) => setImmediate(r));
  await c.advance(9000);
  searching = true;
  await c.advance(3000);
  const d = await b.done;
  assert.deepEqual([d.cancelled, d.reason, d.results], [true, 'a search started', {}]);
  assert.equal(e.down, true);
});

test('benchmark: cancel before the workers are ready still shuts them down', async () => {
  const e = new FakeEngine();
  let ready; e.start = () => new Promise((r) => { ready = r; });
  const b = runBenchmark({ gpus: [{ index: 0, name: 'GPU A' }], makeEngine: () => e, readTemp: () => 70, target: 78 });
  b.cancel('the app is quitting');
  ready({ ev: 'ready' });
  const d = await b.done;
  assert.deepEqual([d.cancelled, d.reason], [true, 'the app is quitting']);
  assert.equal(e.down, true);
  assert.equal(e.calls.length, 0, 'no search was started');
});
