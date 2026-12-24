// Kangaroo panel (public-key puzzles): work done against the expected ~sqrt(w) jumps, stored distinguished points,
// speed, and an honest time estimate at the current speed. Values come from the main process's runner ('kstats').
import { bigSqrt } from "./kangaroo.js";
import { describeChance, DAY_S, YEAR_S } from "./coverage.js";
import { sup } from "./odds-race.js";

// The chance that the kangaroos have met. A collision search behaves like the birthday problem: the chance of no
// collision after W jumps falls like exp(-c*W^2) (a Rayleigh distribution). Its average is set to KANGAROO_MEAN x sqrt(w):
// simulations of this walk (the negation-map walk of app/src/kangaroo.js, with its DP-bit rule) needed 1.33x to 1.44x
// on 2^36..2^44 ranges with 128 to 4,096 kangaroos (120 to 600 runs each); 1.4 is the round figure. So
//   P(found within W) = 1 - exp(-pi*W^2 / (4*M^2*w)),   M = 1.4
// An approximation, said so on the page. From `done` jumps, the chance over `more` further jumps (nothing found yet) is
// 1 - exp(-pi*more*(2*done + more) / (4*M^2*w)), written so a tiny chance does not round to zero.
export const KANGAROO_MEAN = 1.4;
export const kangarooChance = (done, more, w) => {
  const d = Number(done), m = Number(more), n = Number(w);
  if (!(n > 0) || !(m > 0) || !(d >= 0)) return 0;
  return -Math.expm1(-(Math.PI * m * (2 * d + m)) / (4 * KANGAROO_MEAN * KANGAROO_MEAN * n));
};

const pow2 = (n) => `2${sup(n)}`;
const big = (n) => {
  const v = Number(n);
  for (const [d, w] of [[1e24, "septillion"], [1e21, "sextillion"], [1e18, "quintillion"], [1e15, "quadrillion"], [1e12, "trillion"], [1e9, "billion"], [1e6, "million"]]) {
    if (v >= d) return `${(v / d).toFixed(v / d < 10 ? 2 : 1)} ${w}`;
  }
  return Math.round(v).toLocaleString();
};
export const etaText = (seconds) => {
  if (!isFinite(seconds) || seconds <= 0) return "—";
  const years = seconds / 31557600;
  if (years >= 1e3) return `≈ ${big(years)} years`;
  if (years >= 1) return `≈ ${years.toFixed(years < 10 ? 1 : 0)} years`;
  const days = seconds / 86400;
  if (days >= 1) return `≈ ${days.toFixed(days < 10 ? 1 : 0)} days`;
  const h = seconds / 3600;
  return h >= 1 ? `≈ ${h.toFixed(1)} hours` : `≈ ${Math.max(1, Math.round(seconds / 60))} minutes`;
};
const pct = (f) => {
  if (!(f > 0)) return "0%";
  const p = f * 100, digits = Math.max(2, -Math.floor(Math.log10(p)) + 1);
  return `${digits > 20 ? p.toExponential(1) : p.toFixed(digits)}%`;   // "0.00000055%"
};

export const initKangarooPanel = ({ puzzle, rangeStart, rangeEnd, root = document.getElementById("kangaroo-panel") } = {}) => {
  if (!root) return null;
  root.hidden = false;
  const w = rangeEnd - rangeStart + 1n, expected = (14n * bigSqrt(w)) / 10n;   // KANGAROO_MEAN x sqrt(w), as kangaroo.js sizes it
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  set("kg-puzzle", `Puzzle ${puzzle}`);
  set("kg-expected", `${big(expected)} jumps (~${pow2(Math.round(Math.log2(Number(expected))))})`);
  set("kg-note", `The public key of puzzle ${puzzle} is known (it was revealed on chain), so instead of trying all ${pow2(puzzle - 1)} keys ` +
    `the kangaroo method needs about ${KANGAROO_MEAN} × √range ≈ ${pow2(Math.round(Math.log2(Number(expected))))} jumps on average. Distinguished points are kept on this computer, ` +
    `so the work adds up across sessions and GPUs. The chance of success grows with the square of the work done ` +
    `(≈ figures: a birthday-style model; the ${KANGAROO_MEAN} comes from simulations of this kangaroo).`);
  // still: paused or stopped. A held search reports its average over the last seconds, the pause included (worker.cu),
  // falling to 0: no speed is shown from it, and the time left and the day and year chances stay
  const update = (s, { still = false } = {}) => {
    if (!s) return;
    const all = BigInt(s.jumpsAll || "0"), frac = Number(all) / Number(expected);
    set("kg-done", `${big(all)} jumps · ${pct(frac)}`);
    set("kg-session", `${big(BigInt(s.jumpsSession || "0"))} jumps`);
    set("kg-rate", !still && s.rate > 0 ? `${(s.rate / 1e6).toFixed(0)} M jumps/s` : "—");
    set("kg-dps", `${Number(s.dps || 0).toLocaleString()} (dp ${s.dpBits})`);
    const remaining = Number(expected - (all < expected ? all : expected));
    set("kg-chance", `≈ ${describeChance(kangarooChance(0n, all, w)).oneIn}`);
    if (still) return;
    set("kg-eta", s.rate > 0 ? etaText(remaining / s.rate) : "—");
    if (s.rate > 0) {
      set("kg-day", `≈ ${describeChance(kangarooChance(all, s.rate * DAY_S, w)).oneIn}`);
      set("kg-year", `≈ ${describeChance(kangarooChance(all, s.rate * YEAR_S, w)).oneIn}`);
    }
  };
  return { update, expected };
};
