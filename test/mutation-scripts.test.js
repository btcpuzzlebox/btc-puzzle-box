'use strict';
// Every mutation script must break a COPY of the project, never the real files: a killed run once left a live bug
// (HTTP errors accepted as fee quotes) in app/src/claim-fee.js. This keeps a new or edited script from regressing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const js = fs.readdirSync(path.join(ROOT, 'test')).filter((n) => /^mutation_.*\.sh$/.test(n));

test('there are JS mutation scripts to check', () => { assert.ok(js.length >= 4, js.join(', ')); });

for (const name of js) {
  test(`${name} moves into the sandbox before it copies or mutates anything`, () => {
    const lines = fs.readFileSync(path.join(ROOT, 'test', name), 'utf8').split('\n');
    const sandbox = lines.findIndex((l) => /^source "\$\(dirname "\$0"\)\/mutation-lib\.sh"; mut_sandbox\b/.test(l));
    assert.ok(sandbox >= 0, 'sources test/mutation-lib.sh and calls mut_sandbox at the top level');
    const firstWrite = lines.findIndex((l) => /\bcp\b|python3 -|open\(p, 'w'\)|\bsed -i\b/.test(l));
    assert.ok(firstWrite > sandbox, `line ${firstWrite + 1} writes before the sandbox is entered`);
    assert.ok(!lines.slice(0, sandbox).some((l) => /^\s*cd\b/.test(l)), 'no cd into the real tree before the sandbox');
    assert.ok(!/trap '[^']*cp /.test(lines.join('\n')), 'no "restore on exit" trap: there is nothing in the real tree to restore');
  });
}

test('mutation-lib.sh copies the project and enters the copy', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'test', 'mutation-lib.sh'), 'utf8');
  assert.match(lib, /MUT_TREE=\$\(mktemp -d/);
  assert.match(lib, /cp -r "\$src\/app" "\$src\/electron" "\$src\/scripts" "\$src\/test"/);
  assert.match(lib, /cd "\$MUT_TREE" \|\| exit 1/);
});

test('the native mutation script mutates a copy of src/ too', () => {
  const s = fs.readFileSync(path.join(ROOT, 'native', 'tests', 'mutation_test.sh'), 'utf8');
  assert.match(s, /MUT=\$\(mktemp -d\)/);
  assert.match(s, /cp -r src "\$MUT\/src"/);
  assert.match(s, /python3 - "\$MUT\/src\/\$1"/);
});
