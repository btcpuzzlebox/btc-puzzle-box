'use strict';
// Battery and heat guard (Options > While searching): which GPUs should hold off searching right now, and why.
// Pure: given the power source, each GPU's temperature and the two settings, decide() answers
// { [gpu index]: 'battery' | 'heat' | null }. The engine pool (EnginePool.setHolds) stops a held GPU's work and starts
// it again when the hold lifts, so the search itself goes on and nothing is lost.
//
//   Pause on battery: every GPU holds while the computer runs on battery; on by default, can be switched off.
//   Temperature limit: a GPU at or above the limit holds until it is COOL_GAP °C cooler, so it does not flick on and
//   off at the limit; 75/80/85/90 °C, or 0 for off.
// Without a temperature reading (no nvidia-smi for an NVIDIA GPU, no amdgpu sensor for another) a GPU is never held for heat.

const TEMP_LIMITS = [75, 80, 85, 90];   // and 0: off
const COOL_GAP = 10;
const DEFAULT_LIMIT = 85;

const validLimit = (v) => (v === 0 || TEMP_LIMITS.includes(v) ? v : DEFAULT_LIMIT);

function createPowerGuard({ pauseOnBattery = true, tempLimit = DEFAULT_LIMIT } = {}) {
  let settings = { pauseOnBattery: pauseOnBattery !== false, tempLimit: validLimit(tempLimit) };
  const hot = new Set();   // GPUs held for heat, until they are COOL_GAP °C below the limit

  return {
    settings: () => ({ ...settings }),
    configure(change = {}) {
      if ('pauseOnBattery' in change) settings.pauseOnBattery = change.pauseOnBattery === true;
      if ('tempLimit' in change) { settings.tempLimit = validLimit(change.tempLimit); hot.clear(); }   // a new limit: judge afresh
      return { ...settings };
    },
    // temps: { [gpu index]: °C or null }
    decide({ onBattery = false, temps = {} } = {}) {
      const out = {};
      const limit = settings.tempLimit;
      for (const [k, t] of Object.entries(temps)) {
        const i = Number(k);
        if (!limit || typeof t !== 'number' || !Number.isFinite(t)) hot.delete(i);
        else if (t >= limit) hot.add(i);
        else if (t <= limit - COOL_GAP) hot.delete(i);
        out[i] = settings.pauseOnBattery && onBattery ? 'battery' : hot.has(i) ? 'heat' : null;
      }
      return out;
    },
  };
}

module.exports = { createPowerGuard, TEMP_LIMITS, COOL_GAP, DEFAULT_LIMIT };
