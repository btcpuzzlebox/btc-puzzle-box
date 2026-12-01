#!/usr/bin/env node
// Proof of the kangaroo search, end to end, on a puzzle that is already solved: runs the app's own main-process code
// (EnginePool + KangarooRunner + the CUDA worker, every GPU) on puzzle #75's public key, then checks the key it finds
// against the puzzle's address. Expected work ~1.4*2^37 jumps (~2^37.5): several minutes at ~500 M jumps/s on one RTX 4050.
//
//   node scripts/kangaroo-proof.mjs [--puzzle 75] [--bin native/build/puzzlebox-cuda] [--dir <store folder>]
//
// Nothing is sent anywhere. The store goes to a temporary folder unless --dir is given (then a stopped run resumes).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { EnginePool, listDevices } = require(path.join(root, "electron", "engine-pool.js"));
const { KangarooRunner } = require(path.join(root, "electron", "kangaroo-runner.js"));
const { PUZZLE_PUBKEYS } = await import(path.join(root, "app", "src", "puzzle-pubkeys.js"));
const { puzzleRange } = await import(path.join(root, "app", "src", "puzzles.js"));
const { privToAddress } = await import(path.join(root, "app", "src", "reference", "address.js"));

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const n = Number(arg("--puzzle", "75")), bin = path.resolve(root, arg("--bin", "native/build/puzzlebox-cuda"));
const dir = arg("--dir") ? path.resolve(arg("--dir")) : fs.mkdtempSync(path.join(os.tmpdir(), "kangaroo-proof-"));
const p = PUZZLE_PUBKEYS.get(n);
if (!p) { console.error(`puzzle #${n} has no stored public key`); process.exit(2); }
const [start, end] = puzzleRange(n);

const devices = await listDevices(bin);
console.log(`puzzle #${n} (${p.address}), range 2^${n - 1}..2^${n} - 1, GPUs: ${devices.map((d) => d.name).join(", ")}`);
const pool = new EnginePool({ bin, devices, log: () => {}, statsEveryMs: 0 });
await pool.start();
for (let i = 0; i < 1200 && !pool.gpuList().every((g) => g.state === "ready" || g.state === "failed"); i++) await new Promise((r) => setTimeout(r, 100));
const runner = new KangarooRunner({ pool, dir, log: (l) => console.log(l) });
const t0 = Date.now();
let lastLog = 0;
const done = new Promise((resolve) => pool.on("event", (m) => {
  if (m.ev === "kstats" && Date.now() - lastLog > 30000) {
    lastLog = Date.now();
    console.log(`${Math.round((Date.now() - t0) / 1000)}s: ${(Number(m.jumpsAll) / 1e9).toFixed(1)} G jumps (${(m.fraction * 100).toFixed(1)}% of expected), ${(m.rate / 1e6).toFixed(0)} M jumps/s, ${m.dps} DPs`);
  }
  if (m.ev === "hit") resolve(m);
  if (m.ev === "fatal") { console.error("FATAL", m.msg); resolve(null); }
}));
const st = await runner.start({ puzzle: n, pubkey: p.pubkey, start, end });
console.log(`kangaroos ${st.kangaroos}, dp ${st.dpBits}, expected ~${(Number(st.expected) / 1e9).toFixed(0)} G jumps, store ${dir}`);
const hit = await done;
if (!hit) { await pool.shutdown(); process.exit(1); }
const k = BigInt("0x" + hit.priv), addr = await privToAddress(k);
console.log(`\nkey found after ${Math.round((Date.now() - t0) / 1000)} s: 0x${hit.priv}`);
console.log(`its address: ${addr} ${addr === p.address ? "== puzzle #" + n + "'s address: PROOF OK" : "!= " + p.address + ": WRONG"}`);
await pool.shutdown();
process.exit(addr === p.address ? 0 : 1);
