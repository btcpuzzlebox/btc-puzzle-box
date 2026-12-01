// app/src/update-check.js: the About tab's "Check for updates" (GitHub's latest published release vs this version).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { compareVersions, checkForUpdate, updateMessage, LATEST_RELEASE_API, RELEASES_PAGE } from "../app/src/update-check.js";

const reply = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test("versions compare by number, with or without a leading v; anything else is not a version", () => {
  assert.equal(compareVersions("4.30.0", "v4.30.0"), 0);
  assert.equal(compareVersions("4.9.0", "4.30.0"), -1, "numbers, not text: 9 < 30");
  assert.equal(compareVersions("v5.0.0", "4.99.99"), 1);
  assert.equal(compareVersions("4.30", "4.30.0"), null);
  assert.equal(compareVersions("latest", "4.30.0"), null);
});

test("it asks only this project's latest release, without cookies or referrer", async () => {
  const calls = [];
  await checkForUpdate({ current: "4.30.0", fetchFn: async (url, opts) => { calls.push([url, opts]); return { status: 404, ok: false }; } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://api.github.com/repos/btcpuzzlebox/btc-puzzle-box/releases/latest");
  assert.equal(calls[0][1].credentials, "omit"); assert.equal(calls[0][1].referrerPolicy, "no-referrer");
});

test("each answer: newer (with this project's own release link), latest, ahead, none, busy, failed", async () => {
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(200, { tag_name: "v4.31.0", html_url: "https://evil.example/" }) }),
    { state: "newer", latest: "4.31.0", url: `${RELEASES_PAGE}/tag/v4.31.0` }, "the link never comes from the answer");
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(200, { tag_name: "v4.30.0" }) }), { state: "latest", latest: "4.30.0" });
  assert.deepEqual(await checkForUpdate({ current: "4.31.0", fetchFn: reply(200, { tag_name: "v4.30.0" }) }), { state: "ahead", latest: "4.30.0" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(404) }), { state: "none" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(403) }), { state: "busy" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(500) }), { state: "failed" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: async () => { throw new TypeError("offline"); } }), { state: "failed" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(200, { tag_name: "nightly" }) }), { state: "failed" });
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: reply(200, { tag_name: "v9.0.0", prerelease: true }) }), { state: "failed" }, "a pre-release is never offered");
  assert.deepEqual(await checkForUpdate({ current: "dev", fetchFn: reply(200, { tag_name: "v9.0.0" }) }), { state: "failed" });
});

test("a GitHub that never answers gives up after the timeout", async () => {
  const hang = (_u, { signal }) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  assert.deepEqual(await checkForUpdate({ current: "4.30.0", fetchFn: hang, timeoutMs: 20 }), { state: "failed" });
});

test("what the About tab says for each answer", () => {
  assert.equal(updateMessage({ state: "newer", latest: "4.31.0" }, "4.30.0"), "Version 4.31.0 is available. You have 4.30.0.");
  assert.equal(updateMessage({ state: "latest", latest: "4.30.0" }, "4.30.0"), "You have the latest version.");
  assert.match(updateMessage({ state: "failed" }, "4.30.0"), /Could not reach GitHub/);
});

test("the About tab checks only when the button is pressed, never on its own", () => {
  const about = fs.readFileSync(new URL("../app/src/about.js", import.meta.url), "utf8");
  assert.match(about, /addEventListener\("click", [^)]*\)?[\s\S]{0,200}checkForUpdate\(/);
  assert.equal((about.match(/checkForUpdate\(/g) || []).length, 1, "one call, inside the click handler");
  assert.ok(LATEST_RELEASE_API.startsWith("https://api.github.com/repos/btcpuzzlebox/"));
});
