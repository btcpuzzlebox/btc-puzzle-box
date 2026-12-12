// 4.25.0, a first run that works for a friend: the payout address is checked with its checksum at Start, the desktop
// app says what it does (no browser wording), a GPU engine that does not start says so plainly with a restart button,
// and kangaroo puzzles count jumps.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { isValidBitcoinAddress } from "../app/src/share.js";
import { decodeSegwit } from "../app/src/reference/bech32.js";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const html = read("app/index.html"), page = read("app/src/main.js"), main = read("electron/main.js"), pre = read("electron/preload.js");

test("payout address: checksums are checked (BIP173/BIP350 vectors, base58check)", async () => {
  for (const a of ["1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"])
    assert.equal(await isValidBitcoinAddress(a), true, a);
  for (const a of [
    "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXV",                               // one character off (base58check)
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5",                         // one character off (bech32)
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd",     // BIP350: v1 with a bech32 (not bech32m) checksum
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh",                         // BIP350: v0 with a bech32m checksum
    "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",                         // testnet
    "", "hello", "bc1", "2NBFNJTktNa7GZusGbDbGKRZTxdK9VVez3n",           // junk; a testnet P2SH (version 0xc4)
  ]) {
    assert.equal(await isValidBitcoinAddress(a), false, a);
  }
  assert.deepEqual(decodeSegwit("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4").program.length, 20);
  assert.equal(decodeSegwit("BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4").version, 0, "all upper case is allowed");
  assert.equal(decodeSegwit("bc1qW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"), null, "mixed case is not");
});

test("Start refuses an address that fails its checksum, and says so under the field", () => {
  assert.match(page, /if \(!\(await isValidBitcoinAddress\(pay\)\)\) \{\s*payoutProblem\(/);
  assert.match(page, /help\.setAttribute\("role", "alert"\)/);
  assert.match(html, /<p id="payout-help" class="field-help" aria-live="polite"[^>]*>/);
});

test("the desktop app swaps browser wording for its own; FAQ text fits both", () => {
  const swapped = [...html.matchAll(/data-desktop="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(swapped.length >= 3);   // the safety note above Start is gone (the FAQ says it)
  for (const t of swapped) assert.ok(!/browser|WebGPU/i.test(t), t);
  assert.match(page, /for \(const el of document\.querySelectorAll\("\[data-desktop\]"\)\) el\.textContent = el\.dataset\.desktop;/);
  assert.match(page, /const DESKTOP_APP = typeof window !== "undefined" && !!window\.puzzleboxApp;/);
  assert.ok(!/stays in your browser|never leaves your browser/.test(html), "FAQ says device, not browser");
});

test("the GPU engine did not start: its own card and a restart button (never browser advice)", () => {
  assert.match(read("app/src/gpu-status.js"), /export const GPU_STATUS_NATIVE_FAILED = \{\s*title: "The GPU engine didn't start"/);
  assert.match(page, /if \(desktop && \(NATIVE_ENGINE \|\| nativeFailedEarlier\)\)/);
  assert.match(html, /<button id="gpu-retry" type="button"[^>]*hidden>Restart the app and try again<\/button>/);
  assert.match(pre, /contextBridge\.exposeInMainWorld\('puzzleboxApp', \{\s*restart: \(\) => ipcRenderer\.invoke\('app:restart'\),(\s*\/\/[^\n]*)?\s*claimSealed: \(priv\) => ipcRenderer\.invoke\('app:claim-sealed', String\(priv\)\),\s*\}\)/);
  const h = main.slice(main.indexOf("ipcMain.handle('app:restart'"), main.indexOf("ipcMain.handle('app:restart'") + 400);
  assert.match(h, /sameOrigin\(/, "only the app's page"); assert.match(h, /relaunch\(\)/, "the same relaunch that waits for a claim in progress");
  assert.match(main, /if \(fallbackNow\) q\.set\('native', 'failed'\)/);
});

test("kangaroo puzzles count jumps; scan-only tiles go", () => {
  assert.match(html, /data-kangaroo="Jumps per second">Keys per second/);
  assert.match(html, /data-kangaroo="Jumps this session">Checked, this session/);
  // keys per dispatch, the current chunk and the GPU tile sit in the Live strip (time to an even chance is in the odds race)
  assert.equal((html.match(/data-scan-only/g) || []).length, 3);
  assert.match(html, /<div class="metric" data-scan-only><span class="label">Keys per dispatch<\/span>/);
  assert.match(page, /if \(KANGAROO\) \{\s*for \(const el of document\.querySelectorAll\("\[data-kangaroo\]"\)\)/);
});

test("on screen the encrypted copy is a backup copy (CONTEXT.md), never a claim copy", () => {
  assert.match(html, />Check for backup copies</);
  assert.ok(!/>Check for claim copies</.test(html));
  assert.match(main, /label: 'Check for backup copies \(asks the claim relays\)…'/);
  assert.ok(!/'[^']*claim copies[^']*'/i.test(main.replace(/\/\/.*$/gm, "")), "no 'claim copies' in a user-facing string");
});
