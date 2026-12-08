'use strict';
// Battery and heat guard (Options > While searching): which GPUs should hold off searching right now, and why.
// Pure: given the power source, each GPU's temperature, how long the computer has had no input, the time of day and the
// settings, decide() answers { [gpu index]: 'battery' | 'hours' | 'active' | 'heat' | null }. The engine pool (EnginePool.setHolds) stops a held GPU's work and starts
// it again when the hold lifts, so the search itself goes on and nothing is lost.
//
//   Pause on battery: every GPU holds while the computer runs on battery; on by default, can be switched off.
//   Temperature limit: a GPU at or above the limit holds until it is COOL_GAP °C cooler, so it does not flick on and
//   off at the limit; 75/80/85/90 °C, or 0 for off.
//   When to search: 'always' (the default), 'away': every GPU holds while someone uses the computer, and searches once
//   there has been no keyboard or mouse input for awayMinutes (2/5/15/30); 'hours': every GPU holds outside one daily
//   window, hoursFrom to hoursTo in minutes after midnight (local time), which may run past midnight (23:00 to 07:00).
// Without a temperature reading (no nvidia-smi for an NVIDIA GPU, no amdgpu sensor for another) a GPU is never held for heat.
// Without an idle reading (idleSeconds null) 'away' searches: an app that cannot tell must not hold the search forever.
// Before the first reading has come back (idlePending) 'away' holds: a search must not start on a computer in use only
// because the answer is still on its way.

const TEMP_LIMITS = [75, 80, 85, 90];   // and 0: off
const COOL_GAP = 10;
const DEFAULT_LIMIT = 85;
const SEARCH_WHEN = ['always', 'away', 'hours'];
const AWAY_MINUTES = [2, 5, 15, 30];
const DEFAULT_AWAY = 5;
const DEFAULT_HOURS = { from: 23 * 60, to: 7 * 60 };

const validLimit = (v) => (v === 0 || TEMP_LIMITS.includes(v) ? v : DEFAULT_LIMIT);
const validWhen = (v) => (SEARCH_WHEN.includes(v) ? v : 'always');
const validAway = (v) => (AWAY_MINUTES.includes(v) ? v : DEFAULT_AWAY);
const isMinute = (v) => Number.isInteger(v) && v >= 0 && v < 24 * 60;
// a window needs two different ends; anything else falls back to the default window
const validHours = (from, to) => (isMinute(from) && isMinute(to) && from !== to ? { from, to } : { ...DEFAULT_HOURS });
// is minute m of the day inside [from, to), a window that may run past midnight?
const inWindow = (m, from, to) => (from < to ? m >= from && m < to : m >= from || m < to);

function createPowerGuard({ pauseOnBattery = true, tempLimit = DEFAULT_LIMIT, searchWhen = 'always', awayMinutes = DEFAULT_AWAY,
  hoursFrom = DEFAULT_HOURS.from, hoursTo = DEFAULT_HOURS.to } = {}) {
  const h = validHours(hoursFrom, hoursTo);
  let settings = { pauseOnBattery: pauseOnBattery !== false, tempLimit: validLimit(tempLimit), searchWhen: validWhen(searchWhen),
    awayMinutes: validAway(awayMinutes), hoursFrom: h.from, hoursTo: h.to };
  const hot = new Set();   // GPUs held for heat, until they are COOL_GAP °C below the limit
  // the hold When to search puts on every GPU right now: 'hours' | 'active' | null
  const scheduleHold = ({ idleSeconds = null, idlePending = false, minuteOfDay = null } = {}) => {
    if (settings.searchWhen === 'away') {
      if (idlePending) return 'active';
      return typeof idleSeconds === 'number' && idleSeconds < settings.awayMinutes * 60 ? 'active' : null;
    }
    if (settings.searchWhen === 'hours') return isMinute(minuteOfDay) && !inWindow(minuteOfDay, settings.hoursFrom, settings.hoursTo) ? 'hours' : null;
    return null;
  };

  return {
    settings: () => ({ ...settings }),
    configure(change = {}) {
      if ('pauseOnBattery' in change) settings.pauseOnBattery = change.pauseOnBattery === true;
      if ('tempLimit' in change) { settings.tempLimit = validLimit(change.tempLimit); hot.clear(); }   // a new limit: judge afresh
      if ('searchWhen' in change) settings.searchWhen = validWhen(change.searchWhen);
      if ('awayMinutes' in change) settings.awayMinutes = validAway(change.awayMinutes);
      if ('hoursFrom' in change || 'hoursTo' in change) {
        const w = validHours('hoursFrom' in change ? change.hoursFrom : settings.hoursFrom, 'hoursTo' in change ? change.hoursTo : settings.hoursTo);
        settings.hoursFrom = w.from; settings.hoursTo = w.to;
      }
      return { ...settings };
    },
    scheduleHold,
    // temps: { [gpu index]: °C or null }; idleSeconds: seconds without keyboard or mouse input (null: unknown);
    // idlePending: no idle reading has come back yet;
    // minuteOfDay: local minutes after midnight
    decide({ onBattery = false, temps = {}, idleSeconds = null, idlePending = false, minuteOfDay = null } = {}) {
      const out = {};
      const limit = settings.tempLimit;
      const schedule = scheduleHold({ idleSeconds, idlePending, minuteOfDay });
      for (const [k, t] of Object.entries(temps)) {
        const i = Number(k);
        if (!limit || typeof t !== 'number' || !Number.isFinite(t)) hot.delete(i);
        else if (t >= limit) hot.add(i);
        else if (t <= limit - COOL_GAP) hot.delete(i);
        out[i] = settings.pauseOnBattery && onBattery ? 'battery' : schedule || (hot.has(i) ? 'heat' : null);
      }
      return out;
    },
  };
}

module.exports = { createPowerGuard, TEMP_LIMITS, COOL_GAP, DEFAULT_LIMIT, SEARCH_WHEN, AWAY_MINUTES, DEFAULT_AWAY, DEFAULT_HOURS };
