'use strict';
// The README against the project: the heading the app links to, the files it points at, the commands it names, and a
// few things it said that are no longer true.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const { scripts } = require('../package.json');

test('the heading the app and the web page link to is there', () => {
  assert.match(readme, /^## For users$/m);
});

test('every relative link points to a real file', () => {
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).filter((l) => !/^([a-z]+:|#)/i.test(l));
  assert.ok(links.length);
  for (const l of links) assert.ok(fs.existsSync(path.join(root, l.split('#')[0])), `missing: ${l}`);
});

test('every npm run command it names exists', () => {
  const names = [...readme.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
  assert.ok(names.length);
  for (const n of names) assert.ok(Object.hasOwn(scripts, n), `no such script: npm run ${n}`);
});

test('out-of-date statements are gone', () => {
  for (const s of ['.dps', '400 columns', '15 milestones']) assert.ok(!readme.includes(s), `still says "${s}"`);
});
