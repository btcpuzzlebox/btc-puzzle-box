// scripts/release.mjs: the checks before a release starts. The release itself (build, sign, push) is not run here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { preflight } from "../scripts/release.mjs";

// a fake shell: the answers of a repo that is ready to release, with overrides
const shell = (over = {}) => (cmd, args) => {
  const key = [cmd, ...args].join(" ");
  const ok = {
    "git config user.name": "BTC Puzzle Box", "git config user.email": "btcpuzzlebox@proton.me",
    "git remote get-url origin": "git@github-btcpuzzlebox:btcpuzzlebox/btc-puzzle-box.git",
    "git rev-parse --abbrev-ref HEAD": "master", "git status --porcelain --untracked-files=no": "",
    "git tag --list v4.29.0": "", "git rev-parse master": "abc", "git rev-parse origin/main": "abc", "which wine": "/usr/bin/wine",
  };
  return key in over ? over[key] : ok[key] ?? null;
};

test("a ready repo may release a newer version", () => {
  assert.deepEqual(preflight({ version: "4.29.0", current: "4.28.0", sh: shell(), exists: () => true }), []);
});

test("it refuses a personal git identity or any remote but btcpuzzlebox's", () => {
  const no = preflight({ version: "4.29.0", current: "4.28.0", sh: shell({ "git config user.email": "someone@gmail.com", "git remote get-url origin": "git@github.com:someone/btc-puzzle-box.git" }) });
  assert.ok(no.some((n) => /never a personal account/.test(n)));
  assert.ok(no.some((n) => /btcpuzzlebox SSH key/.test(n)));
});

test("it refuses a bad or old version, uncommitted work, an existing tag, an unpushed master, no Wine", () => {
  assert.match(preflight({ version: "4.29", current: "4.28.0", sh: shell() })[0], /x\.y\.z/);
  assert.ok(preflight({ version: "4.28.0", current: "4.28.0", sh: shell() }).some((n) => /not newer/.test(n)));
  const no = preflight({ version: "4.29.0", current: "4.28.0", sh: shell({
    "git status --porcelain --untracked-files=no": " M app/index.html", "git tag --list v4.29.0": "v4.29.0",
    "git rev-parse origin/main": "def", "which wine": null, "git rev-parse --abbrev-ref HEAD": "feature" }) });
  assert.ok(preflight({ version: "4.29.0", current: "4.28.0", sh: shell(), exists: () => false }).some((n) => /puzzlebox-cuda\.exe is missing/.test(n)));
  for (const re of [/commit or stash/, /already exists/, /origin\/main/, /Wine/, /master first/]) assert.ok(no.some((n) => re.test(n)), String(re));
});
