// BTC Puzzle Box site: underline the tab of the section being read, the Windows | Ubuntu switch, and the tip address in groups of four with a Copy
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

// ---- Install: a switch between the Windows and Ubuntu panels: Windows unless the visitor is on Linux (arrows move, as in the app)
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
  show(osTabs.find((t) => t.id === (/Linux|X11/i.test(ua) && !/Android/i.test(ua) ? "os-tab-linux" : "os-tab-windows")));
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

// ---- footer: visits to the GitHub repo, from site/views.json (GitHub's repo traffic, written daily by .github/workflows/traffic.yml, which keeps the total views and unique visitors per day). The + button shows the unique visitors, a sum of each day's uniques. Hidden if the file is missing
const visitors = document.getElementById("visitors");
const visitorCount = document.getElementById("visitor-count");
const uniqueCount = document.getElementById("unique-count");
const visitorsMore = document.getElementById("visitors-more");
const visitorsUnique = document.getElementById("visitors-unique");
if (visitors && visitorCount) {
  if (visitorsMore && visitorsUnique) visitorsMore.addEventListener("click", () => {
    const open = visitorsUnique.hidden;
    visitorsUnique.hidden = !open;
    visitorsMore.textContent = open ? "\u2212" : "+";
    visitorsMore.setAttribute("aria-expanded", String(open));
    visitorsMore.setAttribute("aria-label", open ? "Hide unique visitors" : "Show unique visitors");
  });
  fetch("views.json", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((d) => {
      const days = Object.values(d.days || {});
      const sum = (key) => days.reduce((total, day) => total + Number(day[key] || 0), 0);
      visitorCount.textContent = sum("count").toLocaleString("en-US");
      if (uniqueCount) uniqueCount.textContent = sum("uniques").toLocaleString("en-US");
      visitors.hidden = false;
    })
    .catch(() => {});
}

// ---- footer: how many times the GitHub repo was cloned, from site/clones.json (written daily by .github/workflows/traffic.yml, which keeps the unique cloners per day); hidden if the file is missing
const repoClones = document.getElementById("repo-clones");
const repoCloneCount = document.getElementById("repo-clone-count");
if (repoClones && repoCloneCount) {
  fetch("clones.json", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((d) => {
      const total = Object.values(d.days || {}).reduce((sum, n) => sum + Number(n), 0);
      repoCloneCount.textContent = total.toLocaleString("en-US");
      repoClones.hidden = false;
    })
    .catch(() => {});
}
