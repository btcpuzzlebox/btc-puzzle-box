'use strict';
// Smooth mode (Options > While searching): hold each GPU near a target temperature by easing its load, so it can search
// for hours or days without heating up to the limit, pausing, cooling down and heating up again. Pure: step() is
// called every few seconds with each running GPU's temperature and answers the load cap for it, { [gpu index]: 1..100 |
// null } (null: no cap). The engine pool applies the cap under the GPU's own load setting (EnginePool.setSmooth). The
// temperature limit (power-guard.js) stays the hard stop above this.
//
//   too hot: the load drops at once, more the hotter it is; then it waits WAIT_STEPS readings (about 24 s) before it
//     moves again, because the temperature takes that long to answer. Without the wait the drops pile up while the GPU
//     is still hot, and it ends far under the target (seen on an RTX 4050: 100% to 63% in 40 s, 81 °C down to 72 °C;
//     with a 9 s wait it still swung between 58% and 78%).
//   within SETTLE °C under the target: the load holds, so it does not hunt up and down every step
//   cooler than that: the load creeps back up a little, then waits RAISE_WAIT readings (about 6 s)
// A GPU without a temperature reading, or not searching, keeps the load it had: nothing to judge it by.

const TARGETS = [70, 75, 78, 80, 85];   // and 0: off
const DEFAULT_TARGET = 78;
const MIN_LOAD = 20;   // below this a GPU barely searches: the temperature limit's pause is the honest answer then
const SETTLE = 2;
const WAIT_STEPS = 8;   // readings to wait after a drop before the load moves again (3 s each)
const RAISE_WAIT = 2;   // and after a rise

const validTarget = (v) => (v === 0 || TARGETS.includes(v) ? v : DEFAULT_TARGET);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function createSmoother({ target = DEFAULT_TARGET } = {}) {
  let tgt = validTarget(target);
  const load = new Map();   // gpu index -> current cap, 1..100
  const wait = new Map();   // gpu index -> readings left before another drop

  return {
    target: () => tgt,
    setTarget(v) { tgt = validTarget(v); if (!tgt) { load.clear(); wait.clear(); } return tgt; },
    // a starting load for a GPU (the benchmark's sustained load), so a new search does not overshoot first
    seed(index, value) { if (Number.isInteger(value)) load.set(Number(index), clamp(value, MIN_LOAD, 100)); },
    // gpus: { [index]: { tempC: number | null, running: bool } }
    step(gpus = {}) {
      const out = {};
      for (const [k, g] of Object.entries(gpus)) {
        const i = Number(k);
        if (!tgt) { out[i] = null; continue; }
        let d = load.has(i) ? load.get(i) : 100;
        const t = g && typeof g.tempC === 'number' && Number.isFinite(g.tempC) ? g.tempC : null;
        if (t !== null && g.running) {
          const over = t - tgt, w = wait.get(i) || 0;
          if (w > 0) wait.set(i, w - 1);
          if (over > 0) { if (!w && d > MIN_LOAD) { d -= clamp(Math.round(over * 3), 3, 15); wait.set(i, WAIT_STEPS); } }
          else if (over < -SETTLE && !w && d < 100) { d += over < -6 ? 4 : 2; wait.set(i, RAISE_WAIT); }
          d = clamp(d, MIN_LOAD, 100);
          load.set(i, d);
        }
        out[i] = d >= 100 ? null : d;
      }
      return out;
    },
  };
}

module.exports = { createSmoother, TARGETS, DEFAULT_TARGET, MIN_LOAD, WAIT_STEPS, RAISE_WAIT };
