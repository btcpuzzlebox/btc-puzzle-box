'use strict';
// electron/claim-file.js: the claim file, a pure function of the record, written once, moved (never deleted) when a pool
// accepted, and never over a file that is not its own.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaimFiles, GUIDE, NAME_RE, text } = require('../electron/claim-file');

const ID = '00000000000000a1', ID2 = '00000000000000b2';
const STD = 'ab'.repeat(32), SH = 'cd'.repeat(32), STD2 = 'ef'.repeat(32);
const PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const rec = (o = {}, s = {}) => ({ v: 1, id: ID, state: 'signed', puzzle: 71, payout: PAY,
  utxos: [{ txid: '11'.repeat(32), vout: 1, value: 710000000 }],
  signed: { standardHex: '0200aabb', txid: STD, userAmount: 709990000, fee: 10000, feeRateSatPerVb: 69, at: Date.UTC(2026, 11, 12, 10, 0, 0), ...s }, ...o });
const withShield = (o = {}, s = {}) => rec(o, { shield: { hex: '0200ccdd', txid: SH, userAmount: 709980000, shieldFee: 20000, at: 1 }, ...s });
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-cfile-')), 'claim-files');
const mode = (p) => fs.statSync(p).mode & 0o777;
const posix = process.platform !== 'win32';

test('the text holds both variants, what they spend and pay, and the guide', () => {
  const t = text(withShield());
  for (const want of ['puzzle #71', ID, 'Signed: 2026-12-12T10:00:00.000Z', PAY, `${'11'.repeat(32)}:1 (710000000 sats)`,
    `Txid: ${STD}`, 'Fee: 10000 sats', 'Fee rate: 69 sat/vB', 'Pays you: 709990000 sats', 'STANDARD (for MARA Slipstream)',
    `Txid: ${SH}`, 'SHIELD (for Rebar Shield only: 0 network fee, pays Shield 20000 sats)', 'HOW TO SUBMIT', GUIDE]) assert.ok(t.includes(want), want);
  assert.equal(t.match(/^STANDARD HEX: 0200aabb$/gm).length, 1, 'the hex on one line');
  assert.equal(t.match(/^SHIELD HEX: 0200ccdd$/gm).length, 1);
  assert.ok(!t.includes('\r'));
  assert.ok(t.indexOf('STANDARD (for') < t.indexOf('SHIELD (for') && t.indexOf('SHIELD (for') < t.indexOf('HOW TO SUBMIT'));
  const std = text(rec());
  assert.match(std, /^SHIELD: none \(Rebar Shield was not reachable when the claim was signed\)$/m);
  assert.ok(!/SHIELD HEX/.test(std));
  assert.match(text(rec({}, { at: undefined, fee: undefined })), /Signed: unknown \(signed before /);
});

test('the text is a pure function of the record', () => {
  assert.equal(text(withShield()), text(JSON.parse(JSON.stringify(withShield()))));
  const real = Date.now; Date.now = () => 1;
  try { assert.equal(text(rec()), text(rec())); } finally { Date.now = real; }
});

test('the guide names private services only', () => {
  assert.ok(GUIDE.includes('slipstream.mara.com') && GUIDE.includes('shield.rebarlabs.io'));
  const all = text(withShield());
  assert.ok(!/mempool\.space|blockstream|blockchair|electrum|sendrawtransaction|https?:\/\/(?!slipstream\.mara\.com|shield\.rebarlabs\.io)/i.test(all));
  assert.match(GUIDE, /none of these transactions can be given\nanother fee without the key/); assert.match(GUIDE, /to 15 minutes/);
});

test('writeAuto: folder 0700, file 0600; a second call writes nothing; other content under the same name is left alone', () => {
  const dir = tmp(), logs = [], f = createClaimFiles({ dir, log: (l) => logs.push(l) });
  assert.equal(f.writeAuto({ ...rec(), signed: null }), null);
  const r = f.writeAuto(rec());
  assert.equal(path.basename(r.file), `claim-${ID}-${STD.slice(0, 12)}.txt`); assert.equal(r.written, true);
  if (posix) { assert.equal(mode(dir), 0o700); assert.equal(mode(r.file), 0o600); }
  assert.equal(fs.readFileSync(r.file, 'utf8'), text(rec()));
  assert.equal(f.writeAuto(rec()).written, false);
  fs.writeFileSync(r.file, 'mine');
  const again = f.writeAuto(rec());
  assert.equal(again.written, false); assert.equal(fs.readFileSync(r.file, 'utf8'), 'mine');
  assert.ok(logs.some((l) => /other content/.test(l)));
});

test('writeAuto: a failing disk throws a plain error; a read-back that differs removes the file', () => {
  const dir = tmp();
  assert.throws(() => createClaimFiles({ dir, fs: { ...fs, writeFileSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } } }).writeAuto(rec()), /could not write the claim file \(disk full\)/);
  const odd = { ...fs, readFileSync: (p, ...a) => (String(p).endsWith('.txt') ? 'else' : fs.readFileSync(p, ...a)) };
  assert.throws(() => createClaimFiles({ dir, fs: odd }).writeAuto(rec()), /did not read back/);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => NAME_RE.test(n)), []);
});

test('the Shield file replaces the standard-only one; a rebuild replaces the old file of that claim only', () => {
  const dir = tmp(), f = createClaimFiles({ dir });
  const a = f.writeAuto(rec()).file;
  const other = f.writeAuto(rec({ id: ID2 })).file;
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
  fs.writeFileSync(path.join(dir, `claim-${ID}-${STD.slice(0, 12)}.txt.bak`), 'mine');
  const b = f.writeAuto(withShield()).file;
  assert.equal(path.basename(b), `claim-${ID}-${STD.slice(0, 12)}-${SH.slice(0, 12)}.txt`);
  assert.ok(!fs.existsSync(a) && fs.existsSync(b));
  assert.ok(fs.existsSync(path.join(dir, 'superseded', path.basename(a))), 'the replaced file is kept in superseded/');
  // a rebuild: a new standard transaction
  const c = f.writeAuto(rec({}, { txid: STD2 })).file;
  assert.ok(!fs.existsSync(b) && fs.existsSync(c));
  assert.ok(fs.existsSync(path.join(dir, 'superseded', path.basename(b))), 'the rebuilt-over file is kept too');
  assert.ok(fs.existsSync(other), 'another claim\'s file survives');
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'mine');
  assert.ok(fs.existsSync(path.join(dir, `claim-${ID}-${STD.slice(0, 12)}.txt.bak`)), 'a foreign name survives');
});

test('the guide says what happens after the retrying is stopped', () => {
  assert.match(require('../electron/claim-file').GUIDE, /Stop retrying the prize claim/);
});

test('retire moves the claim\'s files to done/ and never deletes; a name clash skips the move', () => {
  const dir = tmp(), logs = [], f = createClaimFiles({ dir, log: (l) => logs.push(l) });
  const a = f.writeAuto(withShield()).file, other = f.writeAuto(rec({ id: ID2 })).file;
  const moved = f.retire(ID);
  assert.deepEqual(moved, [path.basename(a)]);
  assert.ok(!fs.existsSync(a) && fs.existsSync(path.join(dir, 'done', path.basename(a))) && fs.existsSync(other));
  if (posix) assert.equal(mode(path.join(dir, 'done')), 0o700);
  assert.deepEqual(f.retire(ID), [], 'nothing left');
  // a clash: done/ already has that name
  const b = f.writeAuto(rec({}, { txid: STD2 })).file;
  fs.writeFileSync(path.join(dir, 'done', path.basename(b)), 'older');
  assert.deepEqual(f.retire(ID), []);
  assert.ok(fs.existsSync(b), 'left in place'); assert.equal(fs.readFileSync(path.join(dir, 'done', path.basename(b)), 'utf8'), 'older');
  assert.ok(logs.some((l) => /not moved/.test(l)));
  assert.deepEqual(createClaimFiles({ dir: path.join(dir, 'nowhere') }).retire(ID), []);
});

test('saveCopy: never over an existing file, 0600, and a copy that reads back different is removed', () => {
  const dir = tmp(), f = createClaimFiles({ dir });
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'copy.txt');
  assert.deepEqual(f.saveCopy(withShield(), dest), { savedTo: dest });
  assert.equal(fs.readFileSync(dest, 'utf8'), text(withShield()));
  if (posix) assert.equal(mode(dest), 0o600);
  assert.throws(() => f.saveCopy(rec(), dest), (e) => e.code === 'EEXIST' && /a file with that name already exists: choose another name/.test(e.message));
  assert.equal(fs.readFileSync(dest, 'utf8'), text(withShield()), 'unchanged');
  const bad = path.join(dir, 'bad.txt');
  const odd = { ...fs, readFileSync: (p, ...a) => (String(p) === bad ? 'else' : fs.readFileSync(p, ...a)) };
  assert.throws(() => createClaimFiles({ dir, fs: odd }).saveCopy(rec(), bad), /the copy did not read back the same/);
  assert.ok(!fs.existsSync(bad));
});

test('the HIGHER-FEE VERSIONS section: there with versions, absent without; the file name does not change', () => {
  const { nameOf } = require('../electron/claim-file');
  const ladder = [{ hex: '0200eeee', txid: STD2, fee: 20000, userAmount: 709980000, feeRateSatPerVb: 138 }];
  const t = text(rec({}, { ladder }));
  for (const want of ['HIGHER-FEE VERSIONS', 'submit privately only', 'Fee rate: 138 sat/vB', 'Fee: 20000 sats', 'Pays you: 709980000 sats', `Txid: ${STD2}`, 'HIGHER-FEE HEX: 0200eeee']) assert.ok(t.includes(want), want);
  assert.ok(t.indexOf('HIGHER-FEE VERSIONS') < t.indexOf('HOW TO SUBMIT'));
  assert.ok(!text(rec()).includes('HIGHER-FEE VERSIONS ('));
  assert.equal(nameOf(rec({}, { ladder })), nameOf(rec()));
});
