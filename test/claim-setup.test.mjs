// Per-install claim key and the backup copy: claim-relay's runtime recipient, the orchestrator's backup switch,
// the page's setup note (app/src/claim-setup.js) and the local server's /__install.json.
import test from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { setClaimRecipient, claimRecipient } from "../app/src/claim-relay.js";
import { initClaimSetup, BACKUP_KEY, ACK_KEY } from "../app/src/claim-setup.js";
import { orchestrateClaim } from "../app/src/claim-orchestrator.js";

const require = createRequire(import.meta.url);
const NPUB = "npub18zd53elwcxcjr4jenfh3utf893h93mmdsspluqarw7mwxvlttgsskdezrh";

test("the recipient is set at runtime and must be a real npub; there is no built-in one", async () => {
  const cfg = await import("../app/src/config.js");
  assert.equal(cfg.CLAIM_NPUB, undefined, "no built-in claim key"); assert.equal(cfg.DEFAULT_PAYOUT_ADDRESS, undefined, "no built-in payout address");
  setClaimRecipient(null); assert.equal(claimRecipient(), null);
  for (const bad of ["", "npub1short", "nsec1" + "q".repeat(58), NPUB + "x", 42]) assert.equal(setClaimRecipient(bad), null, String(bad));
  assert.equal(setClaimRecipient(NPUB), NPUB);
  setClaimRecipient(null);
});

test("backup copy off: nothing is wrapped or published, the claim still goes to the pools", async () => {
  const calls = { wrap: 0, publish: 0, shield: 0, slip: 0 };
  const std = { hex: "aa", txid: "a".repeat(64), userAmount: 1, fee: 1 }, sh = { hex: "bb", txid: "b".repeat(64), userAmount: 1, shieldFee: 1, shieldAddress: "x" };
  const deps = { buildStandard: () => std, buildShield: () => sh, getShieldInfo: async () => ({}), chooseTier: () => ({ address: "x", feerateSatPerVb: 2 }),
    submitShield: async () => { calls.shield++; return { txid: sh.txid }; }, submitSlipstream: async () => { calls.slip++; return { txid: std.txid }; },
    wrap: async () => { calls.wrap++; return { id: "e", kind: 1059 }; }, publish: async () => { calls.publish++; return { anyAccepted: true, perRelay: [] }; } };
  const input = { priv: 1n, privHex: "1", addr: "1x", destination: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", utxos: [], online: true };
  const off = await orchestrateClaim({ ...input, backup: false }, deps);
  assert.deepEqual(off.relay, { attempted: false, off: true }); assert.equal(off.wrap, null); assert.equal(off.tier1.ok, true);
  assert.deepEqual([calls.wrap, calls.publish, calls.shield, calls.slip], [0, 0, 1, 1]);
  const on = await orchestrateClaim(input, deps);   // default: on
  assert.equal(on.relay.anyAccepted, true); assert.deepEqual([calls.wrap, calls.publish], [1, 1]);
});

// a minimal DOM for the setup note
const fakeDom = () => {
  const els = {}; const el = (id) => (els[id] ??= { id, hidden: true, textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } });
  globalThis.document = { getElementById: el };
  return els;
};
const mem = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

test("setup: the install's key becomes the recipient; the first-run note shows until saved; the copy can be switched off", async () => {
  const els = fakeDom(), st = mem();
  globalThis.confirm = () => true;
  const fetchFn = async (u) => { assert.equal(u, "/__install.json"); return { ok: true, json: async () => ({ claimNpub: NPUB, claimKeyFile: "/home/u/.config/Krackpot/claim-key/claim-key.json" }) }; };
  await initClaimSetup({ storage: st, fetchFn });
  assert.equal(claimRecipient(), NPUB);
  assert.equal(els["ckey-setup"].hidden, false, "first run: the backup note shows");
  assert.match(els["ckey-file"].textContent, /claim-key\.json$/);
  assert.equal(els["ckey-status"].textContent, "on, encrypted to your claim key npub18zd53el…kdezrh");
  els["ckey-ack"].handlers.click();
  assert.equal(st.m.get(ACK_KEY), NPUB); assert.equal(els["ckey-setup"].hidden, true);
  els["ckey-toggle"].handlers.click();
  assert.equal(st.m.get(BACKUP_KEY), "off"); assert.equal(claimRecipient(), null); assert.equal(els["ckey-status"].textContent, "off");
  els["ckey-toggle"].handlers.click();
  assert.equal(claimRecipient(), NPUB, "switched on again");
  // outside the app (no /__install.json): no key, no copy
  fakeDom();
  await initClaimSetup({ storage: mem(), fetchFn: async () => ({ ok: false, status: 404 }) });
  assert.equal(claimRecipient(), null);
  delete globalThis.document; delete globalThis.confirm;
});

test("the local server serves the install's public settings only", async () => {
  const { startServer } = require("../electron/server.js");
  const web = await startServer({ root: new URL("../app", import.meta.url).pathname, install: () => ({ claimNpub: NPUB, claimKeyFile: "/k/claim-key.json" }) });
  try {
    const r = await fetch(`${web.origin}/__install.json`);
    assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
    const j = await r.json();
    assert.deepEqual(Object.keys(j).sort(), ["claimKeyFile", "claimNpub"]);
    assert.ok(!JSON.stringify(j).includes("nsec"));
  } finally { await web.close(); }
});
