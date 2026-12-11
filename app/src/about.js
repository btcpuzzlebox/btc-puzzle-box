import { checkForUpdate, updateMessage } from "./update-check.js";
import { desktopFetch } from "./browser-mode.js";

// About tab: the tip address, set in groups of four so it can be checked against a wallet by eye, and a Copy button.
// The groups are inline spans with no spaces between them, so selecting the address by hand copies it whole too.

const addr = document.getElementById("tip-address");
const btn = document.getElementById("copy-tip-address");
if (addr) {
  const text = addr.textContent.trim();
  addr.dataset.address = text;
  addr.setAttribute("aria-label", `Bitcoin address ${text}`);
  // inline groups with a <wbr> between them: the line may break there, and a hand selection copies no space or newline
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
      try { navigator.clipboard.writeText(addr.dataset.address).then(() => done(true), () => done(false)); } catch { done(false); }
    });
  }
}

// The desktop app's version (electron/main.js serves it in /__install.json), with a link to its release notes and
// "Check for updates", which asks GitHub only when it is pressed (app/src/update-check.js). In a plain browser there is
// no install, so the row stays hidden.
(async () => {
  const row = document.getElementById("about-version");
  if (!row) return;
  try {
    const r = await desktopFetch("/__install.json", { cache: "no-store" });
    const v = r.ok ? (await r.json()).version : null;
    if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) return;
    document.getElementById("about-version-num").textContent = v;
    const notes = document.getElementById("about-version-notes");
    notes.href = `https://github.com/btcpuzzlebox/btc-puzzle-box/releases/tag/v${v}`;
    notes.textContent = `What's new in ${v}`;
    const btn = document.getElementById("about-update-check");
    const box = document.getElementById("about-update"), text = document.getElementById("about-update-text"), link = document.getElementById("about-update-link");
    btn.addEventListener("click", async () => {
      btn.disabled = true; btn.textContent = "Checking…";
      const r = await checkForUpdate({ current: v });
      text.textContent = updateMessage(r, v);
      link.hidden = r.state !== "newer";
      if (r.state === "newer") { link.href = r.url; link.textContent = `Download ${r.latest}`; }
      box.dataset.state = r.state; box.hidden = false;
      btn.disabled = false; btn.textContent = "Check again";
    });
    row.hidden = false;
  } catch { /* no version to show */ }
})();
