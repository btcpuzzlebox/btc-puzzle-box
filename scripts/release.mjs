#!/usr/bin/env node
// One command for a release:  npm run release -- 4.29.0
//
//   0. the release notes: CHANGELOG.md must have a "## x.y.z" section; it becomes dist/RELEASE-NOTES.md
//   1. checks it is safe to start: the project identity (git author BTC Puzzle Box, the btcpuzzlebox remote, never a
//      personal account), branch main, no uncommitted changes, main equal to origin/main, a new version number,
//      Wine present (for the Windows installer), the Windows CUDA worker in native/build/ (from the CI job)
//   2. empties dist/, so it ends up holding this release's files and nothing older
//   3. checks out HEAD into a fresh git worktree in a temp folder and builds there, never in this working tree: an
//      edit made here while the release builds (an editor, another session) can't end up in the installers. The
//      checkout gets node_modules and the Windows workers copied in, as they are not in git.
//   4. there: sets the version in package.json and package-lock.json, npm test, builds Linux (.deb, AppImage) and
//      Windows (installer, zip), checks the four files are there and the .deb carries the new version
//   5. writes SHA256SUMS and signs it (gpg asks for the passphrase itself), verifies both, copies the files to dist/
//   6. commits "x.y.z" in the worktree, tags vx.y.z, pushes it as main and the tag through the btcpuzzlebox remote,
//      then moves this checkout's main up to it (edits made here meanwhile are carried across, git merge --autostash)
//
//   npm run release -- 4.29.0 --build-only    steps 1-5 without signing, committing, tagging or pushing (a trial run)
//
// It never publishes the GitHub release and never runs gh: the gh CLI on this computer may be logged in as another
// account. It prints the files and the command instead, to run once gh is logged in as btcpuzzlebox.
// A failure before the commit leaves this working tree as it was; the worktree is removed either way, unless the
// version commit was made and not pushed (then it says where it is).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeSums, releaseFiles } from "./release-sums.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const IDENTITY = { name: "BTC Puzzle Box", email: "btcpuzzlebox@proton.me", remote: /^git@github-btcpuzzlebox:btcpuzzlebox\/btc-puzzle-box(\.git)?$/ };

// built by the Windows CUDA worker job (GitHub Actions), not in git: copied into the release checkout
// (the AMD sensor helper too: without it AMD GPUs on Windows get no temperature, so Smooth mode cannot ease them)
// (puzzlebox-cpu.exe is the portable CPU build: the processor as a search device, and the only one on a computer with no GPU)
export const WIN_WORKERS = ["puzzlebox-cuda.exe", "puzzlebox-vulkan.exe", "puzzlebox-cpu.exe", "puzzlebox-amdsensors.exe"];

const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

// Every release page ends with the web page, so the release links back to it.
export const SITE_LINE = "Web page: <https://btcpuzzlebox.github.io/btc-puzzle-box/> ([Puzzle 71](https://btcpuzzlebox.github.io/btc-puzzle-box/puzzle-71/), [kangaroo mode](https://btcpuzzlebox.github.io/btc-puzzle-box/kangaroo/), [FAQ](https://btcpuzzlebox.github.io/btc-puzzle-box/faq/))";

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
// A trial run (buildOnly) builds HEAD without committing anything, so it doesn't need release notes or a clean tree.
export function preflight({ version, current, sh, buildOnly = false, exists = (f) => fs.existsSync(path.join(ROOT, f)),
  changelog = () => { try { return fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"); } catch { return ""; } } }) {
  const no = [];
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) return [`give the new version as x.y.z (got "${version || ""}")`];
  if (cmp(version, current) <= 0) no.push(`${version} is not newer than the current ${current}`);
  if (sh("git", ["config", "user.name"]) !== IDENTITY.name || sh("git", ["config", "user.email"]) !== IDENTITY.email)
    no.push(`git must commit as "${IDENTITY.name} <${IDENTITY.email}>" (git config user.name / user.email), never a personal account`);
  if (!IDENTITY.remote.test(sh("git", ["remote", "get-url", "origin"]) || "")) no.push("origin must be git@github-btcpuzzlebox:btcpuzzlebox/btc-puzzle-box.git (the btcpuzzlebox SSH key)");
  if (sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") no.push("switch to main first");
  if (!buildOnly && sh("git", ["status", "--porcelain", "--untracked-files=no"])) no.push("commit or stash your changes first");
  if (sh("git", ["tag", "--list", `v${version}`])) no.push(`tag v${version} already exists`);
  const local = sh("git", ["rev-parse", "main"]), remote = sh("git", ["rev-parse", "origin/main"]);
  if (!local || local !== remote) no.push("main must equal origin/main (push or pull first)");
  if (sh("which", ["wine"]) === null) no.push("Wine is needed for the Windows installer: sudo apt install wine64");
  // the Linux packages carry the Vulkan worker (AMD and Intel GPUs) too: its shaders are compiled at build time
  if (sh("which", ["glslangValidator"]) === null || sh("which", ["spirv-val"]) === null)
    no.push("the Vulkan worker needs its build tools: sudo apt install glslang-tools spirv-tools libvulkan-dev");
  // without it the Windows packages would quietly be WebGPU only (no CUDA engine, no vanity search)
  if (!buildOnly && !releaseNotes(changelog(), version)) no.push(`CHANGELOG.md has no "## ${version}" section: write the release notes first (rename "Unreleased" to ${version} and commit)`);
  for (const w of WIN_WORKERS)
    if (!exists(`native/build/${w}`)) no.push(`native/build/${w} is missing: download it from the latest Windows CUDA worker run (GitHub Actions) first`);
  return no;
}

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${[cmd, ...args].join(" ")}${opts.cwd && opts.cwd !== ROOT ? `   (in ${opts.cwd})` : ""}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
}
const sh = (cmd, args, cwd = ROOT) => { const r = spawnSync(cmd, args, { cwd, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };

// dist/ empty before a release starts: whatever is in it afterwards came from this release
export function clearDist(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

async function main() {
  const args = process.argv.slice(2);
  const buildOnly = args.includes("--build-only");
  const version = args.find((a) => !a.startsWith("--"));
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  sh("git", ["fetch", "origin", "main"]);
  const no = preflight({ version, current, sh, buildOnly });
  if (no.length) { console.error(`Not releasing:\n- ${no.join("\n- ")}`); process.exit(1); }

  const dist = path.join(ROOT, "dist");
  clearDist(dist);
  console.log("Emptied dist/.");
  const head = sh("git", ["rev-parse", "HEAD"]);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), `btc-puzzle-box-${version}-`));
  const at = { cwd: wt };
  let committed = false, keep = false;
  try {
    run("git", ["worktree", "add", "--detach", wt, head]);
    run("cp", ["-a", path.join(ROOT, "node_modules"), wt]);
    fs.mkdirSync(path.join(wt, "native", "build"), { recursive: true });
    for (const w of WIN_WORKERS) fs.copyFileSync(path.join(ROOT, "native", "build", w), path.join(wt, "native", "build", w));

    run("npm", ["version", version, "--no-git-tag-version"], at);
    run("npm", ["test"], at);
    run("npm", ["run", "dist"], at);
    run("npx", ["--no-install", "electron-builder", "--win", "zip", "nsis"], at);
    const built = path.join(wt, "dist");
    const files = releaseFiles(built, version);
    if (files.length !== 4) throw new Error(`expected 4 release files for ${version} in the build's dist/, found: ${files.join(", ") || "none"}`);
    // GitHub turns spaces into dots on upload, and SHA256SUMS would then name a file nobody has
    const spaced = files.filter((f) => /\s/.test(f));
    if (spaced.length) throw new Error(`release file names must have no spaces (GitHub renames them): ${spaced.join(", ")}`);
    const deb = files.find((f) => f.endsWith(".deb"));
    if (sh("dpkg-deb", ["-f", path.join(built, deb), "Version"]) !== version) throw new Error(`${deb} does not carry version ${version}`);
    writeSums({ dir: built, version, sign: !buildOnly, key: IDENTITY.email });
    const notes = releaseNotes(fs.readFileSync(path.join(wt, "CHANGELOG.md"), "utf8"), version);
    if (notes) fs.writeFileSync(path.join(built, "RELEASE-NOTES.md"), `${notes}\n\n${SITE_LINE}\n`);
    if (!buildOnly) run("gpg", ["--verify", "SHA256SUMS.asc", "SHA256SUMS"], { cwd: built });
    run("sha256sum", ["--check", "--ignore-missing", "SHA256SUMS"], { cwd: built });
    // the files only, not the build's unpacked app folders
    for (const f of fs.readdirSync(built, { withFileTypes: true })) if (f.isFile()) fs.copyFileSync(path.join(built, f.name), path.join(dist, f.name));
    run("sha256sum", ["--check", "--ignore-missing", "SHA256SUMS"], { cwd: dist });
    if (buildOnly) { console.log(`\nTrial build of ${version} (from ${head.slice(0, 7)}) is in dist/: not signed, committed, tagged or pushed.`); return; }

    run("git", ["add", "package.json", "package-lock.json"], at);
    run("git", ["commit", "-m", version], at);
    committed = true;
    const commit = sh("git", ["rev-parse", "HEAD"], wt);
    run("git", ["tag", "-a", `v${version}`, "-m", `BTC Puzzle Box ${version}`, commit]);
    run("git", ["push", "origin", `${commit}:refs/heads/main`, `v${version}`]);
    // this checkout's main catches up; edits made here while the release built are carried across
    const ff = spawnSync("git", ["merge", "--ff-only", "--autostash", commit], { cwd: ROOT, stdio: "inherit" });
    const behind = ff.status !== 0 ? `\nThis checkout's main did not move to ${version}: run  git pull --ff-only  here.` : "";
    const all = [...files, "SHA256SUMS", "SHA256SUMS.asc"];
    console.log(`\nReleased ${version}: committed, tagged v${version} and pushed as BTC Puzzle Box.${behind}\n` +
      `Not published on GitHub (this script never uses gh). Upload these from dist/:\n  ${all.join("\n  ")}\n` +
      `With gh logged in as btcpuzzlebox (check: gh auth status), from dist/:\n` +
      `  gh release create v${version} --repo btcpuzzlebox/btc-puzzle-box --draft --title "${version}" --notes-file RELEASE-NOTES.md ${all.map((f) => JSON.stringify(f)).join(" ")}`);
  } catch (e) {
    console.error(`\nRelease stopped: ${e.message}`);
    // sh answers null when the commit is not on origin/main yet (not pushed): then the worktree is all that has it
    if (committed && sh("git", ["merge-base", "--is-ancestor", sh("git", ["rev-parse", "HEAD"], wt) || "HEAD", "origin/main"]) === null) {
      keep = true;
      console.error(`The version commit is in the worktree ${wt}: finish the tag and push by hand from there, then git worktree remove it.`);
    } else console.error("Nothing was committed: this working tree is as it was.");
    process.exitCode = 1;
  } finally {
    if (!keep) {
      spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: ROOT });
      fs.rmSync(wt, { recursive: true, force: true });
      spawnSync("git", ["worktree", "prune"], { cwd: ROOT });
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
