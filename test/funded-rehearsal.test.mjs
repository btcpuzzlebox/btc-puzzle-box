// scripts/funded-rehearsal.mjs on a copy of the project with stand-in signing libraries and a FAKE network: the explorer,
// Shield, Slipstream and the relays are all recorders, and real network access is blocked for the whole process.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makePrevTx, p2pkhScriptFor } from "../scripts/rehearsal-lib.mjs";
import { parseTx } from "../scripts/tx-verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, "..");
const sha = (b) => createHash("sha256").update(b).digest("hex");

// no real network from this process: every outside call must go through the fakes below
globalThis.fetch = async (u) => { throw new Error(`network blocked in test: ${u}`); };
globalThis.WebSocket = class { constructor(u) { throw new Error(`network blocked in test: ${u}`); } };

function makeTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kp-funded-"));
  fs.mkdirSync(path.join(tmp, "app"), { recursive: true }); fs.mkdirSync(path.join(tmp, "scripts"));
  fs.cpSync(path.join(root, "app", "src"), path.join(tmp, "app", "src"), { recursive: true });
  fs.copyFileSync(path.join(root, "app", "package.json"), path.join(tmp, "app", "package.json"));
  for (const f of ["tx-verify.mjs", "rehearsal-lib.mjs", "funded-rehearsal.mjs"]) fs.copyFileSync(path.join(root, "scripts", f), path.join(tmp, "scripts", f));
  const vdir = path.join(tmp, "app", "vendor"); fs.mkdirSync(vdir);
  const sub = (t) => t.replaceAll("__SECP__", pathToFileURL(path.join(tmp, "app", "src", "reference", "secp.js")).href).replaceAll("__TXV__", pathToFileURL(path.join(tmp, "scripts", "tx-verify.mjs")).href);
  const bundles = {};
  for (const f of ["btc-signer.js", "scure-base.js", "nostr-tools.js"]) {
    const bytes = Buffer.from(sub(fs.readFileSync(path.join(here, "fixtures", "standin-vendor", f), "utf8")));
    fs.writeFileSync(path.join(vdir, f), bytes); bundles[f] = { sha256: sha(bytes), bytes: bytes.length };
  }
  fs.writeFileSync(path.join(vdir, "MANIFEST.json"), JSON.stringify({ schema: 1, pinned: { "@scure/btc-signer": "stand-in" }, bundles }));
  return tmp;
}

const DEST = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", SHIELD = "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3";
const tree = makeTree();
const M = await import(pathToFileURL(path.join(tree, "scripts", "funded-rehearsal.mjs")).href);

// A fake world: explorer answers from `chain`, everything else (fee quote sources) fails, so the fee falls to the floor.
const world = () => {
  const chain = { txs: new Map(), spent: new Map(), status: new Map(), tip: 900000 }, calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const m = /\/api\/tx\/([0-9a-f]{64})\/(hex|status|outspend\/(\d+))$/.exec(url);
    const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
    if (/\/api\/blocks\/tip\/height$/.test(url)) return { ok: true, status: 200, text: async () => String(chain.tip) };
    if (m && m[2] === "status" && chain.status.has(m[1])) return json(chain.status.get(m[1]));   // our own submitted variants
    if (!m || !chain.txs.has(m[1])) return { ok: false, status: 404, json: async () => ({}), text: async () => "not found" };
    if (m[2] === "hex") return { ok: true, status: 200, text: async () => chain.txs.get(m[1]) };
    if (m[2] === "status") return json({ confirmed: true, block_height: 900000 });
    const s = chain.spent.get(`${m[1]}:${m[3]}`);
    return json(s ? { spent: true, txid: s, status: { confirmed: true, block_height: 900001 } } : { spent: false });
  };
  const rec = { slip: [], shield: [], published: [], payloads: [] };
  const deps = {
    getShieldInfo: async () => ({ payment: { p2wpkh: SHIELD }, fees: [{ feerate: 3, estimated_hashrate: 0.3 }] }),
    submitSlipstream: async (hex) => { rec.slip.push(hex); return { txid: parseTx(hex).txid }; },
    submitShield: async (hex) => { rec.shield.push(hex); return { txid: parseTx(hex).txid }; },
    wrap: async (payload) => { rec.payloads.push(payload); return { id: "e".repeat(64), kind: 1059 }; },
    publish: async (w) => { rec.published.push(w); return { anyAccepted: true, perRelay: [{ url: "wss://relay.example", ok: true }], eventId: w.id }; },
  };
  return { chain, calls, fetchFn, rec, deps };
};
const run = (w, dir, argv) => { const lines = []; return M.main([...argv, "--dir", dir], { out: (l) => lines.push(l), fetchFn: w.fetchFn, deps: w.deps }).then((r) => ({ r, text: lines.join("\n") })); };
const fund = (w, k, value) => { const p = makePrevTx(p2pkhScriptFor(k.priv), value); w.chain.txs.set(p.txid, p.hex); return p.txid; };

test("key: written once (0600 in a 0700 folder), reused after, and it is a compressed P2PKH address", async () => {
  const w = world(), dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-")), "k");
  const { r: k1, text } = await run(w, dir, ["key"]);
  assert.match(k1.address, /^1/); assert.match(text, /Fund this address/);
  assert.equal(fs.statSync(path.join(dir, "key.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const { r: k2 } = await run(w, dir, ["key"]);
  assert.equal(k2.privHex, k1.privHex);
  assert.equal(w.calls.length, 0, "making a key touches no network");
});

test("build is a dry run: production builders, independent checks, a plan without the key, NOTHING submitted", async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  await assert.rejects(run(w, dir, ["build", "--txid", "a".repeat(64)]), /--dest/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", "a".repeat(64)]), /--payout is gone/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST]), /--txid/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--txid", "a".repeat(64)]), /404|no explorer/);
  const txid = fund(w, k, 60000);
  const { r: plan, text } = await run(w, dir, ["build", "--dest", DEST, "--txid", txid]);
  assert.match(text, /DRY RUN: nothing was sent/);
  assert.equal(plan.feeRate, 69, "fee quotes unavailable: the floor"); assert.match(plan.feeBasis, /floor/);
  assert.equal(plan.payout, undefined); assert.equal(plan.total, "60000");
  assert.equal(plan.standard.devAmount, undefined, "no developer output");
  assert.equal(plan.standard.userAmount + plan.standard.fee, 60000, "everything but the fee to --dest");
  assert.match(text, /sats to bc1q\S+ +\(everything minus the fee, one output\)/);
  assert.ok(plan.shield && plan.shield.address === SHIELD && plan.shield.fee > 0);
  const saved = fs.readFileSync(path.join(dir, "plan.json"), "utf8");
  assert.ok(!saved.includes(k.privHex) && !saved.includes(k.wif));
  assert.deepEqual([w.rec.slip.length, w.rec.shield.length, w.rec.published.length], [0, 0, 0]);
  // an output that is already spent is not used
  w.chain.spent.set(`${txid}:0`, "f".repeat(64));
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--txid", txid]), /no unspent output/);
});

test("submit: refused without the explicit flag; with it, both pools get verified transactions and the relay copy says rehearsal", async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  const txid = fund(w, k, 60000);
  const { r: plan } = await run(w, dir, ["build", "--dest", DEST, "--txid", txid, "--fee", "80"]);
  assert.equal(plan.feeRate, 80);
  await assert.rejects(run(w, dir, ["submit"]), /--yes-spend-real-bitcoin/);
  assert.equal(w.rec.slip.length + w.rec.shield.length + w.rec.published.length, 0);

  const { r, text } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.equal(w.rec.slip.length, 1); assert.equal(w.rec.shield.length, 1); assert.equal(w.rec.published.length, 1);
  const std = parseTx(w.rec.slip[0]), sh = parseTx(w.rec.shield[0]);
  assert.deepEqual(std.inputs.map((i) => i.txid), [txid]); assert.deepEqual(sh.inputs.map((i) => i.txid), [txid]);
  // one transaction pays the whole UTXO, minus the fee, to --dest: one output (Shield: plus Shield's fee, nothing on chain)
  assert.equal(std.outputs.length, 1); assert.equal(std.outputs[0].value, BigInt(plan.standard.userAmount));
  assert.equal(std.outputs[0].value + BigInt(plan.standard.fee), 60000n);
  assert.equal(sh.outputs.length, 2); assert.equal(sh.outputs[0].value + sh.outputs[1].value, 60000n);
  assert.equal(r.result.tier1.ok, true); assert.match(text, /Slipstream: accepted/); assert.match(text, /Shield: {5}accepted/);
  const p = w.rec.payloads[0];
  assert.equal(p.rehearsal, true); assert.match(p.note, /FUNDED REHEARSAL, NOT A PRIZE CLAIM/);
  assert.ok(!JSON.stringify(p).includes(k.privHex));
  assert.ok(fs.existsSync(path.join(dir, "submitted.json")));

  // status: the funding output was spent by the standard variant
  w.chain.spent.set(`${txid}:0`, r.record.standardTxid);
  const { r: st, text: t2 } = await run(w, dir, ["status"]);
  assert.equal(st.spent, true); assert.equal(st.confirmed, true); assert.match(t2, /standard variant \(Slipstream\)/);
});

test("submit refuses what was not planned: a spent UTXO, or a tampered plan (nothing reaches a pool)", async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  const txid = fund(w, k, 60000);
  await run(w, dir, ["build", "--dest", DEST, "--txid", txid]);
  const planPath = path.join(dir, "plan.json"), good = fs.readFileSync(planPath, "utf8");

  const tampered = JSON.parse(good); tampered.standard.userAmount += 1; fs.writeFileSync(planPath, JSON.stringify(tampered));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /inconsistent/);
  // consistent, but not what the production builder makes: Slipstream is refused, and the Shield variant (which pays
  // everything but Shield's fee to --dest) is the only thing sent
  const moved = JSON.parse(good); moved.standard.userAmount -= 100; moved.standard.fee += 100; fs.writeFileSync(planPath, JSON.stringify(moved));
  const { r } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.equal(w.rec.slip.length, 0, "a standard variant that differs from the plan never reaches Slipstream");
  assert.match(r.result.tier1.slipstream.error, /refused|FAILED/);
  assert.equal(w.rec.shield.length, 1); { const o = parseTx(w.rec.shield[0]).outputs; assert.equal(o.length, 2); assert.equal(o[0].value + o[1].value, 60000n); }
  w.rec.shield.length = 0; w.rec.published.length = 0;
  // and when neither variant passes, the relay copy is not published either
  const info = w.deps.getShieldInfo; w.deps.getShieldInfo = async () => ({ payment: { p2wpkh: SHIELD }, fees: [{ feerate: 150 }] });
  const { r: r2 } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.deepEqual([w.rec.slip.length, w.rec.shield.length, w.rec.published.length], [0, 0, 0]);
  assert.equal(r2.result.relay.anyAccepted, false); assert.match(r2.result.relay.error, /no variant passed/);
  assert.match(r2.result.tier1.shield.error, /more than twice/);
  w.deps.getShieldInfo = info;

  fs.writeFileSync(planPath, good);
  w.chain.spent.set(`${txid}:0`, "f".repeat(64));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /already spent/);
  assert.equal(w.rec.slip.length + w.rec.published.length, 0);
});

test("submit stops a faulty builder before anything leaves, and refuses a plan whose amounts do not add up", async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  const txid = fund(w, k, 60000);
  await run(w, dir, ["build", "--dest", DEST, "--txid", txid]);
  const planPath = path.join(dir, "plan.json"), good = fs.readFileSync(planPath, "utf8");
  const bad = JSON.parse(good); bad.standard.fee -= 100; fs.writeFileSync(planPath, JSON.stringify(bad));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /inconsistent/);
  const old = JSON.parse(good); delete old.version; fs.writeFileSync(planPath, JSON.stringify(old));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /older version/);
  fs.writeFileSync(planPath, good);
  // faulty builders: a standard variant that pays a higher fee than planned (so the finder gets less), and a "Shield
  // variant" with no Shield fee output at all
  const { buildSignedTx } = await import(pathToFileURL(path.join(tree, "app", "src", "prize-claim.js")).href);
  w.deps.buildStandard = (o) => buildSignedTx({ ...o, feeRateSatPerVb: Number(o.feeRateSatPerVb) + 5 });
  w.deps.buildShield = (o) => buildSignedTx({ privBigInt: o.privBigInt, userAddress: o.userAddress, utxos: o.utxos });
  const { r } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.deepEqual([w.rec.slip.length, w.rec.shield.length, w.rec.published.length], [0, 0, 0]);
  assert.match(r.result.tier1.slipstream.error, /FAILED independent verification/);
  assert.match(r.result.tier1.shield.error, /exactly one Shield fee output/);
  // a Shield variant that keeps 300 sats back as an on-chain fee (~1.3 sat/vB; the finder gets less) is refused too
  const { buildShieldTx } = await import(pathToFileURL(path.join(tree, "app", "src", "prize-claim.js")).href);
  w.deps.buildShield = (o) => buildShieldTx({ ...o, utxos: o.utxos.map((u) => ({ ...u, value: u.value - 300 })) });
  w.deps.buildStandard = undefined;
  const { r: r2 } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.equal(w.rec.shield.length, 0, "the leaking Shield variant never reaches Shield");
  assert.match(r2.result.tier1.shield.error, /FAILED independent verification/);
});


// A manual clock for the watcher: each tick runs one scheduled poll.
const manualTimers = () => {
  const q = [];
  return { q, setTimer: (fn) => { q.push(fn); return q.length; }, clearTimer: () => {}, tick: async () => {
    for (let i = 0; i < 200 && !q.length; i++) await new Promise((r) => setTimeout(r, 5));   // the script loads the app first
    const fn = q.shift(); assert.ok(fn, "a poll is scheduled"); await fn();
  } };
};
const submitted = async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  const txid = fund(w, k, 60000);
  await run(w, dir, ["build", "--dest", DEST, "--txid", txid, "--fee", "80"]);
  const { r } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  return { w, dir, txid, rec: r.record };
};
const watch = (w, dir, t, extra = []) => { const lines = []; const p = M.main(["watch", "--dir", dir, ...extra], { out: (l) => lines.push(l), fetchFn: w.fetchFn, deps: { ...w.deps, setTimer: t.setTimer, clearTimer: t.clearTimer } }); return { p, lines }; };

test("watch: follows the submitted variant from mempool to final, survives an interruption, and cleans up", async () => {
  await assert.rejects(M.main(["watch", "--dir", fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"))], { out: () => {}, fetchFn: async () => { throw new Error("no"); } }), /nothing submitted yet/);
  const { w, dir, txid, rec } = await submitted();
  await assert.rejects(watch(w, dir, manualTimers(), ["--interval", "1"]).p, /at least 10 seconds/);
  const before = w.calls.length;
  const t = manualTimers(), a = watch(w, dir, t);
  await t.tick();                                                       // not seen anywhere yet
  w.chain.status.set(rec.standardTxid, { confirmed: false });
  await t.tick();
  assert.match(a.lines.join("\n"), /standard transaction .* is visible in the public mempool/);
  assert.ok(fs.existsSync(path.join(dir, "watch.json")), "state kept for a resume");
  assert.equal(fs.statSync(path.join(dir, "watch.json")).mode & 0o777, 0o600);

  // Ctrl-C here; a new `watch` resumes the same state (the mempool news is not repeated)
  const t2 = manualTimers(), b = watch(w, dir, t2);
  await t2.tick();                                                      // still in the mempool: already reported, not again
  assert.doesNotMatch(b.lines.join("\n"), /visible in the public mempool/, "resumed, not started over");
  w.chain.tip = 900011; w.chain.spent.set(`${txid}:0`, rec.standardTxid); w.chain.status.set(rec.standardTxid, { confirmed: true, block_height: 900011 });
  await t2.tick();
  assert.match(b.lines.join("\n"), /CONFIRMED: the standard transaction/);
  assert.doesNotMatch(b.lines.join("\n"), /visible in the public mempool/);
  w.chain.tip = 900016; await t2.tick();
  const r = await b.p;
  assert.deepEqual([r.final, r.which, r.txid, r.confirmations], [true, "standard", rec.standardTxid, 6]);
  assert.match(b.lines.join("\n"), /Rehearsal complete: the standard \(Slipstream\) variant is final/);
  assert.equal(t2.q.length, 0, "no poll scheduled after final");
  assert.ok(!fs.existsSync(path.join(dir, "watch.json")), "watch state removed once final");
  const asked = w.calls.slice(before);
  assert.ok(asked.every((u) => u.startsWith("https://mempool.space/api/") || u.startsWith("https://blockstream.info/api/")), "public explorers only");
  assert.ok(asked.every((u) => /\/blocks\/tip\/height$|\/tx\/[0-9a-f]{64}\/(status|outspend\/\d+)$/.test(u)), "only height, status and outspend GETs");
});

test("watch: the funding output spent by a stranger ends the watch with a warning; an old watch.json is not reused", async () => {
  const { w, dir, txid } = await submitted();
  fs.writeFileSync(path.join(dir, "watch.json"), JSON.stringify({ v: 1, txids: { standard: "f".repeat(64) }, outpoints: [{ txid, vout: 0 }], fired: { "stall:3": true }, done: false }));
  const t = manualTimers(), a = watch(w, dir, t);
  w.chain.spent.set(`${txid}:0`, "a".repeat(64));
  await t.tick();
  assert.match(a.lines[0], /Watching the claim/);
  assert.doesNotMatch(a.lines[0], /ffffffffff/, "the stale watch for another txid was dropped");
  const r = await a.p;
  assert.equal(r.lost, true); assert.equal(r.spender, "a".repeat(64));
  assert.match(a.lines.join("\n"), /neither rehearsal variant.*throwaway key has leaked/);
});
