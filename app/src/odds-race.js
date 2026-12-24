// The odds race: the median time to find the key at a given speed, and the live "This device" rung among the
// reference GPUs. Display only; nothing here touches the search.

const $ = (id) => document.getElementById(id);

// Median time to find the key at the current rate, for the odds race ("~360K yrs", "~4 months", "~3 days").
// (The Live panel used to show it too, with "random sampling with replacement" spelled out; the odds section says it once.)
//
// ln(2), NOT one half. Half a full sweep is the median for a search that never revisits a key: a
// shuffle of all N keys scanned once, or a cyclic sweep from a random start. This search is
// neither. Every dispatch picks a fresh CSPRNG start and nothing is remembered between them, so it
// samples WITH REPLACEMENT forever, hits are geometric rather than uniform, and the median is
// N*ln(2). That is 1.386x longer than what this used to display, which made every ETA on the site
// optimistic in the one direction a project selling odds-honesty cannot afford.
//
// The label matters as much as the number. "random search" reads as a shuffle to anyone who knows
// the distinction, and a shuffle is exactly the search for which N/2 would have been right.
// Derivation, Monte Carlo and the objections that were checked: docs/eta-median-correction.md.
// Under a day: hours, minutes or seconds (only the practice puzzle and a million GPUs get this short).
export const shortTime = (sec) => {
  if (sec >= 3600) return `~${Math.round(sec / 3600)} h`;
  if (sec >= 60) return `~${Math.min(59, Math.round(sec / 60))} min`;
  return sec >= 1 ? `~${Math.min(59, Math.round(sec))} s` : "<1 s";
};

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
export const sup = (n) => String(n).split("").map((d) => SUP[+d]).join("");

// A year or more, written one way in every odds row: whole years, then K, M, B, T, then a power of ten. A figure that
// would round to 1,000 moves up a unit.
export const yearsText = (years) => {
  if (Math.round(years) < 1000) return `~${Math.round(years)} yrs`;
  let q = years / 1e3;
  for (const u of ["K", "M", "B", "T"]) {
    if (q < 999.5) return `~${q < 10 ? q.toFixed(1) : Math.round(q)}${u} yrs`;
    q /= 1e3;
  }
  let exp = Math.floor(Math.log10(years)), m = (years / 10 ** exp).toFixed(1);
  if (m === "10.0") { m = "1.0"; exp++; }
  return `~${m} × 10${sup(exp)} yrs`;
};

export const formatEtaLadder = (rangeBig, rate) => {
  if (!rate || rate <= 0) return "—";
  const medianSec = (Number(rangeBig) / rate) * Math.LN2;
  if (!isFinite(medianSec) || medianSec <= 0) return "—";
  const days = medianSec / 86400;
  if (days < 1)   return shortTime(medianSec);
  if (days < 60)  return `~${Math.round(days)} days`;
  const months = days / 30.44;
  if (months < 22) return `~${Math.round(months)} months`;
  return yearsText(days / 365.25);
};

// The live "This device" rung in the odds ladder (design handoff
// design_handoff_odds_ladder_live_rung). Created on the first search start,
// updated each dispatch, frozen grey on pause and stop, re-keyed and re-sorted among the
// static rungs by ETA. It is display only; nothing here touches the search.
export const liveRung = (() => {
  const raceEl = () => document.querySelector("#odds .race");
  // The static widths are ~log scale: about 10.2% of track per tenfold in years.
  const widthPct = (years) => 22 + (Math.log10(years) + 2.086) * 10.2;
  const compact = (r) =>
    r >= 1e9 ? (r / 1e9).toFixed(1) + "B" :
    r >= 1e6 ? (r / 1e6).toFixed(1) + "M" :
    r >= 1e3 ? (r / 1e3).toFixed(1) + "K" : String(Math.round(r));

  const ensure = () => {
    let row = $("race-live");
    if (!row) {
      const race = raceEl();
      if (!race) return null;
      row = document.createElement("div");
      row.className = "race-row race-live";
      row.id = "race-live";
      row.innerHTML =
        '<span class="race-label"><span class="race-live-name">This device</span>' +
        '<span class="race-live-sub" id="race-live-sub">—</span></span>' +
        '<div class="race-track"><div class="race-fill race-fill-live" id="race-live-fill"></div></div>' +
        '<span class="race-val" id="race-live-val">—</span>';
      race.appendChild(row);
      // One-shot: let race-in play once, then drop the class so a later re-sort
      // (which moves the node) cannot restart the entrance animation.
      row.classList.add("race-live-enter");
      setTimeout(() => row.classList.remove("race-live-enter"), 450);
    }
    return row;
  };

  // Recompute every rung's width from its data-years, normalised so the longest
  // of {live, 3070} is 100%, then place the live row by ETA (longest at the top).
  const rescale = (liveYears) => {
    const race = raceEl();
    if (!race) return;
    const fills = [...race.querySelectorAll(".race-fill")];
    const ws = fills.map((f) => {
      const y = parseFloat(f.dataset.years);
      return isFinite(y) && y > 0 ? widthPct(y) : 0;
    });
    // times far shorter than #71's would fall off the log scale: shift every bar so the shortest still shows
    const timed = ws.filter((w, i) => parseFloat(fills[i].dataset.years) > 0);
    const lift = Math.max(0, 12 - Math.min(12, ...timed));
    fills.forEach((f, i) => { if (parseFloat(f.dataset.years) > 0) ws[i] += lift; });
    const maxW = Math.max(0, ...ws);
    fills.forEach((f, i) => { f.style.width = (maxW > 0 ? ws[i] / maxW * 100 : 100).toFixed(1) + "%"; });
    const live = $("race-live");
    if (!live) return;
    // Target slot, with a 3% deadband: a device whose ETA is within 3% of a rung
    // (notably a ~3070 sitting on the reference row's own boundary) counts as tied
    // and keeps its current side, so 5-second rate wobble can't flip the order 4x/s.
    let before = null;
    for (const r of race.querySelectorAll(".race-row")) {
      if (r === live) continue;
      const y = parseFloat(r.querySelector(".race-fill")?.dataset.years);
      if (!isFinite(y)) continue;
      if (liveYears > y * 1.03) { before = r; break; }        // clearly slower → above r
      if (liveYears >= y * 0.97) {                             // tie → hold current side
        const liveAbove = (live.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        if (liveAbove) { before = r; break; }
      }                                                        // clearly faster → below r
    }
    // Move only when the slot truly changes: rescale() runs ~4x/s, and an
    // unconditional insert re-adds the node every frame.
    if (live.nextElementSibling !== before) {
      if (before) race.insertBefore(live, before); else race.appendChild(live);
    }
  };

  const update = ({ rate, rangeBig }) => {
    // Wait for a real rate before the row exists: creating it on the first (rate
    // null) dispatch would show a full-width unsorted bar for one frame.
    if (rate == null) return;
    const row = ensure();
    if (!row) return;
    row.classList.remove("is-paused");
    row.querySelector(".race-live-name").textContent = "This device";
    const gpuBrowser = $("m-gpu")?.textContent || "unknown";
    $("race-live-sub").textContent = `${gpuBrowser} · ${compact(rate)} keys/s`;
    $("race-live-val").textContent = formatEtaLadder(rangeBig, rate);
    const years = (Number(rangeBig) / rate * Math.LN2) / (86400 * 365.25);
    $("race-live-fill").dataset.years = String(years);
    rescale(years);
  };

  const resume = () => {
    const row = $("race-live");
    if (!row) return;
    row.classList.remove("is-paused");
    row.querySelector(".race-live-name").textContent = "This device";
    // The sub says so until the first speed report of the resumed search. The time stays: the next pause or Stop may
    // come before that report, and it keeps its last value.
    const gpuBrowser = $("m-gpu")?.textContent || "unknown";
    $("race-live-sub").textContent = `${gpuBrowser} · resuming…`;
  };

  // word: "paused" (the search waits and carries on by itself) or "stopped"
  const pause = (word = "paused") => {
    const row = $("race-live");
    if (!row) return;
    row.classList.add("is-paused");
    row.querySelector(".race-live-name").textContent = `This device · ${word}`;
    // Identity only: the running keys/s would read as still-live, and the checked
    // total is a long comma number that overflows the label column.
    $("race-live-sub").textContent = $("m-gpu")?.textContent || "unknown";
  };

  return { update, resume, pause, rescale: () => rescale(0) };
})();
