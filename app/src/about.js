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
