// The Ready check (desktop app): the check list under "Where the prize goes", with everything a win depends on and one
// summary line, "Ready to claim" or "N things to check". It only informs: nothing here blocks Start, changes the tray
// or notifies. It owns the order of the lines, the summary and the "Check again" link; the lines themselves are set by
// whoever knows about them (main.js, claim-setup.js). The two network checks are injected into refreshNetwork.
import { desktopFetch } from "./browser-mode.js";
import { PUZZLE_UTXOS } from "./puzzle-utxos.js";
import { fetchShieldInfo } from "./shield.js";
import { fetchSlipstreamSystem } from "./slipstream.js";
import { refreshUtxos } from "./utxo-refresh.js";

export const READY_LINES = Object.freeze(["ready-payout", "ready-keycopy", "ckey-check", "ready-libs", "drill-check", "ready-pools", "ready-prize"]);
export const READY_REFRESH_MS = 6 * 3600 * 1000;   // the network lines, while a search runs
const NETWORK_LINES = ["ready-pools", "ready-prize"];

// one line: { state: "cc-ok" | "cc-warn" | "cc-bad" | "cc-todo", text, hidden }. A hidden line keeps its words.
export const applyLine = (el, { state, text, hidden = false } = {}) => {
  if (!el) return;
  if (state !== undefined) el.className = state;
  if (text !== undefined) el.textContent = text;
  el.hidden = hidden;
};

// lines: the line elements (each with its id), in the order shown. practice: a puzzle already solved, where nothing is
// claimed: no pools or prize lines and no summary. toggle: the button around the summary that unfolds the lines; they
// start folded (only the summary shows). Without a summary (practice) nothing is folded.
export const createReadyCheck = ({ list, summary, summaryText = summary, againLink, toggle = null, lines, practice = false }) => {
  const els = new Map(lines.map((el) => [el.id, el]));
  const states = new Map();   // the lines shown, by id
  let running = null;

  const update = () => {
    if (list && states.size) list.hidden = false;
    if (!summary) return;
    const all = [...states.values()];
    summary.hidden = practice || !all.length;
    const n = all.filter((s) => s !== "cc-ok").length;
    summary.className = !n ? "cc-ok" : all.includes("cc-bad") ? "cc-bad" : "cc-warn";
    summaryText.textContent = !n ? "Ready to claim" : `${n} thing${n === 1 ? "" : "s"} to check`;
  };
  const set = (id, line) => {
    const el = els.get(id);
    if (!el) return;
    const hidden = !!line.hidden || (practice && NETWORK_LINES.includes(id));
    applyLine(el, { ...line, hidden });
    if (hidden) states.delete(id); else states.set(id, el.className);
    update();
  };

  if (list?.append) list.append(...[summary, ...lines].filter(Boolean));   // this order, whatever the page had

  let open = false;
  const fold = (o) => {
    open = o;
    list?.classList?.toggle("folded", !open && !!toggle && !practice);
    toggle?.setAttribute?.("aria-expanded", String(open));
  };
  fold(false);
  toggle?.addEventListener("click", () => fold(!open));
  set("ready-pools", { state: "cc-todo", text: "Pools: checking…" });
  set("ready-prize", { state: "cc-todo", text: "Prize: checking…" });

  // Both network lines again. One refresh at a time: asked again meanwhile, the running one is returned.
  const refreshNetwork = ({ checkPools: pools, checkPrize: prize }) => {
    if (running) return running;
    const one = async (id, check, failed) => {
      try { set(id, await check()); }
      catch { set(id, { state: "cc-warn", text: failed }); }
    };
    running = Promise.all([
      one("ready-pools", pools, "Pools could not be checked"),
      one("ready-prize", prize, "Prize could not be checked"),
    ]).then(() => {}).finally(() => { running = null; });
    return running;
  };

  return { set, refreshNetwork, onAgain: (fn) => againLink?.addEventListener("click", () => { fn(); }), isOpen: () => open };
};

// ---- the lines' wording ----------------------------------------------------------------------------------------------
export const payoutLine = (value, valid) => !value ? { state: "cc-bad", text: "Payout address not set" }
  : valid ? { state: "cc-ok", text: "Payout address set and valid" }
    : { state: "cc-bad", text: "Payout address is not valid" };

// mode: claimLibsPreflight's ("vendored", "cdn", anything else is broken); null before it has answered
export const libsLine = (mode) => mode === null ? { state: "cc-todo", text: "Claim libraries: checking…" }
  : mode === "vendored" ? { state: "cc-ok", text: "Claim libraries bundled and verified" }
    : mode === "cdn" ? { state: "cc-warn", text: "Claim libraries not bundled: they would be downloaded from a CDN when a key is found" }
      : { state: "cc-bad", text: "Claim libraries are broken: a claim could fail" };

// d: the last drill { at, ok, version } or null. A drill recorded without a version ran on an older one.
export const drillLine = (d, appVersion) => {
  if (!d) return { state: "cc-todo", text: "Claim drill not run yet: run it under Manage backup and drill" };
  const when = d.at ? new Date(d.at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
  if (!d.ok) return { state: "cc-bad", text: `Claim drill FAILED on ${when}: see Manage backup and drill` };
  if (d.version && d.version === appVersion) return { state: "cc-ok", text: `Claim drill passed on this version (${when})` };
  return { state: "cc-warn", text: `Claim drill passed on ${d.version || "an older version"}: run it again` };
};

// ---- the network checks: plain GETs only, nothing of ours is sent ---------------------------------------------------
export const checkPools = async ({ shieldInfo = fetchShieldInfo, slipSystem = fetchSlipstreamSystem, now = () => new Date() } = {}) => {
  const [shield, slip] = await Promise.allSettled([(async () => shieldInfo())(), (async () => slipSystem())()]);
  const down = [shield.status !== "fulfilled" && "Shield", slip.status !== "fulfilled" && "Slipstream"].filter(Boolean);
  if (!down.length) return { state: "cc-ok", text: "Shield and Slipstream answer" };
  const at = now().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return down.length === 2 ? { state: "cc-bad", text: `Neither Shield nor Slipstream answered at ${at}` }
    : { state: "cc-warn", text: `${down[0]} did not answer at ${at}` };
};

// refreshUtxos's answer as "same" | "differs" | "spent" | "unknown". Spent: the explorer answered and there is no live
// output, or every output of the snapshot is gone and what is left is less than half of it (someone sent a little to the
// address after the prize was taken; the owner moving the prize to new outputs of the same address keeps it whole).
// Outputs that were listed but could not be verified make it "unknown": a failed download is not a spend.
export const comparePrize = (r, snapshot = []) => {
  if (!r) return "unknown";
  if (r.dropped?.length) return "unknown";
  if (r.source === "live") {
    const sum = (us) => us.reduce((a, u) => a + BigInt(u.value), 0n);
    if (snapshot.length && r.removed.length >= snapshot.length && sum(r.utxos) * 2n < sum(snapshot)) return "spent";
    return r.added.length || r.removed.length ? "differs" : "same";
  }
  return r.answered && r.liveCount === 0 ? "spent" : "unknown";
};

export const checkPrize = async ({ addr, snapshot = PUZZLE_UTXOS.addresses[addr] || [], refresh = refreshUtxos, fetchFn = desktopFetch } = {}) => {
  let result = null;
  try { result = await refresh(addr, snapshot, { fetchFn, minTotalSats: 0n }); } catch { /* unknown */ }
  let verdict = comparePrize(result, snapshot);
  if (verdict === "differs" && !snapshot.length) verdict = "same";   // no snapshot to differ from: the live set is the claim's
  if (verdict === "spent") return { verdict, state: "cc-bad", text: "The prize address has been spent from" };
  if (verdict === "unknown") return { verdict, state: "cc-warn", text: "Prize: the explorer did not answer" };
  if (verdict === "differs") return { verdict, state: "cc-warn", text: "Prize unspent, differs from the snapshot: the claim will use the live set" };
  const n = result.utxos.length;
  const btc = (result.utxos.reduce((a, u) => a + Number(u.value), 0) / 1e8).toFixed(4);
  return { verdict, state: "cc-ok", text: `Prize unspent${snapshot.length ? ", matches the claim snapshot" : ""} (${n} output${n === 1 ? "" : "s"}, ${btc} BTC)` };
};
