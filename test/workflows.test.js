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
