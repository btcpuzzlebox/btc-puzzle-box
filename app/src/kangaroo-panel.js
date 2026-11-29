// Kangaroo panel (public-key puzzles): work done against the expected ~2*sqrt(w) jumps, stored distinguished points,
// speed, and an honest time estimate at the current speed. Values come from the main process's runner ('kstats').
import { bigSqrt } from "./kangaroo.js";

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const pow2 = (n) => `2${String(n).split("").map((d) => SUP[+d]).join("")}`;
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
  const w = rangeEnd - rangeStart + 1n, expected = 2n * bigSqrt(w);
  const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  set("kg-puzzle", `PUZZLE ${puzzle}`);
  set("kg-expected", `${big(expected)} jumps (~${pow2(Math.round(Math.log2(Number(expected))))})`);
  set("kg-note", `The public key of puzzle ${puzzle} is known (it was revealed on chain), so instead of trying all ${pow2(puzzle - 1)} keys ` +
    `the kangaroo method needs about 2·√range ≈ ${pow2(Math.round(Math.log2(Number(expected))))} jumps. Distinguished points are kept on this computer, ` +
    `so the work adds up across sessions and GPUs. The chance of success grows with the square of the work done.`);
  const update = (s) => {
    if (!s) return;
    const all = BigInt(s.jumpsAll || "0"), frac = Number(all) / Number(expected);
    set("kg-done", `${big(all)} jumps · ${pct(frac)}`);
    set("kg-session", `${big(BigInt(s.jumpsSession || "0"))} jumps`);
    set("kg-rate", s.rate > 0 ? `${(s.rate / 1e6).toFixed(0)} M jumps/s` : "—");
    set("kg-dps", `${Number(s.dps || 0).toLocaleString()} (dp ${s.dpBits})`);
    const remaining = Number(expected - (all < expected ? all : expected));
    set("kg-eta", s.rate > 0 ? etaText(remaining / s.rate) : "—");
  };
  return { update, expected };
};
