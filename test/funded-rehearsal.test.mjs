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
  const chain = { txs: new Map(), spent: new Map() }, calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const m = /\/api\/tx\/([0-9a-f]{64})\/(hex|status|outspend\/(\d+))$/.exec(url);
    const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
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
  await assert.rejects(run(w, dir, ["build", "--payout", "10000", "--txid", "a".repeat(64)]), /--dest/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--payout", "500", "--txid", "a".repeat(64)]), /--payout/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--payout", "10000"]), /--txid/);
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", "a".repeat(64)]), /404|no explorer/);
  const txid = fund(w, k, 60000);
  const { r: plan, text } = await run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", txid]);
  assert.match(text, /DRY RUN: nothing was sent/);
  assert.equal(plan.feeRate, 69, "fee quotes unavailable: the floor"); assert.match(plan.feeBasis, /floor/);
  assert.equal(plan.payout, "10000"); assert.equal(plan.total, "60000");
  assert.equal(plan.standard.userAmount, 10000);
  assert.equal(plan.standard.fee + plan.standard.devAmount + 10000, 60000);
  assert.ok(plan.shield && plan.shield.address === SHIELD && plan.shield.fee > 0);
  const saved = fs.readFileSync(path.join(dir, "plan.json"), "utf8");
  assert.ok(!saved.includes(k.privHex) && !saved.includes(k.wif));
  assert.deepEqual([w.rec.slip.length, w.rec.shield.length, w.rec.published.length], [0, 0, 0]);
  // an output that is already spent is not used
  w.chain.spent.set(`${txid}:0`, "f".repeat(64));
  await assert.rejects(run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", txid]), /no unspent output/);
});

test("submit: refused without the explicit flag; with it, both pools get verified transactions and the relay copy says rehearsal", async () => {
  const w = world(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "kp-fr-"));
  const { r: k } = await run(w, dir, ["key"]);
  const txid = fund(w, k, 60000);
  const { r: plan } = await run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", txid, "--fee", "80"]);
  assert.equal(plan.feeRate, 80);
  await assert.rejects(run(w, dir, ["submit"]), /--yes-spend-real-bitcoin/);
  assert.equal(w.rec.slip.length + w.rec.shield.length + w.rec.published.length, 0);

  const { r, text } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.equal(w.rec.slip.length, 1); assert.equal(w.rec.shield.length, 1); assert.equal(w.rec.published.length, 1);
  const std = parseTx(w.rec.slip[0]), sh = parseTx(w.rec.shield[0]);
  assert.deepEqual(std.inputs.map((i) => i.txid), [txid]); assert.deepEqual(sh.inputs.map((i) => i.txid), [txid]);
  assert.equal(std.outputs[0].value, 10000n); assert.equal(sh.outputs[0].value, 10000n);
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
  await run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", txid]);
  const planPath = path.join(dir, "plan.json"), good = fs.readFileSync(planPath, "utf8");

  const tampered = JSON.parse(good); tampered.payout = "20000"; fs.writeFileSync(planPath, JSON.stringify(tampered));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /inconsistent/);
  // consistent, but not what the production builder makes: Slipstream is refused, and the Shield variant (which pays the
  // planned payout) is the only thing sent
  const moved = JSON.parse(good); moved.standard.devAmount -= 100; moved.standard.fee += 100; fs.writeFileSync(planPath, JSON.stringify(moved));
  const { r } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.equal(w.rec.slip.length, 0, "a standard variant that differs from the plan never reaches Slipstream");
  assert.match(r.result.tier1.slipstream.error, /refused|FAILED/);
  assert.equal(w.rec.shield.length, 1); assert.equal(parseTx(w.rec.shield[0]).outputs[0].value, 10000n);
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
  await run(w, dir, ["build", "--dest", DEST, "--payout", "10000", "--txid", txid]);
  const planPath = path.join(dir, "plan.json"), good = fs.readFileSync(planPath, "utf8");
  const bad = JSON.parse(good); bad.standard.devAmount -= 100; fs.writeFileSync(planPath, JSON.stringify(bad));
  await assert.rejects(run(w, dir, ["submit", "--yes-spend-real-bitcoin"]), /inconsistent/);
  fs.writeFileSync(planPath, good);
  // builders that pay the finder one sat less (the difference going to the developer output)
  const { buildSignedTx, buildShieldTx } = await import(pathToFileURL(path.join(tree, "app", "src", "prize-claim.js")).href);
  w.deps.buildStandard = (o) => buildSignedTx({ ...o, userPayoutSats: BigInt(o.userPayoutSats) - 1n });
  w.deps.buildShield = (o) => buildShieldTx({ ...o, userPayoutSats: BigInt(o.userPayoutSats) - 1n });
  const { r } = await run(w, dir, ["submit", "--yes-spend-real-bitcoin"]);
  assert.deepEqual([w.rec.slip.length, w.rec.shield.length, w.rec.published.length], [0, 0, 0]);
  assert.match(r.result.tier1.slipstream.error, /FAILED independent verification/);
  assert.match(r.result.tier1.shield.error, /FAILED independent verification/);
});

