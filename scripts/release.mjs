#!/usr/bin/env node
// One command for a release:  npm run release -- 4.29.0
//
//   0. the release notes: CHANGELOG.md must have a "## x.y.z" section; it becomes dist/RELEASE-NOTES.md
//   1. checks it is safe to start: the project identity (git author BTC Puzzle Box, the btcpuzzlebox remote, never a
//      personal account), branch master, no uncommitted changes, master equal to origin/main, a new version number,
//      Wine present (for the Windows installer), the Windows CUDA worker in native/build/ (from the CI job)
//   2. sets the version in package.json and package-lock.json
//   3. npm test
//   4. builds Linux (.deb, AppImage) and Windows (installer, zip)
//   5. checks the four files are there and the .deb carries the new version
//   6. writes SHA256SUMS and signs it (gpg asks for the passphrase itself), then verifies both
//   7. commits "x.y.z", tags vx.y.z, pushes master:main and the tag through the btcpuzzlebox remote
//
// It never publishes the GitHub release and never runs gh: the gh CLI on this computer may be logged in as another
// account. It prints the files and the command instead, to run once gh is logged in as btcpuzzlebox.
// A failure before the commit puts package.json and package-lock.json back as they were.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeSums, releaseFiles } from "./release-sums.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const IDENTITY = { name: "BTC Puzzle Box", email: "btcpuzzlebox@proton.me", remote: /^git@github-btcpuzzlebox:btcpuzzlebox\/btc-puzzle-box(\.git)?$/ };

const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

// The notes for one version: its "## x.y.z" section of CHANGELOG.md, without the heading (null when there is none).
export function releaseNotes(changelog, version) {
  const lines = String(changelog || "").split("\n");
  const at = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^## /.test(l));
  const body = lines.slice(at + 1, end < 0 ? undefined : end).join("\n").replace(/\n*Earlier versions:.*$/s, "").trim();
  return body || null;
}

// Every reason not to start, as plain sentences (empty: go). `sh(cmd, args)` returns trimmed stdout, or null on failure.
export function preflight({ version, current, sh, exists = (f) => fs.existsSync(path.join(ROOT, f)),
  changelog = () => { try { return fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"); } catch { return ""; } } }) {
  const no = [];
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) return [`give the new version as x.y.z (got "${version || ""}")`];
  if (cmp(version, current) <= 0) no.push(`${version} is not newer than the current ${current}`);
  if (sh("git", ["config", "user.name"]) !== IDENTITY.name || sh("git", ["config", "user.email"]) !== IDENTITY.email)
    no.push(`git must commit as "${IDENTITY.name} <${IDENTITY.email}>" (git config user.name / user.email), never a personal account`);
  if (!IDENTITY.remote.test(sh("git", ["remote", "get-url", "origin"]) || "")) no.push("origin must be git@github-btcpuzzlebox:btcpuzzlebox/btc-puzzle-box.git (the btcpuzzlebox SSH key)");
  if (sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]) !== "master") no.push("switch to master first");
  if (sh("git", ["status", "--porcelain", "--untracked-files=no"])) no.push("commit or stash your changes first");
  if (sh("git", ["tag", "--list", `v${version}`])) no.push(`tag v${version} already exists`);
  const local = sh("git", ["rev-parse", "master"]), remote = sh("git", ["rev-parse", "origin/main"]);
  if (!local || local !== remote) no.push("master must equal origin/main (push or pull first)");
  if (sh("which", ["wine"]) === null) no.push("Wine is needed for the Windows installer: sudo apt install wine64");
  // the Linux packages carry the Vulkan worker (AMD and Intel GPUs) too: its shaders are compiled at build time
  if (sh("which", ["glslangValidator"]) === null || sh("which", ["spirv-val"]) === null)
    no.push("the Vulkan worker needs its build tools: sudo apt install glslang-tools spirv-tools libvulkan-dev");
  // without it the Windows packages would quietly be WebGPU only (no CUDA engine, no vanity search)
  if (!releaseNotes(changelog(), version)) no.push(`CHANGELOG.md has no "## ${version}" section: write the release notes first (rename "Unreleased" to ${version} and commit)`);
  for (const w of ["puzzlebox-cuda.exe", "puzzlebox-vulkan.exe"])
    if (!exists(`native/build/${w}`)) no.push(`native/build/${w} is missing: download it from the latest Windows CUDA worker run (GitHub Actions) first`);
  return no;
}

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${[cmd, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
}
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };

async function main() {
  const version = process.argv[2];
  const pkgFile = path.join(ROOT, "package.json");
  const current = JSON.parse(fs.readFileSync(pkgFile, "utf8")).version;
  sh("git", ["fetch", "origin", "main"]);
  const no = preflight({ version, current, sh });
  if (no.length) { console.error(`Not releasing:\n- ${no.join("\n- ")}`); process.exit(1); }

  let committed = false;
  try {
    run("npm", ["version", version, "--no-git-tag-version"]);
    run("npm", ["test"]);
    run("npm", ["run", "dist"]);
    run("npx", ["--no-install", "electron-builder", "--win", "zip", "nsis"]);
    const dist = path.join(ROOT, "dist");
    const files = releaseFiles(dist, version);
    if (files.length !== 4) throw new Error(`expected 4 release files for ${version} in dist/, found: ${files.join(", ") || "none"}`);
    // GitHub turns spaces into dots on upload, and SHA256SUMS would then name a file nobody has
    const spaced = files.filter((f) => /\s/.test(f));
    if (spaced.length) throw new Error(`release file names must have no spaces (GitHub renames them): ${spaced.join(", ")}`);
    const deb = files.find((f) => f.endsWith(".deb"));
    if (sh("dpkg-deb", ["-f", path.join(dist, deb), "Version"]) !== version) throw new Error(`${deb} does not carry version ${version}`);
    writeSums({ dir: dist, version, sign: true, key: IDENTITY.email });
    fs.writeFileSync(path.join(dist, "RELEASE-NOTES.md"), `${releaseNotes(fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), version)}\n`);
    run("gpg", ["--verify", "SHA256SUMS.asc", "SHA256SUMS"], { cwd: dist });
    run("sha256sum", ["--check", "--ignore-missing", "SHA256SUMS"], { cwd: dist });
    run("git", ["add", "package.json", "package-lock.json"]);
    run("git", ["commit", "-m", version]);
    committed = true;
    run("git", ["tag", "-a", `v${version}`, "-m", `BTC Puzzle Box ${version}`]);
    run("git", ["push", "origin", "master:main", `v${version}`]);
    console.log(`\nReleased ${version}: committed, tagged v${version} and pushed as BTC Puzzle Box.\n` +
      `Not published on GitHub (this script never uses gh). Upload these from dist/:\n  ${[...files, "SHA256SUMS", "SHA256SUMS.asc"].join("\n  ")}\n` +
      `With gh logged in as btcpuzzlebox (check: gh auth status), from dist/:\n` +
      `  gh release create v${version} --repo btcpuzzlebox/btc-puzzle-box --draft --title "${version}" --notes-file RELEASE-NOTES.md ${[...files, "SHA256SUMS", "SHA256SUMS.asc"].map((f) => JSON.stringify(f)).join(" ")}`);
  } catch (e) {
    console.error(`\nRelease stopped: ${e.message}`);
    if (!committed) { sh("git", ["checkout", "--", "package.json", "package-lock.json"]); console.error("package.json and package-lock.json are back as they were."); }
    else console.error("The version commit exists locally; finish the tag and push by hand.");
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
