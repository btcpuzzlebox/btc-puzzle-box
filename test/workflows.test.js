'use strict';
// Every GitHub Action is pinned to a full commit SHA (a moved tag cannot change what runs), and every workflow
// asks for the least permissions it needs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', '.github', 'workflows');
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.yml'));

test('there are workflows to check', () => assert.ok(files.length >= 5));

for (const f of files) {
  const src = fs.readFileSync(path.join(DIR, f), 'utf8');
  test(`${f}: every action is pinned to a 40-character commit SHA`, () => {
    const bad = [...src.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((m) => m[1]).filter((u) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u));
    assert.deepStrictEqual(bad, []);
  });
  test(`${f}: sets its permissions explicitly`, () => assert.match(src, /^permissions:/m));
}

// A release event runs on the tag, and the github-pages environment only deploys from main (5.1.0's deploy was rejected
// for that): the web page workflow must not trigger on releases itself; pages-after-release.yml starts it on main.
test('pages.yml does not trigger on releases; pages-after-release.yml starts it on main', () => {
  const pages = fs.readFileSync(path.join(DIR, 'pages.yml'), 'utf8');
  const relay = fs.readFileSync(path.join(DIR, 'pages-after-release.yml'), 'utf8');
  assert.doesNotMatch(pages, /^\s{2}release:/m);
  assert.match(pages, /^\s{2}workflow_dispatch:/m);
  assert.match(relay, /^\s{2}release:\s*\n\s+types: \[published\]/m);
  assert.match(relay, /^\s{2}actions: write$/m);
  assert.match(relay, /gh workflow run pages\.yml .*--ref main/);
});
