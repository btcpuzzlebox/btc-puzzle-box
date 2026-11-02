#!/usr/bin/env node
// Bundles the claim's third-party libraries into app/vendor so that no third-party code is fetched when a key is found.
//
//   node scripts/vendor-claim-libs.mjs            build app/vendor/*.js and MANIFEST.json (needs network + npm, once)
//   node scripts/vendor-claim-libs.mjs --check    rebuild in a temp dir and compare with what is in app/vendor: proves the
//                                                 committed bundles are exactly what these pinned packages produce
//
// What it does: installs EXACT pinned versions into a temp directory (no install scripts), refuses to continue if the
// lockfile resolved anything differently, bundles each library with a pinned esbuild into one self-contained ES module,
// and records the SHA-256 of every bundle plus the registry integrity hash of every package in MANIFEST.json.
// Commit app/vendor afterwards. Re-running it should reproduce identical hashes.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PINNED, ESBUILD_VERSION, BUNDLES, sha256Hex, listLockedPackages, checkInstalled, buildManifest, sameBundles } from "./vendor-lib.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = path.join(root, "app", "vendor");
const checkOnly = process.argv.includes("--check");
const die = (m) => { console.error(`\nERROR: ${m}`); process.exit(1); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kp-vendor-"));
try {
  fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "kp-vendor-build", private: true, type: "module" }));
  const specs = [...Object.entries(PINNED).map(([n, v]) => `${n}@${v}`), `esbuild@${ESBUILD_VERSION}`];
  console.log(`Installing exact versions into a temp directory:\n  ${specs.join("\n  ")}`);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const r = spawnSync(npm, ["install", "--save-exact", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", ...specs], { cwd: tmp, stdio: "inherit" });
  if (r.status !== 0) die("npm install failed (is the network reachable?). Nothing was changed.");

  const lock = JSON.parse(fs.readFileSync(path.join(tmp, "package-lock.json"), "utf8"));
  const packages = listLockedPackages(lock);
  const problems = checkInstalled(packages);
  if (problems.length) die(`the installed packages are not what is pinned:\n  - ${problems.join("\n  - ")}`);
  const esb = packages.find((p) => p.path === "node_modules/esbuild");
  if (!esb || esb.version !== ESBUILD_VERSION) die(`esbuild resolved to ${esb && esb.version}, expected ${ESBUILD_VERSION}`);

  const esbuildMod = await import(pathToFileURL(path.join(tmp, "node_modules", "esbuild", "lib", "main.js")).href);
  const build = (esbuildMod.build || esbuildMod.default.build);
  const built = {};
  for (const b of BUNDLES) {
    const entry = path.join(tmp, `entry-${b.file}`);
    fs.writeFileSync(entry, b.entry);
    const res = await build({
      entryPoints: [entry], bundle: true, format: "esm", platform: "browser", target: "es2022", minify: false,
      legalComments: "inline", write: false, logLevel: "warning", absWorkingDir: tmp,
      banner: { js: `// Vendored by scripts/vendor-claim-libs.mjs: ${b.pkg}@${PINNED[b.pkg]} (bundled with esbuild ${ESBUILD_VERSION}). Do not edit.` },
    });
    const bytes = Buffer.from(res.outputFiles[0].contents);
    built[b.file] = { bytes };
    console.log(`  bundled ${b.file}: ${bytes.length} bytes, sha256 ${sha256Hex(bytes).slice(0, 16)}...`);
  }
  const bundleInfo = Object.fromEntries(Object.entries(built).map(([f, { bytes }]) => [f, { sha256: sha256Hex(bytes), bytes: bytes.length }]));
  const manifest = buildManifest({ packages, bundles: bundleInfo, esbuildVersion: ESBUILD_VERSION, node: process.version, now: new Date().toISOString() });

  if (checkOnly) {
    let existing;
    try { existing = JSON.parse(fs.readFileSync(path.join(vendorDir, "MANIFEST.json"), "utf8")); } catch { die("app/vendor/MANIFEST.json is missing or unreadable (run without --check first)"); }
    const cmp = sameBundles(existing, manifest);
    // also compare the files actually on disk, not just the manifest
    const disk = BUNDLES.filter((b) => { try { return sha256Hex(fs.readFileSync(path.join(vendorDir, b.file))) !== bundleInfo[b.file].sha256; } catch { return true; } }).map((b) => `${b.file} on disk differs from a fresh build`);
    if (cmp.ok && disk.length === 0) { console.log("\nOK: app/vendor matches a fresh build of the pinned packages, byte for byte."); process.exit(0); }
    die(`app/vendor does NOT match a fresh build:\n  - ${[...cmp.diff, ...disk].join("\n  - ")}`);
  }

  fs.mkdirSync(vendorDir, { recursive: true });
  for (const [file, { bytes }] of Object.entries(built)) fs.writeFileSync(path.join(vendorDir, file), bytes);
  fs.writeFileSync(path.join(vendorDir, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`\nWrote app/vendor/ (${Object.keys(built).length} bundles + MANIFEST.json).`);
  console.log("Next: restart the app (the startup log should say 'Claim libraries: vendored and verified') and COMMIT app/vendor.");
  console.log("Later, to audit them:  npm run vendor:check");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
