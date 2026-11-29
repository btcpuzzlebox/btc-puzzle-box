// This install's claim key and the backup copy of a claim (desktop app). The app makes the key on first start and serves
// its PUBLIC part (GET /__install.json); the page sets it as the backup copy's recipient, shows a one-time setup note with
// where the private part is (to be backed up offline), and lets the user switch the backup copy off and on.
// Outside the app (no /__install.json) there is no key, so no backup copy.
import { setClaimRecipient } from "./claim-relay.js";

export const BACKUP_KEY = "puzzlebox.claimBackup";        // "off" = no backup copy
export const ACK_KEY = "puzzlebox.claimKeyAcked";         // the npub whose file the user said they saved

const short = (npub) => `${npub.slice(0, 12)}…${npub.slice(-6)}`;

export const initClaimSetup = async ({ storage = window.localStorage, fetchFn = (...a) => fetch(...a) } = {}) => {
  let info = {};
  try { const r = await fetchFn("/__install.json", { cache: "no-store" }); if (r.ok) info = await r.json(); } catch { info = {}; }
  const npub = typeof info.claimNpub === "string" ? info.claimNpub : null;
  const get = (k) => { try { return storage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { v === null ? storage.removeItem(k) : storage.setItem(k, v); } catch { /* not remembered */ } };
  const $ = (id) => document.getElementById(id);

  const apply = () => {
    const off = get(BACKUP_KEY) === "off";
    const active = setClaimRecipient(off ? null : npub);
    if (!$("ckey")) return active;
    $("ckey").hidden = false;
    $("ckey-status").textContent = !npub ? "off (this install has no claim key)" : off ? "off" : `on, encrypted to your claim key ${short(npub)}`;
    $("ckey-toggle").hidden = !npub;
    $("ckey-toggle").textContent = off ? "Turn on" : "Turn off";
    $("ckey-setup").hidden = !npub || off || get(ACK_KEY) === npub;
    if (info.claimKeyFile) $("ckey-file").textContent = info.claimKeyFile;
    return active;
  };
  $("ckey-toggle")?.addEventListener("click", () => {
    if (get(BACKUP_KEY) === "off") put(BACKUP_KEY, null);
    else if (confirm("Turn off the backup copy? If a key is ever found, the signed claim would then exist only in this app (and on screen) until a pool mines it.")) put(BACKUP_KEY, "off");
    apply();
  });
  $("ckey-ack")?.addEventListener("click", () => { put(ACK_KEY, npub); apply(); });
  apply();
  return { npub, active: () => (get(BACKUP_KEY) === "off" ? null : npub) };
};
