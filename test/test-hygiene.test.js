'use strict';
// A test that starts the real puzzlebox-cpu worker must end it with t.after(): the shutdown at the end of a test is
// never reached when an assertion fails, and the live worker then keeps `npm run test:js` open for good.
// (A worker started inside a helper function is not seen from here.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const STARTS = /\bnew (?:NativeEngine|EnginePool)\([^;]*?\bbin:\s*(?:CPU_)?BIN\b|\bspawn\(\s*(?:CPU_)?BIN\b/;
// the cleanup has to end the worker: a t.after that only removes a folder leaves it running
const ENDS = /\bt\.after\(.*\b(?:shutdown|quit|kill)\b/;
// a test( block: its first line and every line after it that is indented, empty, or closes it
const blocks = (src) => src.match(/^(?:test|it)(?:\.\w+)?\(.*(?:\n(?:[ \t})].*)?(?=\n|$))*/gm) || [];
const lacking = (src) => blocks(src).filter((b) => STARTS.test(b) && !ENDS.test(b)).map((b) => b.split('\n')[0]);

const BARE = [
  "test('engine', async () => {\n  const eng = new NativeEngine({ bin: BIN, args: ARGS });\n\n  await eng.shutdown();\n});",
  "test('pool', async () => {\n  const pool = new EnginePool({ bin: CPU_BIN });\n});",
  "test('process', async () => {\n  const w = spawn(BIN, []);\n});",
  "test('folder only', async (t) => {\n  const eng = new NativeEngine({ bin: BIN });\n  t.after(() => fs.rmSync(dir));\n});",
  "test.only('marked', async () => {\n  const w = spawn(BIN, []);\n});",
];
const FINE = [
  "test('cleaned up', async (t) => {\n  const eng = new NativeEngine({ bin: BIN });\n  t.after(() => eng.shutdown());\n});",
  "test('runs to its end by itself', () => {\n  spawnSync(BIN, ['--list-devices']);\n});",
  "test('no worker', () => {\n  new NativeEngine({ bin: '/nonexistent' });\n});",
];

test('every test that starts the real CPU worker registers its cleanup with t.after', () => {
  for (const s of BARE) assert.equal(lacking(s).length, 1, `not caught: ${s}`);
  assert.deepEqual(lacking(FINE.join('\n\n')), []);
  const script = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts['test:js'];
  const files = script.split(/\s+/).filter((f) => /^test\/.*\.(?:js|mjs)$/.test(f));
  assert.ok(files.includes('test/native.test.js'), 'the file list is read from test:js');
  let seen = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    seen += blocks(src).filter((b) => STARTS.test(b)).length;
    assert.deepEqual(lacking(src), [], `${f}: add t.after(() => ...shutdown()) right after creating the worker`);
  }
  assert.ok(seen > 0, 'the guard still recognises the real-worker tests');
});
