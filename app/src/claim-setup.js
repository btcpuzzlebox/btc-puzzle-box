// This install's claim key and the backup copy of a claim (desktop app). The app makes the key on first start and serves
// its PUBLIC part (GET /__install.json); the page sets it as the backup copy's recipient, shows a one-time setup note with
// where the private part is (to be backed up offline), and lets the user switch the backup copy off and on.
// Outside the app (no /__install.json) there is no key, so no backup copy.
// The key file itself needs a copy somewhere else: if it is lost, no backup copy can ever be opened. "Save a copy…" (desktop
// app, electron/claim-key-backup.js) writes one and the app records it; until then, or until the user says they made one
// themselves, the note stays, and starting a search brings it back to their attention (remind()).
import { setClaimRecipient } from "./claim-relay.js";
import { desktopFetch } from "./browser-mode.js";
import { applyLine } from "./ready-check.js";

export const BACKUP_KEY = "puzzlebox.claimBackup";        // "off" = no backup copy
export const ACK_KEY = "puzzlebox.claimKeyAcked";         // the npub whose file the user said they saved

const short = (npub) => `${npub.slice(0, 12)}…${npub.slice(-6)}`;

const day = (iso) => String(iso).slice(0, 10);

// ready: the Ready check (ready-check.js) the two claim key lines are reported through; without it they are written here.
export const initClaimSetup = async ({ storage = window.localStorage, fetchFn = (...a) => desktopFetch(...a), ready = null, bridge = globalThis.window && (window.puzzleboxNative || window.puzzleboxClaimKey) } = {}) => {
  let info = {};
  try { const r = await fetchFn("/__install.json", { cache: "no-store" }); if (r.ok) info = await r.json(); } catch { info = {}; }
  const npub = typeof info.claimNpub === "string" ? info.claimNpub : null;
  let copy = info.claimKeyCopy && info.claimKeyCopy.npub === npub ? info.claimKeyCopy : null;   // recorded by the app
  const canSave = !!(bridge && typeof bridge.saveClaimKey === "function");
  const get = (k) => { try { return storage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { v === null ? storage.removeItem(k) : storage.setItem(k, v); } catch { /* not remembered */ } };
  const $ = (id) => document.getElementById(id);
  const lines = ready || { set: (id, line) => applyLine($(id), line) };

  const apply = () => {
    const off = get(BACKUP_KEY) === "off";
    const active = setClaimRecipient(off ? null : npub);
    if (!$("ckey")) return active;
    $("ckey").hidden = false;
    $("ckey-status").textContent = !npub ? "off (this install has no claim key)" : off ? "off" : `on, encrypted to your claim key ${short(npub)}`;
    // the check lines under "Where the prize goes", and the Manage section that holds the controls (app only: a key)
    lines.set("ckey-check", !npub ? { hidden: true }
      : off ? { state: "cc-warn", text: "Backup copy off: turn it on under Manage backup and drill" }
        : { state: "cc-ok", text: "Backup copy on, encrypted to your claim key" });
    lines.set("ready-keycopy", !npub ? { hidden: true }
      : copy ? { state: "cc-ok", text: `Claim key copy saved on ${day(copy.at)}` }
        : get(ACK_KEY) === npub ? { state: "cc-ok", text: "Claim key: you said you copied it" }
          : { state: "cc-warn", text: "Claim key copy not saved yet" });
    if (npub) { if ($("claim-checks")) $("claim-checks").hidden = false; if ($("claim-manage")) $("claim-manage").hidden = false; }
    $("ckey-toggle").hidden = !npub;
    $("ckey-toggle").textContent = off ? "Turn on" : "Turn off";
    const safe = !!copy || get(ACK_KEY) === npub;
    $("ckey-setup").hidden = !npub || off || safe;
    if (info.claimKeyFile) $("ckey-file").textContent = info.claimKeyFile;
    // How the key is kept, said plainly next to where it is (Linux: the keyring, or the 0600 file when there is none)
    const store = info.claimKeyStorage;
    if ($("ckey-storage")) {
      $("ckey-storage").hidden = !store || store === "windows";
      $("ckey-storage").textContent = store === "keyring" ? "Kept sealed with your login keyring." : "Kept as a 0600 file (no keyring found).";
    }
    // Sealed (Windows account or Linux keyring): a copy made by hand opens nowhere else: only Save a copy…
    if ($("ckey-sealed")) {
      $("ckey-sealed").hidden = !info.claimKeySealed;
      $("ckey-sealed").textContent = store === "keyring"
        ? "This file is sealed with your login keyring, so a copy of the file itself opens nowhere else. Use Save a copy…: it writes a copy you can restore on any computer."
        : "On Windows this file is locked to your Windows account, so a copy of the file itself opens nowhere else. Use Save a copy…: it writes a copy you can restore on any computer.";
    }
    if ($("ckey-ack")) $("ckey-ack").hidden = !!info.claimKeySealed && canSave;
    if ($("ckey-save")) $("ckey-save").hidden = !canSave;
    if ($("ckey-tools")) $("ckey-tools").hidden = !npub || !(bridge && typeof bridge.readClaimCopies === "function");
    if ($("ckey-copy")) {
      $("ckey-copy").hidden = !npub || off;
      $("ckey-copy").textContent = copy ? `Key copy saved ${day(copy.at)} to ${copy.savedTo}` : safe ? "Key copy: you said you saved one yourself" : "Key copy: none saved yet";
    }
    return active;
  };
  $("ckey-toggle")?.addEventListener("click", () => {
    if (get(BACKUP_KEY) === "off") put(BACKUP_KEY, null);
    else if (confirm("Turn off the backup copy? If a key is ever found, the signed claim would then exist only in this app (and on screen) until a pool mines it.")) put(BACKUP_KEY, "off");
    apply();
  });
  $("ckey-ack")?.addEventListener("click", () => { put(ACK_KEY, npub); apply(); });
  $("ckey-save")?.addEventListener("click", async () => {
    const msg = $("ckey-msg");
    try {
      const r = await bridge.saveClaimKey();
      if (r && typeof r.savedTo === "string") { copy = { npub, at: r.at, savedTo: r.savedTo }; if (msg) msg.textContent = ""; $("ckey-setup").classList?.remove("attention"); }
    } catch (e) { if (msg) msg.textContent = `Not saved: ${String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`; }
    apply();
  });
  // desktop app: read the copies sent to this key (asks the claim relays; opened in the main process), restore a saved key
  const toolsMsg = (t, bad = false) => { const m = $("ckey-tools-msg"); if (m) { m.textContent = t; m.classList?.toggle("bad", bad); } };
  const clean = (e) => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  let reportFile = null;
  $("ckey-read")?.addEventListener("click", async () => {
    $("ckey-read").disabled = true; $("ckey-report").hidden = true; toolsMsg("Asking the claim relays…");
    try { const r = await bridge.readClaimCopies(); reportFile = r.reportFile; toolsMsg(r.summary, r.claims > 0); $("ckey-report").hidden = !reportFile; }
    catch (e) { toolsMsg(`Could not check: ${clean(e)}`, true); }
    finally { $("ckey-read").disabled = false; }
  });
  $("ckey-report")?.addEventListener("click", () => { if (reportFile) bridge.openCopiesReport(reportFile).catch(() => {}); });
  $("ckey-restore")?.addEventListener("click", async () => {
    try {
      const r = await bridge.restoreClaimKey();
      if (r && r.same) { if (r.copy && typeof r.copy.savedTo === "string") copy = { npub, ...r.copy }; toolsMsg("That copy is this install's key: nothing to change."); apply(); }
      // a different key: the app reloads this page with it
    } catch (e) { toolsMsg(`Not restored: ${clean(e)}`, true); }
  });
  apply();
  // starting a search without a key copy: show the note again, marked
  const remind = () => {
    if (!npub || get(BACKUP_KEY) === "off" || copy || get(ACK_KEY) === npub) return false;
    const n = $("ckey-setup"); if (!n) return false;
    n.hidden = false; n.classList?.add("attention");
    return true;
  };
  return { npub, active: () => (get(BACKUP_KEY) === "off" ? null : npub), hasCopy: () => !!copy, remind };
};
