// The claim file in the page (desktop app): while a signed claim is in progress, the "Manage backup and drill" section
// offers "Save claim file…" (the main process asks where and writes it, electron/claim-file.js) and a QR code of the signed
// standard transaction, shown only after a click and hidden again after a minute. The page never builds the file and never
// writes to the claim status line: no transaction hex goes anywhere but the QR image's source. No URLs.
import { encodeQr, qrSvg } from "./qr.js";

export const QR_TOO_LARGE = "Too large for a QR code: use Save claim file…";
const clean = (e) => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
// an active claim with a signed transaction (the file and the QR need no key, so a sealed record that cannot be opened counts too)
const signedOf = (list) => (Array.isArray(list) ? list : []).filter((r) => r && r.state === "signed" && r.signed);

export const initClaimFilePanel = ({
  api = globalThis.window && globalThis.window.puzzleboxClaims, doc = globalThis.document, qr = { encodeQr, qrSvg },
  setTimeoutFn = (...a) => setTimeout(...a), clearTimeoutFn = (...a) => clearTimeout(...a), hideAfterMs = 60000,
} = {}) => {
  const $ = (id) => (doc && doc.getElementById ? doc.getElementById(id) : null);
  const box = $("cfile");
  if (!api || typeof api.claimList !== "function" || typeof api.claimSaveFile !== "function" || !box) return { refresh: async () => null };
  const msg = (t) => { const m = $("cfile-msg"); if (m) m.textContent = t; };
  let claimId = null, timer = null, openedFor = null, qrTxid = null;

  const hideQr = () => {
    if (timer !== null) { clearTimeoutFn(timer); timer = null; }
    const img = $("cfile-qr"), btn = $("cfile-qr-btn");
    if (img) { img.hidden = true; img.removeAttribute ? img.removeAttribute("src") : (img.src = ""); }
    if (btn) btn.textContent = "Show QR";
    qrTxid = null;
  };

  const refresh = async () => {
    let list;
    try { list = await api.claimList(); } catch { return null; }
    const claims = signedOf(list);
    const c = claims.length ? claims[claims.length - 1] : null;   // the newest
    // the QR goes when the claim ends or is rebuilt: it would show a transaction that is no longer the stored one
    if (!c || c.id !== claimId || (qrTxid !== null && c.signed.txid !== qrTxid)) hideQr();
    claimId = c ? c.id : null;
    box.hidden = !c;
    if (!c) { msg(""); openedFor = null; return null; }
    if (openedFor !== c.id) {   // a signed claim appeared: the section opens once, so the file is found
      openedFor = c.id;
      const manage = $("claim-manage");
      if (manage) { manage.hidden = false; manage.open = true; }
    }
    return c.id;
  };

  $("cfile-save")?.addEventListener("click", async () => {
    msg("");
    if (!claimId) return;
    try {
      const r = await api.claimSaveFile(claimId);
      if (r && typeof r.savedTo === "string") msg(`Saved to ${r.savedTo}`);
    } catch (e) { msg(`Not saved: ${clean(e)}`); }
  });

  $("cfile-qr-btn")?.addEventListener("click", async () => {
    const img = $("cfile-qr");
    if (!img) return;
    if (!img.hidden) { hideQr(); return; }
    msg("");
    const id = claimId;
    let c = null;
    try { c = signedOf(await api.claimList()).find((r) => r.id === id) || null; } catch { /* below */ }
    if (!c) { msg("There is no signed claim to show."); await refresh(); return; }
    const matrix = qr.encodeQr(c.signed.standardHex);
    if (!matrix) { msg(QR_TOO_LARGE); return; }
    img.src = "data:image/svg+xml," + encodeURIComponent(qr.qrSvg(matrix));
    img.hidden = false; qrTxid = c.signed.txid;
    const btn = $("cfile-qr-btn"); if (btn) btn.textContent = "Hide QR";
    if (timer !== null) clearTimeoutFn(timer);
    timer = setTimeoutFn(hideQr, hideAfterMs);
  });

  return { refresh };
};
