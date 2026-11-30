#!/usr/bin/env node
// Release files for the current version: dist/SHA256SUMS lists the SHA-256 of its .deb, AppImage and Windows installer and zip, so anyone who
// downloads them can check they are intact (`sha256sum --check --ignore-missing SHA256SUMS`). With --sign it also
// writes dist/SHA256SUMS.asc, an armored detached GPG signature of that list, made with your release key
// (--key <id or email>, or RELEASE_GPG_KEY; gpg asks for the passphrase itself, this script never sees it).
//
//   npm run release:sums                 checksums only
//   npm run release:sums -- --sign       checksums + signature (default key: btcpuzzlebox@proton.me)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export const releaseFiles = (dir, version) => {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  // Linux: .deb and AppImage; Windows: the installer (.exe) and the zip. Not the build's own side files (.blockmap, uninstaller).
  return names.filter((n) => n.includes(version) && /\.(deb|AppImage|exe|zip)$/.test(n) && !n.includes("__uninstaller")).sort();
};

export const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// the format sha256sum --check reads: "<hex>  <name>" (two spaces: text mode)
export const sumsText = (dir, names) => names.map((n) => `${sha256(path.join(dir, n))}  ${n}`).join("\n") + "\n";

export function writeSums({ dir = path.join(ROOT, "dist"), version, sign = false, key, run = spawnSync, out = console.log } = {}) {
  const names = releaseFiles(dir, version);
  if (!names.length) throw new Error(`no .deb or AppImage for version ${version} in ${dir}: build them first (npm run dist)`);
  const sums = path.join(dir, "SHA256SUMS");
  fs.writeFileSync(sums, sumsText(dir, names));
  out(`${sums}:\n${fs.readFileSync(sums, "utf8")}`);
  const asc = `${sums}.asc`;
  // a signature from an earlier run signs the old list: it would fail gpg --verify, so it never outlives a new list
  let stale = false;
  try { fs.unlinkSync(asc); stale = true; } catch { /* none */ }
  if (!sign && stale) out(`removed ${path.basename(asc)}: it signed the previous list (run with --sign to sign this one)`);
  if (sign) {
    const r = run("gpg", ["--armor", "--detach-sign", "--local-user", key, "--output", asc, sums], { stdio: "inherit" });
    if (!r || r.status !== 0) throw new Error(`gpg could not sign with "${key}" (is the key in your keyring? gpg --list-secret-keys)`);
    out(`signed: ${asc} (check: gpg --verify ${path.basename(asc)} SHA256SUMS)`);
  }
  return { names, sums };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  try {
    writeSums({ version, sign: args.includes("--sign"), key: opt("--key") || process.env.RELEASE_GPG_KEY || "btcpuzzlebox@proton.me" });
  } catch (e) { console.error(e.message); process.exit(1); }
}
