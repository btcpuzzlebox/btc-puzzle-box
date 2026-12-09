// scripts/release-sums.mjs: SHA256SUMS for the current version's packages, in the format sha256sum --check reads,
// and a GPG detached signature only when asked (gpg is faked here).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { writeSums, releaseFiles } from "../scripts/release-sums.mjs";
import { WIN_WORKERS } from "../scripts/release.mjs";

const dist = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "kp-dist-"));
  fs.writeFileSync(path.join(d, "btc-puzzle-box_9.1.0_amd64.deb"), "deb bytes");
  fs.writeFileSync(path.join(d, "btc-puzzle-box-9.1.0-x86_64.AppImage"), "appimage bytes");
  fs.writeFileSync(path.join(d, "btc-puzzle-box-9.1.0-setup.exe"), "installer bytes");
  fs.writeFileSync(path.join(d, "btc-puzzle-box-9.1.0-setup.exe.blockmap"), "blockmap");
  fs.writeFileSync(path.join(d, "btc-puzzle-box-9.1.0-setup.__uninstaller.exe"), "uninstaller");
  fs.writeFileSync(path.join(d, "btc-puzzle-box-9.1.0-win-x64.zip"), "zip bytes");
  fs.writeFileSync(path.join(d, "btc-puzzle-box_9.0.0_amd64.deb"), "old");
  fs.writeFileSync(path.join(d, "builder-debug.yml"), "x");
  return d;
};

test("checksums cover exactly this version's packages and pass sha256sum --check", () => {
  const d = dist();
  assert.deepEqual(releaseFiles(d, "9.1.0"), ["btc-puzzle-box-9.1.0-setup.exe", "btc-puzzle-box-9.1.0-win-x64.zip", "btc-puzzle-box-9.1.0-x86_64.AppImage", "btc-puzzle-box_9.1.0_amd64.deb"]);
  writeSums({ dir: d, version: "9.1.0", out: () => {} });
  const text = fs.readFileSync(path.join(d, "SHA256SUMS"), "utf8");
  assert.equal(text.trim().split("\n").length, 4); assert.ok(!text.includes("9.0.0"));
  assert.match(execFileSync("sha256sum", ["--check", "SHA256SUMS"], { cwd: d, encoding: "utf8" }), /OK\n.*OK/);
  fs.writeFileSync(path.join(d, "btc-puzzle-box_9.1.0_amd64.deb"), "tampered");
  assert.throws(() => execFileSync("sha256sum", ["--check", "SHA256SUMS"], { cwd: d, stdio: "pipe" }));
  assert.throws(() => writeSums({ dir: d, version: "1.2.3", out: () => {} }), /build them first/);
});

test("--sign: gpg makes an armored detached signature with the release key; a failure is reported", () => {
  const d = dist(), calls = [];
  writeSums({ dir: d, version: "9.1.0", sign: true, key: "btcpuzzlebox@proton.me", out: () => {}, run: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; } });
  assert.deepEqual(calls[0], ["gpg", "--armor", "--detach-sign", "--local-user", "btcpuzzlebox@proton.me", "--output", path.join(d, "SHA256SUMS.asc"), path.join(d, "SHA256SUMS")]);
  assert.throws(() => writeSums({ dir: d, version: "9.1.0", sign: true, key: "nobody", out: () => {}, run: () => ({ status: 2 }) }), /could not sign with "nobody"/);
});

test("without --sign, a signature left from an earlier run is removed (it would not verify the new list)", () => {
  const d = dist();
  fs.writeFileSync(path.join(d, "SHA256SUMS.asc"), "old signature");
  const lines = [];
  writeSums({ dir: d, version: "9.1.0", out: (l) => lines.push(l) });
  assert.ok(!fs.existsSync(path.join(d, "SHA256SUMS.asc")));
  assert.ok(lines.some((l) => /removed SHA256SUMS\.asc/.test(l)));
});

test("the portable CPU worker ships in the Windows package, next to the GPU workers", () => {
  assert.ok(WIN_WORKERS.includes("puzzlebox-cpu.exe"));
  assert.ok(WIN_WORKERS.includes("puzzlebox-cuda.exe") && WIN_WORKERS.includes("puzzlebox-vulkan.exe"));
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).build;
  assert.ok(pkg.win.extraResources[0].filter.includes("puzzlebox-cpu.exe"));
  assert.ok(pkg.linux.extraResources[0].filter.includes("puzzlebox-cpu"));
});
