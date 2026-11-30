// scripts/claim-rehearsal.mjs run on a copy of the project whose "vendored libraries" are test stand-ins.
// Tests the rehearsal's own logic: that it passes a correct claim, and FAILS (with the right check) when signing is broken.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { containsKey, makePrevTx, p2pkhScriptFor, randomScalar, syntheticUtxos, toWif } from "../scripts/rehearsal-lib.mjs";
import { parseTx } from "../scripts/tx-verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, "..");
const sha = (b) => createHash("sha256").update(b).digest("hex");

function makeTree({ vendor = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kp-rehearse-"));
  fs.mkdirSync(path.join(tmp, "app"), { recursive: true }); fs.mkdirSync(path.join(tmp, "scripts"));
  fs.cpSync(path.join(root, "app", "src"), path.join(tmp, "app", "src"), { recursive: true });
  fs.copyFileSync(path.join(root, "app", "package.json"), path.join(tmp, "app", "package.json"));
  for (const f of ["tx-verify.mjs", "rehearsal-lib.mjs", "claim-rehearsal.mjs"]) fs.copyFileSync(path.join(root, "scripts", f), path.join(tmp, "scripts", f));
  if (vendor) {
    const vdir = path.join(tmp, "app", "vendor"); fs.mkdirSync(vdir);
    const sub = (t) => t.replaceAll("__SECP__", pathToFileURL(path.join(tmp, "app", "src", "reference", "secp.js")).href).replaceAll("__TXV__", pathToFileURL(path.join(tmp, "scripts", "tx-verify.mjs")).href);
    const bundles = {};
    for (const f of ["btc-signer.js", "scure-base.js", "nostr-tools.js"]) {
      const bytes = Buffer.from(sub(fs.readFileSync(path.join(here, "fixtures", "standin-vendor", f), "utf8")));
      fs.writeFileSync(path.join(vdir, f), bytes); bundles[f] = { sha256: sha(bytes), bytes: bytes.length };
    }
    fs.writeFileSync(path.join(vdir, "MANIFEST.json"), JSON.stringify({ schema: 1, pinned: { "@scure/btc-signer": "stand-in" }, bundles }));
  }
  return tmp;
}
const run = (tmp, args = ["--json"], env = {}) => {
  const r = spawnSync(process.execPath, [path.join(tmp, "scripts", "claim-rehearsal.mjs"), ...args],
    { env: { ...process.env, NODE_OPTIONS: `--require ${path.join(here, "fixtures", "block-net.cjs")}`, ...env }, encoding: "utf8", timeout: 180000 });
  let json = null; try { json = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { /* not JSON mode or crashed */ }
  return { ...r, json };
};
const failedNames = (j) => j.results.filter((r) => !r.ok).map((r) => `${r.name} ${r.detail}`).join(" | ");

// a throwaway claim key (its private part was discarded): the relay copy is addressed to it, like an install's own key
const TEST_NPUB = "npub18zd53elwcxcjr4jenfh3utf893h93mmdsspluqarw7mwxvlttgsskdezrh";

test("a correct claim passes every check, with every network call forbidden", () => {
  const r = run(makeTree(), ["--json", "--npub", TEST_NPUB]);
  assert.equal(r.status, 0, r.stderr + (r.json ? failedNames(r.json) : r.stdout));
  assert.equal(r.json.ok, true); assert.equal(failedNames(r.json), "");
  assert.ok(r.json.results.length >= 47, `only ${r.json.results.length} checks ran (a check was silently skipped?)`);
  const sections = new Set(r.json.results.map((x) => x.section.slice(0, 2)));
  for (const s of ["1.", "2.", "3.", "4.", "5."]) assert.ok(sections.has(s), `section ${s} missing`);
  const names = r.json.results.map((x) => x.name).join("\n");
  for (const kind of ["P2PKH", "P2SH", "P2WPKH", "P2WSH", "P2TR", "backup copy off", "addressed to this install's claim key"]) assert.ok(names.includes(kind), `no check for ${kind}`);
  assert.ok(!/default payout address|developer/.test(names), "no built-in fallback address or developer copy any more");
});

test("broken signing is caught by the rehearsal, each by the right independent check", () => {
  const cases = { highs: "strict DER, SIGHASH_ALL, and low-S", badsig: "ECDSA signature VERIFIES", extraoutput: "outputs are exactly the expected set", wrongkey: "public key hashes to the hash160" };
  for (const [bug, expected] of Object.entries(cases)) {
    const r = run(makeTree(), ["--json"], { STANDIN_BUG: bug });
    assert.equal(r.status, 1, `${bug}: the rehearsal must FAIL`);
    assert.equal(r.json.ok, false);
    assert.ok(failedNames(r.json).includes(expected), `${bug}: expected "${expected}" among: ${failedNames(r.json).slice(0, 500)}`);
  }
});

test("without vendored libraries it refuses (and says why) instead of touching a CDN", () => {
  const r = run(makeTree({ vendor: false }), []);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /npm run vendor:claim/); assert.doesNotMatch(r.stdout + r.stderr, /NETWORK ACCESS ATTEMPTED/);
  assert.match(r.stdout, /REHEARSAL FAILED/);
});

test("--dest rehearses the user's own address; human output ends with the verdict and the no-money statement", () => {
  const r = run(makeTree(), ["--dest", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"]);
  assert.equal(r.status, 0, r.stdout.slice(-1500));
  assert.match(r.stdout, /REHEARSAL PASSED/); assert.match(r.stdout, /No money was involved and nothing was sent over any network/);
  assert.match(r.stdout, /PASS {2}standard variant -> your address/);
});

test("a tampered vendored bundle stops the rehearsal at step 1", () => {
  const tmp = makeTree();
  fs.appendFileSync(path.join(tmp, "app", "vendor", "btc-signer.js"), "\n// altered\n");
  const r = run(tmp, ["--json"]);
  assert.equal(r.status, 1); assert.match(failedNames(r.json), /does not match MANIFEST|vendored/);
});

test("helpers: scanner finds the key in every plausible form and ignores unrelated text", () => {
  const k = randomScalar(), full = k.toString(16).padStart(64, "0");
  for (const form of [full, full.toUpperCase(), "0x" + full, full.replace(/^0+/, ""), k.toString(10), toWif(k), JSON.stringify({ x: full })]) assert.ok(containsKey(`prefix ${form} suffix`, k), form.slice(0, 20));
  assert.ok(!containsKey("nothing here, just a txid " + "ab".repeat(32), k));
  assert.match(toWif(1n), /^K[1-9A-HJ-NP-Za-km-z]{51}$/); assert.equal(toWif(1n), "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn");
});

test("helpers: synthetic previous transactions parse, hash to their txid and pay the throwaway script", () => {
  const k = randomScalar(); const [u] = syntheticUtxos([123456], k);
  const t = parseTx(u.prevTxHex);
  assert.equal(t.txid, u.txid); assert.equal(t.outputs[0].value, 123456n); assert.equal(Buffer.compare(t.outputs[0].script, p2pkhScriptFor(k)), 0);
  assert.notEqual(makePrevTx(p2pkhScriptFor(k), 1n).txid, makePrevTx(p2pkhScriptFor(k), 1n).txid, "each synthetic UTXO is distinct");
});

test("the no-network guard used above really blocks network access (so the 'no network' result means something)", () => {
  const code = "(async()=>{ let blocked=0; try{ await fetch('http://127.0.0.1:9/'); }catch(e){ if(/NETWORK ACCESS ATTEMPTED/.test(e.message)) blocked++; }" +
    " try{ new WebSocket('ws://127.0.0.1:9'); }catch(e){ if(/NETWORK ACCESS ATTEMPTED/.test(e.message)) blocked++; }" +
    " try{ require('node:net').connect(9,'127.0.0.1'); }catch(e){ if(/NETWORK ACCESS ATTEMPTED/.test(e.message)) blocked++; } console.log(String(blocked)); })()";
  const r = spawnSync(process.execPath, ["-e", code], { env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", NODE_OPTIONS: `--require ${path.join(here, "fixtures", "block-net.cjs")}` }, encoding: "utf8" });
  assert.equal(r.stdout.trim(), "3", r.stdout + r.stderr);
});
