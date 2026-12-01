// BTC Puzzle Box site: underline the tab of the section being read, the Ubuntu | Windows switch, and the tip address in groups of four with a Copy
// button (the same as the app's About tab, app/src/about.js).

// ---- the tab of the section in view
const tabs = [...document.querySelectorAll(".tabs a")];
const sections = tabs.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
const mark = (id) => { for (const a of tabs) a.setAttribute("aria-current", a.getAttribute("href") === `#${id}` ? "true" : "false"); };
const pick = () => {
  // the last section whose top has passed a line under the top bar; at the very bottom, the last one
  const line = 120;
  let cur = sections[0];
  for (const s of sections) if (s.getBoundingClientRect().top - line <= 0) cur = s;
  if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) cur = sections[sections.length - 1];
  mark(cur.id);
};
addEventListener("scroll", pick, { passive: true });
addEventListener("resize", pick);
pick();

// ---- Install: a switch between the Ubuntu and Windows panels, set to the visitor's system (arrows move, as in the app)
const sw = document.querySelector(".os-switch");
if (sw) {
  const osTabs = [...sw.querySelectorAll('[role="tab"]')];
  const show = (tab, focus) => {
    for (const t of osTabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
    }
    if (focus) tab.focus();
  };
  const ua = `${navigator.userAgentData?.platform || ""} ${navigator.userAgent}`;
  show(/Windows/i.test(ua) ? osTabs[1] : osTabs[0]);
  for (const t of osTabs) t.addEventListener("click", () => show(t));
  sw.addEventListener("keydown", (e) => {
    const i = osTabs.indexOf(document.activeElement);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: osTabs.length - 1 }[e.key];
    if (i < 0 || to === undefined) return;
    e.preventDefault();
    show(osTabs[(to + osTabs.length) % osTabs.length], true);
  });
  sw.hidden = false;
  document.documentElement.classList.add("js-os");
}

// ---- tip address: groups of four, copied whole
const addr = document.getElementById("tip-address");
const btn = document.getElementById("copy-tip-address");
if (addr) {
  const text = addr.textContent.trim();
  addr.dataset.address = text;
  addr.setAttribute("aria-label", `Bitcoin address ${text}`);
  addr.replaceChildren(...(text.match(/.{1,4}/g) || []).flatMap((g, i) => {
    const s = document.createElement("span");
    s.textContent = g;
    s.setAttribute("aria-hidden", "true");
    return i ? [document.createElement("wbr"), s] : [s];
  }));
  if (btn) {
    const label = btn.textContent;
    btn.addEventListener("click", () => {
      const done = (ok) => { btn.textContent = ok ? "Copied" : "Copy failed: select the address instead"; setTimeout(() => { btn.textContent = label; }, 1800); };
      try { navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); } catch { done(false); }
    });
  }
}
