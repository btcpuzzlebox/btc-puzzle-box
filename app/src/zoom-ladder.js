// How much of a puzzle's range has been checked, drawn honestly. The share is tiny (a few billionths after days on one
// GPU), so one bar of the whole range would look empty, and a map of where the random chunks landed looks full. So:
// bars that each zoom into a slice of the one above, until the checked keys, laid end to end, fill most of a bar.
// Plain DOM, text via textContent only.

// keys checked and the range size (BigInt or numbers) -> [{ exp, fill }]: the bar is 1/10^exp of the range, fill = the
// keys' share of it. The last bar is the slice the keys fill 10-100% of; the bars between zoom by equal steps of at least
// 1,000x (so there are at most five bars, even a second into a search).
export const ladderRows = (keys, size) => {
  const f0 = Number(keys) / Number(size);
  if (!(f0 > 0) || !isFinite(f0)) return [{ exp: 0, fill: 0 }];
  const E = Math.max(0, -(Math.floor(Math.log10(f0)) + 1));   // the last bar is 1/10^E of the range
  if (E === 0) return [{ exp: 0, fill: Math.min(1, f0) }];
  const step = Math.max(3, Math.ceil(E / 4));
  const exps = [];
  for (let e = 0; e < E; e += step) exps.push(e);
  if (E - exps[exps.length - 1] < 2 && exps.length > 1) exps.pop();   // no near-duplicate of the last bar
  exps.push(E);
  return exps.map((e) => ({ exp: e, fill: Math.min(1, f0 * 10 ** e) }));
};

const pct = (f) => {
  const p = f * 100, d = Math.max(0, -Math.floor(Math.log10(p)) + 1);
  return `${d > 12 ? p.toExponential(1) : p.toFixed(Math.min(d, 12))}%`;
};
const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
// "Whole range", "1/1,000", ... "1/100,000,000"; deeper than that as a power of ten ("1/10¹²"), so it fits
export const rowLabel = (exp) => (exp === 0 ? "Whole range"
  : exp <= 8 ? `1/${(10n ** BigInt(exp)).toLocaleString("en-US")}` : `1/10${String(exp).split("").map((d) => SUP[+d]).join("")}`);
export const rowValue = (fill, total) => (fill > 0 ? pct(fill) : total === 1 ? "none yet" : "0%");

// Render into `root` (a container element). Rebuilt only when the number of rows changes; otherwise updated in place.
export const renderLadder = (root, keys, size) => {
  if (!root) return;
  const rows = ladderRows(keys, size), doc = root.ownerDocument;
  if (root.childElementCount !== rows.length) {
    root.replaceChildren(...rows.map(() => {
      const row = doc.createElement("div"); row.className = "zl-row";
      const label = doc.createElement("span"); label.className = "zl-label";
      const bar = doc.createElement("span"); bar.className = "zl-bar";
      const fill = doc.createElement("span"); fill.className = "zl-fill"; bar.append(fill);
      const val = doc.createElement("span"); val.className = "zl-val";
      row.append(label, bar, val);
      return row;
    }));
  }
  rows.forEach((r, i) => {
    const row = root.children[i];
    row.children[0].textContent = rowLabel(r.exp);
    const f = row.children[1].firstElementChild;
    f.style.width = `${Math.min(1, r.fill) * 100}%`;
    f.classList.toggle("zl-speck", r.fill > 0 && r.fill < 0.004);   // too thin to see: a marker, so "something" shows
    row.children[2].textContent = rowValue(r.fill, rows.length);
    row.classList.toggle("zl-last", i === rows.length - 1);
  });
  const last = rows[rows.length - 1];
  root.setAttribute("aria-label", last.fill > 0
    ? `Checked so far: ${pct(rows[0].fill)} of the whole range, as much as ${pct(last.fill)} of a ${rowLabel(last.exp)} slice of it`
    : "Nothing checked yet");
};
