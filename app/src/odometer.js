// Mechanical counter for the keys checked on the chosen puzzle (all sessions on this computer).
// Each wheel is a 0-9 strip that slides to its digit, so the motion only ever shows the count changing.
// Leading wheels read 0 like a real odometer and are dimmed; the wheel count grows if the number outgrows them.

const DIGITS = "0123456789";

const makeWheel = (doc) => {
  const w = doc.createElement("span");
  w.className = "odo-w";
  const strip = doc.createElement("span");
  strip.className = "odo-strip";
  for (const d of DIGITS) { const s = doc.createElement("span"); s.textContent = d; strip.appendChild(s); }
  w.appendChild(strip);
  return w;
};

export const createOdometer = (el, { minDigits = 13, label = (s) => s } = {}) => {
  if (!el) return { set() {} };
  const doc = el.ownerDocument;
  let wheels = [];
  const build = (n) => {
    el.textContent = "";
    wheels = [];
    // Groups of three from the right, like the thousands on a counter.
    for (let i = 0; i < n; i++) {
      const fromRight = n - i;
      const w = makeWheel(doc);
      if (i > 0 && fromRight % 3 === 0) w.classList.add("odo-gap");
      el.appendChild(w);
      wheels.push(w);
    }
  };
  build(minDigits);
  let last = null;
  return {
    set(value) {
      let s;
      try { s = BigInt(value).toString(); } catch { s = "0"; }
      if (s === last) return;
      last = s;
      if (s.length > wheels.length) build(s.length);
      const padded = s.padStart(wheels.length, "0");
      const lead = wheels.length - s.length;   // padding zeros, dimmed (a lone "0" is the number itself)
      wheels.forEach((w, i) => {
        w.style.setProperty("--d", padded[i]);
        w.classList.toggle("odo-lead", i < lead);
      });
      const parent = el.closest("[role='img']");
      if (parent) parent.setAttribute("aria-label", label(BigInt(s).toLocaleString()));
    },
  };
};
