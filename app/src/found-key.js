// The box of a found key on the Search tab (#found-key in index.html): what was found, where the claim stands, the key,
// and the signed transaction for a private submission by hand. The claim writes what it knows and goes on, so nothing
// here may throw into it: when the box cannot be drawn, the same text goes to the banner.

const WARNING = "Submit it yourself PRIVATELY via slipstream.mara.com. Do NOT paste it into a public explorer or node, or it will be front-run and stolen.";
const NEVER = "Never share it or paste it into a website.";
// Shown whenever there is a key and no claim to send: no UTXO snapshot, no payout address, a claim build that failed, a
// claim the user stopped. The most dangerous state this app can produce, because the obvious way to spend a recovered
// puzzle key is the way that loses it. A puzzle key sits in a narrow range, so any public broadcast reveals a pubkey
// that falls to Pollard's kangaroo in minutes; that is how 66 and 69 were taken. Here, so that no caller can leave it out.
const MANUAL = "You have to build and sign the spend yourself. Never share this private key with anyone and never paste it into a website. Once you have a signed transaction, submit THAT privately via slipstream.mara.com. Do NOT send it to a public explorer, a public node, or any online service that broadcasts, or it will be front-run and stolen before it confirms.";
// The same while the app tries to build the claim again: the finder need not act, and may.
const MANUAL_RETRYING = "If you build and sign the spend yourself instead, never share this private key with anyone and never paste it into a website. Once you have a signed transaction, submit THAT privately via slipstream.mara.com. Do NOT send it to a public explorer, a public node, or any online service that broadcasts, or it will be front-run and stolen before it confirms.";
const NO_COPY = "Could not copy: select the text and copy it by hand.";
const TONE = { found: "ok", accepted: "ok", waiting: "warn", offline: "warn", earlier: "ok", noclaim: "fail", practice: "ok" };
const ACCEPTED = ["accepted", "earlier"];

// Exact, from BigInt: a rounded prize would be a wrong one. "" for anything that is not a whole number of sats.
const btc = (sats) => {
  if (sats === undefined || sats === null) return "";
  try {
    const s = BigInt(sats);
    if (s < 0n) return "";
    const frac = (s % 100000000n).toString().padStart(8, "0").replace(/0+$/, "");
    return `${s / 100000000n}${frac ? `.${frac}` : ""} BTC`;
  } catch { return ""; }
};

const title = (puzzle) => (puzzle === undefined || puzzle === null ? "Key found" : `Puzzle #${puzzle}: key found`);

// Every text of the box, from facts: { puzzle, hex, state, address, sats, pools: [{ name, txid }], backup, reason,
// retries, keyNote, keyLost, txHex, txid }. Any of them may be missing.
export const foundKeyView = (facts) => {
  const f = facts || {};
  const state = f.state;
  const to = f.address ? `${f.address}` : "your payout address";
  const pools = (Array.isArray(f.pools) ? f.pools : []).filter((p) => p && p.name);
  const reason = f.reason ? ` (${f.reason})` : "";
  const retries = f.retries !== false;
  const rebuilding = state === "noclaim" && f.retries === true;   // no claim yet, and the app builds it again
  const amount = btc(f.sats);
  const just = (text) => ({ before: text, amount: "", after: "" });
  // the sentence about a signed claim, with the amount apart so it can stand out
  const pays = (rest) => (amount
    ? { before: "The claim pays ", amount, after: ` to ${to}. ${rest}`.trimEnd() }
    : just(`The claim goes to ${to}. ${rest}`.trimEnd()));
  const says = {
    found: () => just(`The claim to ${to} is being signed and sent privately. Keep the app running.`),
    accepted: () => pays(`Sent privately to ${pools.map((p) => p.name).join(" and ") || "a private pool"}. ${f.backup || ""}`),
    waiting: () => pays(`No private pool has accepted it yet${reason}` + (retries ? "; the app keeps trying."
      : ". The app may not send it again: submit it yourself, privately, via slipstream.mara.com.")),
    offline: () => pays("You are offline: it goes out when the connection is back."),
    earlier: () => just("A private pool already accepted this key's claim."),
    noclaim: () => (rebuilding
      ? just(`No claim was built yet${f.reason ? `: ${f.reason}` : ""}. The app tries again shortly, and keeps trying.`)
      : just(f.reason ? `No claim was built: ${f.reason}.` : "No claim was built.")),
    practice: () => just(`Puzzle #${f.puzzle} is already solved, so nothing is signed or sent.`),
  };
  const ids = pools.filter((p) => p.txid).map((p) => `Transaction ID at ${p.name}: ${p.txid}`);
  return {
    title: title(f.puzzle),
    state: says[state] ? says[state]() : just(""),
    tone: rebuilding ? "warn" : state === "waiting" && !retries ? "fail" : TONE[state] || "ok",   // red when the finder has to act
    lost: f.keyLost ? `${f.keyNote || ""}` : "",
    key: f.hex ? `0x${f.hex}` : "",
    never: NEVER,
    note: f.keyLost ? "" : `${f.keyNote || ""}`,
    manual: rebuilding ? MANUAL_RETRYING : state === "noclaim" ? MANUAL : "",
    tx: f.txHex ? {
      title: ACCEPTED.includes(state) ? "If it has not confirmed in a few hours" : "Submit it yourself",
      warning: WARNING,
      ids: ids.length ? ids : f.txid ? [`Transaction ID: ${f.txid}`] : [],
      hex: `${f.txHex}`,
      open: state === "waiting" && !retries,   // nothing else will send it: the finder has to
    } : null,
  };
};

// The same texts in the same order, for the banner.
export const foundKeyText = (view) => {
  const v = view || {}, s = v.state || {}, tx = v.tx;
  return [
    v.title, `${s.before || ""}${s.amount || ""}${s.after || ""}`, v.lost, v.key && `Private key: ${v.key}`,
    [v.never, v.note].filter(Boolean).join(" "), v.manual,
    ...(tx ? [tx.title, tx.warning, (tx.ids || []).join("\n"), tx.hex] : []),
  ].filter(Boolean).join("\n\n");
};

const IDS = {
  box: "found-key", title: "fkey-title", before: "fkey-before", amount: "fkey-amount", after: "fkey-after", lost: "fkey-lost",
  key: "fkey-key", copyKey: "fkey-copy-key", keyMsg: "fkey-key-msg", never: "fkey-never", note: "fkey-note", manual: "fkey-manual",
  tx: "fkey-tx", txTitle: "fkey-tx-title", warning: "fkey-warning", copyTx: "fkey-copy-tx", txMsg: "fkey-tx-msg", ids: "fkey-ids",
  hex: "fkey-hex",
};

export function initFoundKey({ doc = globalThis.document, setBanner, hideBanner, clipboard = globalThis.navigator?.clipboard } = {}) {
  let held = null;    // what is known about the key the box was last given
  let drawn = false;  // whether the box shows it (not when it went to the banner instead)

  // written only when it changes, so selected text and the scroll survive an update
  const put = (el, text) => { if (el.textContent === text) return false; el.textContent = text; return true; };
  const hide = (el, on) => { if (el.hidden !== on) el.hidden = on; };
  const line = (el, text) => { put(el, text); hide(el, !text); };

  // copies exactly what is on screen. There is one clipboard, so only the last click has anything to say about it.
  let clicks = 0;
  const copyFrom = (source, key, msg, other) => async () => {
    const click = ++clicks;
    let copied, about, text;
    try { other.textContent = ""; copied = source.textContent; about = key.textContent; } catch { /* nothing to compare */ }
    try { await clipboard.writeText(copied); text = "Copied."; }
    catch { text = NO_COPY; }
    try {
      // the box may have moved on meanwhile (another key, or a rebuilt transaction): nothing is said about what left it
      if (click === clicks && source.textContent === copied && key.textContent === about) msg.textContent = text;
    } catch { /* the text is still there to select */ }
  };

  const draw = (view, newKey) => {
    const el = {};
    for (const [name, id] of Object.entries(IDS)) {
      el[name] = doc.getElementById(id);
      if (!el[name]) throw new Error(`found key: #${id} is missing`);
    }
    const firstTx = newKey || el.tx.hidden;
    put(el.title, view.title);
    put(el.before, view.state.before);
    put(el.amount, view.state.amount);
    put(el.after, view.state.after);
    if (el.box.dataset.tone !== view.tone) el.box.dataset.tone = view.tone;
    line(el.lost, view.lost);
    if (put(el.key, view.key) || newKey) put(el.keyMsg, "");   // "Copied." was about what was there before
    put(el.never, view.never);
    put(el.note, view.note);
    line(el.manual, view.manual);
    const tx = view.tx;
    if (tx) {
      put(el.txTitle, tx.title);
      put(el.warning, tx.warning);
      put(el.ids, tx.ids.join("\n"));
      if (put(el.hex, tx.hex) || newKey) put(el.txMsg, "");
      // opened or folded when it first appears; later only ever opened, never closed on the user
      if (firstTx ? el.tx.open !== tx.open : tx.open && !el.tx.open) el.tx.open = tx.open;
    }
    hide(el.tx, !tx);
    el.copyKey.onclick = copyFrom(el.key, el.key, el.keyMsg, el.txMsg);
    el.copyTx.onclick = copyFrom(el.hex, el.key, el.txMsg, el.keyMsg);
    hide(el.box, false);   // last: it appears already filled
  };

  const toBanner = (view, facts) => {
    try {
      // if even the texts could not be made, the title and the key still have to reach the screen
      const text = view ? foundKeyText(view) : `${title(facts?.puzzle)}\n\n0x${facts?.hex}`;
      setBanner(text, !view || view.tone !== "ok");
    } catch { /* the key is saved by the claim itself */ }
  };
  const viewOf = (facts) => { try { return foundKeyView(facts); } catch { return null; } };

  // draws `held`; false when it went to the banner instead
  const show = (newKey) => {
    const view = viewOf(held);
    try {
      if (!view) throw new Error("found key: no view");
      draw(view, newKey);
      drawn = true;
    } catch {
      drawn = false;
      try { doc.getElementById(IDS.box).hidden = true; } catch { /* as far as possible */ }
      toBanner(view, held);
    }
    return drawn;
  };

  // News of the key already held is merged over what is known. The main process can hand a claim to the page before the
  // page's own check is done, and it runs a claim again after a failure: neither may take the box back to an earlier state.
  const take = (news) => {
    const given = Object.fromEntries(Object.entries(news || {}).filter(([, v]) => v !== undefined && v !== null));
    const same = !!held && held.hex === given.hex;
    const accepted = same && ACCEPTED.includes(held.state);
    // A resend after a lost acknowledgement, or a second drain, can be refused although a pool has the claim: once
    // accepted it stays accepted, and nothing of such news is taken.
    if (accepted && ["waiting", "offline", "noclaim"].includes(given.state)) return show(!drawn);
    // the address and the amount are the signed transaction's: a later search's payout address does not rewrite them
    if (same && held.txHex && !given.txHex) { delete given.address; delete given.sats; }
    let next = same ? { ...held, ...given } : given;
    if (same && given.state === "found" && held.state) {
      // over an acceptance it brings only where the key is kept
      if (accepted) next = { ...held, ...("keyNote" in given ? { keyNote: given.keyNote } : {}), ...("keyLost" in given ? { keyLost: given.keyLost } : {}) };
      next.state = held.state;
    } else if (same && given.state === "noclaim" && held.txHex) {
      next.state = "waiting";   // a signed claim exists, and "No claim was built" would talk the finder out of it
    } else if (same && given.state) {
      next.reason = given.reason;   // these belong to the message they came with
      next.retries = given.retries;
    }
    const newKey = !same || !drawn;
    held = next;
    return show(newKey);
  };

  return {
    // a key found just now: it takes the box whatever it shows
    found(facts) {
      try {
        // the practice puzzle's key never takes the box from a real one
        if (facts?.state === "practice" && held && held.state !== "practice") { toBanner(viewOf(facts), facts); return; }
        if (!take(facts)) return;
        try { hideBanner(); } catch { /* an older banner stays */ }
        try { doc.getElementById(IDS.box).scrollIntoView({ block: "nearest" }); } catch { /* it is there all the same */ }
      } catch { toBanner(viewOf(facts), facts); }
    },
    // News of a claim: it fills an empty box or updates its own key. About another key, it goes to the banner, unless the
    // box holds the practice puzzle's: a real key takes it from that one. It hides no banner and does not scroll: at
    // start-up the banner can hold a message that is still true.
    claim(facts) {
      try {
        if (drawn && held.hex !== facts?.hex && held.state !== "practice") toBanner(viewOf(facts), facts);
        else take(facts);
      } catch { toBanner(viewOf(facts), facts); }
    },
    // whether this is the key last given here, on screen in the box or, when that could not be drawn, in the banner
    holds(hex) { return held?.hex === hex; },
    // News that names only the transaction (the offline queue keeps no key): merged if it is the held claim's. Without a
    // state, only the facts given change. True when the news is on screen, so the caller has nothing left to say.
    updateClaim(txid, facts) {
      try {
        if (!txid || held?.txid !== txid) return false;
        take({ ...facts, hex: held.hex });
        return true;
      } catch { return false; }
    },
    // Start: the practice puzzle's key is done with. A real one stays until the page is reloaded.
    clearPractice() {
      try {
        if (held?.state !== "practice") return;
        held = null;
        drawn = false;
        doc.getElementById(IDS.box).hidden = true;
      } catch { /* it stays on screen */ }
    },
  };
}
