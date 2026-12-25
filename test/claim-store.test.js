'use strict';
// electron/claim-store.js: claims in progress on disk, written atomically, forward-only, receipts without the key.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createClaimStore, fingerprint } = require('../electron/claim-store');

const T71 = '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU', PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-claims-')), 'claims');
let n = 0;
const ids = () => () => (++n).toString(16).padStart(16, '0');
const hit = (o = {}) => ({ priv: '0x4c5ce114686a1336e07', puzzle: 71, address: T71, payout: PAY, source: 'scan', ...o });

test('a key found becomes a private record at once; the same key again is the same claim', () => {
  const dir = tmp(), s = createClaimStore({ dir, now: () => 1000, randomId: ids() });
  const r = s.begin(hit());
  assert.equal(r.state, 'unverified'); assert.equal(r.priv, '4c5ce114686a1336e07'); assert.equal(r.payout, PAY); assert.equal(r.foundAt, 1000);
  const f = path.join(dir, `claim-${r.id}.json`);
  if (process.platform !== 'win32') { assert.equal(fs.statSync(f).mode & 0o777, 0o600); assert.equal(fs.statSync(dir).mode & 0o777, 0o700); }   // Windows has no Unix modes (the key is sealed with DPAPI there)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), r);
  assert.equal(s.begin(hit({ priv: '04C5CE114686A1336E07', payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' })).id, r.id, 'same key: same claim, its payout kept');
  assert.deepEqual(s.active().map((x) => x.id), [r.id]);
});

test('bad input is refused before anything is written', () => {
  const dir = tmp(), s = createClaimStore({ dir, randomId: ids() });
  for (const [o, re] of [[{ priv: 'xyz' }, /private key/], [{ puzzle: 0 }, /puzzle/], [{ address: 'nope' }, /target/], [{ payout: '' }, /payout/], [{ source: 'x' }, /source/]]) {
    assert.throws(() => s.begin(hit(o)), re);
  }
  assert.equal(s.active().length, 0);
});

test('states move forward only; the key, puzzle and payout never change', () => {
  const s = createClaimStore({ dir: tmp(), randomId: ids() });
  const r = s.begin(hit());
  assert.throws(() => s.patch(r.id, { signed: { standardHex: 'aa', txid: 'b'.repeat(64) } }), /not checked/);
  assert.equal(s.patch(r.id, { verified: true }).state, 'found');
  const u = [{ txid: 'c'.repeat(64), vout: 0, value: 710000000 }];
  const sg = s.patch(r.id, { utxos: u, signed: { standardHex: '0200', txid: 'b'.repeat(64), userAmount: 709990000 }, payout: 'x', priv: '1' });
  assert.equal(sg.state, 'signed'); assert.deepEqual(sg.utxos, u); assert.equal(sg.payout, PAY); assert.equal(sg.priv, '4c5ce114686a1336e07');
  assert.equal(s.patch(r.id, { verified: true }).state, 'signed', 'never back');
  assert.throws(() => s.dismiss(r.id, 'x'), /only an unchecked key/);
});

test('accepted: a receipt in done/ without the private key; the claim is no longer in progress', () => {
  const dir = tmp(), s = createClaimStore({ dir, now: () => 5000, randomId: ids() });
  const r = s.begin(hit()); s.patch(r.id, { verified: true });
  assert.throws(() => s.accept(r.id, { shield: { txid: 'nope' } }), /needs a pool txid/);
  const rec = s.accept(r.id, { slipstream: { txid: 'A'.repeat(64) }, other: { txid: 'b'.repeat(64) } });
  assert.equal(rec.state, 'accepted'); assert.deepEqual(rec.pools, { slipstream: { txid: 'a'.repeat(64) } });
  assert.equal(rec.priv, undefined); assert.equal(rec.privFp, fingerprint('4c5ce114686a1336e07'));
  const text = fs.readFileSync(path.join(dir, 'done', `claim-${r.id}.json`), 'utf8');
  assert.ok(!text.includes('4c5ce114686a1336e07'), 'no key in the receipt');
  assert.equal(s.active().length, 0); assert.equal(s.get(r.id), null);
  assert.equal(s.begin(hit()).state, 'accepted', 'the same key later is recognised as already claimed');
  // an unchecked key that the page found false is dismissed the same way
  const d = s.begin(hit({ priv: '1234' }));
  assert.equal(s.dismiss(d.id, 'CPU check failed').state, 'dismissed'); assert.equal(s.active().length, 0);
});

test('atomic writes: a crash mid-write leaves the old record whole; a damaged record is set aside, not deleted', () => {
  const dir = tmp();
  const real = createClaimStore({ dir, randomId: ids() });
  const r = real.begin(hit()); real.patch(r.id, { verified: true });
  const before = fs.readFileSync(path.join(dir, `claim-${r.id}.json`), 'utf8');
  const crashing = { ...fs, writeFileSync: (fd, s) => { fs.writeSync(fd, String(s).slice(0, 30)); throw new Error('power cut'); } };
  const s2 = createClaimStore({ dir, fs: crashing });
  assert.throws(() => s2.patch(r.id, { lastError: 'x' }), /power cut/);
  assert.equal(fs.readFileSync(path.join(dir, `claim-${r.id}.json`), 'utf8'), before);
  assert.equal(createClaimStore({ dir }).get(r.id).state, 'found', 'readable after the crash; the stale temp file is ignored');
  fs.writeFileSync(path.join(dir, 'claim-00000000000000ff.json'), '{"v":1,"id":');
  const logs = [];
  assert.equal(createClaimStore({ dir, log: (l) => logs.push(l) }).active().length, 1);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('claim-00000000000000ff.json.corrupt-')));
  assert.match(logs[0], /not a valid record/);
});

test('a nearly full disk that takes only part of a record: an error, and the old record stays', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const s = createClaimStore({ dir, randomId: ids() }), r = s.begin(hit());
  s.patch(r.id, { verified: true });
  // the shell's file-size limit makes a real short write: the first 16 KB are taken, and nothing says the rest was not
  const code = `const s = require(${JSON.stringify(path.join(__dirname, '..', 'electron', 'claim-store'))}).createClaimStore({ dir: ${JSON.stringify(dir)} });
    try { s.patch('${r.id}', { signed: { standardHex: '02'.repeat(20000), txid: 'ab'.repeat(32) } }); console.log('no error'); } catch (e) { console.log(e.code); }`;
  assert.equal(execFileSync('sh', ['-c', 'trap "" XFSZ; ulimit -f 32; exec "$0" -e "$1"', process.execPath, code], { encoding: 'utf8' }).trim(), 'EFBIG');
  const after = createClaimStore({ dir }).get(r.id);
  assert.equal(after.state, 'found'); assert.equal(after.priv, KEY);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'and the room it took is given back');
});

test('a record another program holds for a moment (EBUSY) is skipped for that pass, never set aside, and back on the next', () => {
  const dir = tmp();
  const r = createClaimStore({ dir, randomId: ids() }).begin(hit());
  let busy = true;
  const held = { ...fs, readFileSync: (f, ...a) => { if (busy && String(f).endsWith(`claim-${r.id}.json`)) { const e = new Error('resource busy or locked'); e.code = 'EBUSY'; throw e; } return fs.readFileSync(f, ...a); } };
  const logs = [];
  const s = createClaimStore({ dir, fs: held, log: (l) => logs.push(l) });
  assert.equal(s.active().length, 0, 'not listed while it cannot be read');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /corrupt/.test(n)), [], 'never set aside for a read error');
  assert.match(logs[0], /could not be read this time \(EBUSY\)/);
  busy = false;
  assert.equal(s.get(r.id).state, r.state, 'listed again once it can be read');
});

// ---- sealed with the login keyring (electron/key-sealer.js): a fake sealer stands in for it
const KEY = '4c5ce114686a1336e07';
const fakeSealer = (o = {}) => ({ seal: (t) => `S:${Buffer.from(t).toString('base64')}`, open: (b) => { if (!String(b).startsWith('S:')) throw new Error('not mine'); return Buffer.from(b.slice(2), 'base64').toString(); }, ...o });
const readJson = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, `claim-${id}.json`), 'utf8'));

test('with a sealer a new record is on disk with privSealed and privFp, no priv; in memory it is open', () => {
  const dir = tmp(), s = createClaimStore({ dir, sealer: fakeSealer(), randomId: ids() });
  const r = s.begin(hit());
  assert.equal(r.priv, KEY); assert.equal(r.sealed, true);
  const j = readJson(dir, r.id);
  assert.equal(j.priv, undefined); assert.ok(j.privSealed); assert.equal(j.privFp, fingerprint(KEY)); assert.equal(j.sealed, undefined);
  assert.ok(!fs.readFileSync(path.join(dir, `claim-${r.id}.json`), 'utf8').includes(KEY));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, `claim-${r.id}.json`)).mode & 0o777, 0o600);
  // a later state write seals again; a fresh store (a restart) opens it
  s.patch(r.id, { verified: true });
  assert.equal(readJson(dir, r.id).priv, undefined); assert.equal(readJson(dir, r.id).state, 'found');
  const again = createClaimStore({ dir, sealer: fakeSealer() }).get(r.id);
  assert.equal(again.priv, KEY); assert.equal(again.state, 'found');
});

test('a failed check keeps the record plain, and the key is never lost', () => {
  const dir = tmp(), logs = [];
  const s = createClaimStore({ dir, sealer: fakeSealer({ open: () => 'wrong' }), randomId: ids(), log: (l) => logs.push(l) });
  const r = s.begin(hit());
  const j = readJson(dir, r.id);
  assert.equal(j.priv, KEY); assert.equal(j.privSealed, undefined); assert.equal(r.sealed, undefined);
  assert.ok(logs.some((l) => /kept plain/.test(l)));
  assert.equal(s.patch(r.id, { verified: true }).state, 'found'); assert.equal(readJson(dir, r.id).priv, KEY);
});

test('a record that will not open is kept as it is: never .corrupt, never changed, never ended; listed as sealedUnopened', () => {
  const dir = tmp(), s = createClaimStore({ dir, sealer: fakeSealer(), randomId: ids() });
  const r = s.begin(hit());
  const file = path.join(dir, `claim-${r.id}.json`), before = fs.readFileSync(file, 'utf8');
  for (const sealer of [fakeSealer({ open: () => { throw new Error('keyring locked'); } }), null]) {
    const t = createClaimStore({ dir, sealer });
    const [u] = t.active();
    assert.equal(u.id, r.id); assert.equal(u.priv, null); assert.equal(u.sealedUnopened, true); assert.equal(u.state, 'unverified');
    assert.throws(() => t.patch(r.id, { verified: true }), /sealed and cannot be opened/);
    assert.throws(() => t.dismiss(r.id, 'x', { any: true }), /kept/);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'untouched');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => /corrupt/.test(n)), []);
    assert.equal(fs.existsSync(path.join(dir, 'done', `claim-${r.id}.json`)), false);
  }
});

// ---- Windows: the DPAPI sealer from electron/key-sealer.js over a fake safeStorage
const { makeSealer } = require('../electron/key-sealer');
const dpapi = (o = {}) => makeSealer({ platform: 'win32', safeStorage: {
  isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(`DPAPI:${t}`), decryptString: (b) => { const t = b.toString(); if (!t.startsWith('DPAPI:')) throw new Error('not this account'); return t.slice(6); }, ...o } });

test('Windows: a record sealed with DPAPI is opened in memory after a restart and goes on to signed, sealed on disk', () => {
  const dir = tmp(), s = createClaimStore({ dir, sealer: dpapi(), randomId: ids() });
  const r = s.begin(hit());
  assert.equal(r.sealed, true);
  const j = readJson(dir, r.id);
  assert.equal(j.priv, undefined); assert.ok(j.privSealed); assert.equal(j.privFp, fingerprint(KEY));
  assert.ok(!fs.readFileSync(path.join(dir, `claim-${r.id}.json`), 'utf8').includes(KEY));
  const t = createClaimStore({ dir, sealer: dpapi() });   // a restart
  const opened = t.get(r.id);
  assert.equal(opened.priv, KEY); assert.equal(opened.sealed, true);
  t.patch(r.id, { verified: true });
  const sg = t.patch(r.id, { signed: { standardHex: '0200', txid: 'c'.repeat(64) } });
  assert.equal(sg.state, 'signed'); assert.equal(sg.priv, KEY);
  const after = readJson(dir, r.id);
  assert.equal(after.state, 'signed'); assert.equal(after.priv, undefined); assert.ok(after.privSealed);
});

test('Windows: a DPAPI record that will not open (a reset password) is never changed, renamed or ended', () => {
  const dir = tmp(), s = createClaimStore({ dir, sealer: dpapi(), randomId: ids() });
  const r = s.begin(hit());
  const file = path.join(dir, `claim-${r.id}.json`), before = fs.readFileSync(file, 'utf8');
  const t = createClaimStore({ dir, sealer: dpapi({ decryptString: () => { throw new Error('DPAPI: the data is invalid'); } }) });
  const [u] = t.active();
  assert.equal(u.sealedUnopened, true); assert.equal(u.priv, null);
  assert.throws(() => t.patch(r.id, { verified: true }), /sealed and cannot be opened/);
  assert.throws(() => t.accept(r.id, { shield: { txid: 'd'.repeat(64) } }), /kept|sealed/);
  assert.throws(() => t.dismiss(r.id, 'x', { any: true }), /kept/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`claim-${r.id}.json`, 'done']);
});

test('an old plain record loads and stays plain, even with a sealer', () => {
  const dir = tmp(), plain = createClaimStore({ dir, randomId: ids() });
  const r = plain.begin(hit());
  const s = createClaimStore({ dir, sealer: fakeSealer() });
  const loaded = s.get(r.id);
  assert.equal(loaded.priv, KEY); assert.equal(loaded.sealed, undefined);
  s.patch(r.id, { verified: true });
  const j = readJson(dir, r.id);
  assert.equal(j.priv, KEY); assert.equal(j.privSealed, undefined); assert.equal(j.state, 'found');
});

test('the duplicate check works with a sealed record, opened or not; a receipt keeps only the fingerprint', () => {
  const dir = tmp(), s = createClaimStore({ dir, sealer: fakeSealer(), randomId: ids(), now: () => 7 });
  const r = s.begin(hit());
  assert.equal(s.begin(hit({ priv: '0x04C5CE114686A1336E07' })).id, r.id);
  const locked = createClaimStore({ dir, sealer: fakeSealer({ open: () => { throw new Error('locked'); } }), randomId: ids() });
  assert.equal(locked.begin(hit()).id, r.id, 'the same key is found again while the record is unopened: still the same claim');
  assert.equal(locked.active().length, 1);
  const other = s.begin(hit({ priv: '1234' })); assert.notEqual(other.id, r.id);
  s.patch(r.id, { verified: true });
  const rec = s.accept(r.id, { shield: { txid: 'a'.repeat(64) } });
  assert.equal(rec.priv, undefined); assert.equal(rec.privSealed, undefined); assert.equal(rec.sealed, undefined);
  assert.equal(rec.privFp, fingerprint(KEY));
  const text = fs.readFileSync(path.join(dir, 'done', `claim-${r.id}.json`), 'utf8');
  assert.ok(!text.includes(KEY)); assert.ok(!text.includes('privSealed'));
  assert.equal(s.begin(hit()).state, 'accepted');
});

// ---- the signed transaction's time, and Rebar Shield's variant (the claim file)
const spendHex = (utxos, tail = 'ff') => '0200' + utxos.map((u) => Buffer.from(u.txid, 'hex').reverse().toString('hex')).join('') + tail;
const signedRec = (o = {}) => {
  const s = createClaimStore({ dir: tmp(), now: () => 7000, randomId: ids(), ...o });
  const r = s.begin(hit()); s.patch(r.id, { verified: true });
  const utxos = [{ txid: '1a'.repeat(32), vout: 0, value: 500 }, { txid: '2b'.repeat(31) + '3c', vout: 1, value: 700 }];
  s.patch(r.id, { utxos, signed: { standardHex: spendHex(utxos, 'aa'), txid: 'b'.repeat(64), userAmount: 1100, fee: 100, feeRateSatPerVb: 69 } });
  return { s, r, utxos };
};
const shieldChange = (utxos, o = {}) => ({ shield: { hex: spendHex(utxos, 'bb'), txid: 'c'.repeat(64), standardTxid: 'b'.repeat(64), userAmount: 1000, shieldFee: 200, ...o } });

test('signed.at is set by the store when the transaction is stored', () => {
  const { s, r } = signedRec();
  assert.equal(s.get(r.id).signed.at, 7000); assert.equal(s.get(r.id).signed.fee, 100);
});

test('the Shield variant: stored under signed.shield with its time; refused when unverified, mismatched or not spending the same inputs', () => {
  const { s, r, utxos } = signedRec();
  const w = s.patch(r.id, shieldChange(utxos));
  assert.deepEqual(w.signed.shield, { hex: spendHex(utxos, 'bb'), txid: 'c'.repeat(64), userAmount: 1000, shieldFee: 200, at: 7000 });
  assert.equal(w.signed.standardHex, spendHex(utxos, 'aa'), 'the standard variant is untouched');
  assert.deepEqual(s.get(r.id).signed, w.signed, 'and on disk');
  assert.throws(() => s.patch(r.id, shieldChange(utxos, { standardTxid: 'd'.repeat(64) })), /belongs to another signed transaction/);
  assert.throws(() => s.patch(r.id, shieldChange(utxos, { hex: spendHex(utxos.slice(0, 1)) })), /same inputs/);
  assert.throws(() => s.patch(r.id, shieldChange(utxos, { hex: '0200' })), /same inputs/);
  assert.equal(s.get(r.id).signed.shield.hex, spendHex(utxos, 'bb'), 'nothing stored by a refused one');
  const f = createClaimStore({ dir: tmp(), randomId: ids() }), fr = f.begin(hit()); f.patch(fr.id, { verified: true });
  assert.throws(() => f.patch(fr.id, shieldChange(utxos)), /no signed transaction/);
  const u = createClaimStore({ dir: tmp(), randomId: ids() }), ur = u.begin(hit());
  assert.throws(() => u.patch(ur.id, shieldChange(utxos)), /no signed transaction/);
});

test('a rebuild clears the Shield variant with the rest; the receipt keeps its txid and never its hex', () => {
  const { s, r, utxos } = signedRec();
  s.patch(r.id, shieldChange(utxos));
  const rb = s.patch(r.id, { rebuild: true });
  assert.equal(rb.signed, null); assert.equal(rb.state, 'found');
  const b = signedRec();
  b.s.patch(b.r.id, shieldChange(b.utxos));
  const rec = b.s.accept(b.r.id, { shield: { txid: 'c'.repeat(64) } });
  assert.equal(rec.signed.shield.txid, 'c'.repeat(64)); assert.equal(rec.signed.shield.hex, undefined);
  assert.ok(rec.signed.standardHex && rec.utxos, 'standard hex and inputs stay, as before');
  const onDisk = fs.readFileSync(path.join(b.s.dir, 'done', `claim-${b.r.id}.json`), 'utf8');
  assert.ok(!onDisk.includes(spendHex(b.utxos, 'bb')));
  assert.equal(JSON.parse(onDisk).signed.shield.at, 7000);
});

test('an old record without signed.at or signed.shield still loads and can be accepted', () => {
  const dir = tmp(), s = createClaimStore({ dir, randomId: ids() });
  const r = s.begin(hit()); s.patch(r.id, { verified: true });
  const f = path.join(dir, `claim-${r.id}.json`), j = JSON.parse(fs.readFileSync(f, 'utf8'));
  j.state = 'signed'; j.signed = { standardHex: '0200', txid: 'b'.repeat(64), userAmount: 5 }; j.utxos = [{ txid: 'c'.repeat(64), vout: 0, value: 9 }];
  fs.writeFileSync(f, JSON.stringify(j));
  const old = createClaimStore({ dir }).get(r.id);
  assert.equal(old.state, 'signed'); assert.equal(old.signed.at, undefined);
  assert.equal(createClaimStore({ dir }).accept(r.id, { shield: { txid: 'e'.repeat(64) } }).signed.shield, undefined);
});

test('higher-fee versions are kept with the signed transaction; the receipt keeps their txids, not their hex', () => {
  const dir = tmp(), s = createClaimStore({ dir, randomId: ids() });
  const r = s.begin(hit({ priv: 'abc1' })); s.patch(r.id, { verified: true });
  const ladder = [{ hex: 'dddd', txid: 'c'.repeat(64), fee: 2, userAmount: 5, feeRateSatPerVb: 200 }];
  s.patch(r.id, { signed: { standardHex: 'aaaa', txid: 'a'.repeat(64), userAmount: 6, ladder } });
  assert.deepEqual(s.get(r.id).signed.ladder, ladder);
  const rec = s.accept(r.id, { slipstream: { txid: 'a'.repeat(64) } });
  assert.deepEqual(rec.signed.ladder, [{ txid: 'c'.repeat(64), fee: 2, userAmount: 5, feeRateSatPerVb: 200 }]);
});

// ---- the key's own file (keepKey: electron/native-glue.js keepFoundKey in the app)
test('a file is asked for on a new key, a repeated one and one whose claim ended, once the record is written', () => {
  const dir = tmp(), asked = [];
  const s = createClaimStore({ dir, randomId: ids(), keepKey: (k) => asked.push([k, fs.readdirSync(dir).filter((x) => x.endsWith('.json')).length]) });
  const r = s.begin(hit());
  assert.deepEqual(asked, [[KEY, 1]], 'a new key: the record is there first');
  s.begin(hit({ priv: `000${KEY.toUpperCase()}` }));
  assert.deepEqual(asked.splice(0), [[KEY, 1], [KEY, 1]], 'the same key again');
  s.patch(r.id, { verified: true });
  assert.deepEqual(asked, [], 'not on every change');
  s.accept(r.id, { shield: { txid: 'a'.repeat(64) } });
  assert.deepEqual(asked.splice(0).map((a) => a[0]), [KEY], 'the end of the claim');
  assert.equal(s.begin(hit()).state, 'accepted');
  assert.deepEqual(asked.map((a) => a[0]), [KEY], 'found again after its claim ended');
  // a record that will not open here still has the key just found
  const sdir = tmp(), again = [];
  createClaimStore({ dir: sdir, sealer: fakeSealer(), randomId: ids() }).begin(hit());
  const locked = createClaimStore({ dir: sdir, sealer: fakeSealer({ open: () => { throw new Error('locked'); } }), keepKey: (k) => again.push(k) });
  assert.equal(locked.begin(hit()).sealedUnopened, true);
  assert.deepEqual(again, [KEY]);
});

test('no file for the key: begin goes on; accept and dismiss fail with the record and its key kept, and work later', () => {
  const dir = tmp(), logs = [];
  let full = true;
  const s = createClaimStore({ dir, randomId: ids(), log: (l) => logs.push(l), keepKey: () => { if (full) throw new Error('ENOSPC: no space left on device'); } });
  const a = s.begin(hit()), d = s.begin(hit({ priv: '1234' }));
  assert.equal(a.state, 'unverified'); assert.equal(s.begin(hit()).id, a.id);
  assert.match(logs[0], /no file of its own yet \(ENOSPC/);
  logs.length = 0;
  const why = /^the key could not be saved to a file of its own \(ENOSPC: no space left on device\)$/;
  const before = fs.readFileSync(path.join(dir, `claim-${a.id}.json`), 'utf8');
  assert.throws(() => s.accept(a.id, { shield: { txid: 'a'.repeat(64) } }), (e) => why.test(e.message));
  assert.equal(logs.length, 1); assert.match(logs[0], /could not be saved to a file of its own \(ENOSPC/);
  assert.throws(() => s.dismiss(d.id, 'x'), (e) => why.test(e.message));
  assert.equal(fs.readFileSync(path.join(dir, `claim-${a.id}.json`), 'utf8'), before, 'the record is as it was, with its key');
  assert.deepEqual(s.receipts(), []); assert.equal(s.active().length, 2);
  full = false;
  assert.equal(s.accept(a.id, { shield: { txid: 'a'.repeat(64) } }).state, 'accepted');
  assert.equal(s.dismiss(d.id, 'x').state, 'dismissed');
  assert.equal(s.active().length, 0);
});

test('no record can be written: the key gets its own file all the same, and begin says so', () => {
  const dir = tmp(), asked = [];
  const held = { ...fs, renameSync: () => { throw new Error('EPERM: operation not permitted, rename'); } };   // Windows: another program holds the new file
  assert.throws(() => createClaimStore({ dir, fs: held, keepKey: (k) => asked.push(k) }).begin(hit()), /EPERM/);
  assert.deepEqual(asked, [KEY]);
});

// ---- an ended claim with no file for its key, the acceptance kept on a record, the rename and the .tmp
const POOLS = { shield: { txid: 'A'.repeat(64) }, junk: { txid: 'b'.repeat(64) } };
const toSigned = (s, o) => { const r = s.begin(hit(o)); s.patch(r.id, { verified: true }); s.patch(r.id, { signed: { standardHex: 'aaaa', txid: 'a'.repeat(64), userAmount: 6 } }); return r; };
const coded = (code) => Object.assign(new Error(`${code}: rename`), { code });

test('an ended claim found again with no file for its key: keyUnsaved, in memory only', () => {
  const dir = tmp();
  let full = false;
  const s = createClaimStore({ dir, randomId: ids(), keepKey: () => { if (full) throw new Error('ENOSPC'); } });
  const r = toSigned(s);
  s.accept(r.id, { shield: { txid: 'a'.repeat(64) } });
  const file = path.join(dir, 'done', `claim-${r.id}.json`), before = fs.readFileSync(file, 'utf8');
  full = true;
  const again = s.begin(hit());
  assert.equal(again.state, 'accepted'); assert.equal(again.keyUnsaved, 'ENOSPC');
  assert.equal(fs.readFileSync(file, 'utf8'), before); assert.deepEqual(s.active(), []);
  full = false;
  assert.ok(!('keyUnsaved' in s.begin(hit())));
});

test('patch accepted: signed records only, pools checked, stamped, still signed and with no lease', () => {
  const dir = tmp(), s = createClaimStore({ dir, now: () => 5000, randomId: ids() });
  const r = s.begin(hit());
  assert.throws(() => s.patch(r.id, { accepted: { pools: POOLS } }), /only a signed claim/);
  toSigned(s);
  s.patch(r.id, { inFlightSince: 4000 });
  assert.throws(() => s.patch(r.id, { accepted: { pools: { shield: { txid: 'short' } } } }), /pool txid/);
  assert.throws(() => s.patch(r.id, { accepted: {} }), /pool txid/);
  const n = s.patch(r.id, { accepted: { pools: POOLS } });
  assert.deepEqual(n.accepted, { pools: { shield: { txid: 'a'.repeat(64) } }, at: 5000 });
  assert.equal(n.state, 'signed'); assert.equal(n.inFlightSince, null);
  assert.deepEqual(s.get(r.id).accepted, n.accepted);
  assert.ok(!('accepted' in s.accept(r.id, { shield: { txid: 'a'.repeat(64) } })), 'the receipt says it by its state');
});

test('an accept that cannot end is marked and leaves the record; bad pools are not', () => {
  let full = false;
  const s = createClaimStore({ dir: tmp(), randomId: ids(), keepKey: () => { if (full) throw new Error('ENOSPC'); } });
  const r = toSigned(s);
  full = true;
  assert.throws(() => s.accept(r.id, { shield: { txid: 'a'.repeat(64) } }), (e) => e.ending === true && e.why === 'ENOSPC');
  assert.throws(() => s.accept(r.id, {}), (e) => !e.ending);
  assert.equal(s.get(r.id).state, 'signed'); assert.deepEqual(s.receipts(), []);
});

test('a rename another program holds up is tried again, ten times at most; any other error fails at once', () => {
  const rig = (failures, code) => {
    const waits = [];
    let left = 0, tries = 0;
    const held = { ...fs, renameSync: (a, b) => { tries++; if (left > 0) { left--; throw coded(code); } return fs.renameSync(a, b); } };
    const s = createClaimStore({ dir: tmp(), fs: held, randomId: ids(), sleep: (ms) => waits.push(ms) });
    const r = s.begin(hit());
    left = failures; tries = 0;
    return { s, r, waits, tries: () => tries };
  };
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const x = rig(9, code);
    x.s.patch(x.r.id, { verified: true });
    assert.equal(x.s.get(x.r.id).state, 'found', code);
    assert.deepEqual([x.tries(), x.waits], [10, Array(9).fill(100)]);
  }
  const gone = rig(10, 'EPERM');
  assert.throws(() => gone.s.patch(gone.r.id, { verified: true }), /EPERM/);
  assert.equal(gone.tries(), 10);
  const other = rig(1, 'ENOSPC');
  assert.throws(() => other.s.patch(other.r.id, { verified: true }), /ENOSPC/);
  assert.deepEqual([other.tries(), other.waits], [1, []]);
  // the default wait is a real one
  let once = true;
  const s = createClaimStore({ dir: tmp(), randomId: ids(), fs: { ...fs, renameSync: (a, b) => { if (once) { once = false; throw coded('EBUSY'); } return fs.renameSync(a, b); } } });
  const t = Date.now();
  s.begin(hit());
  assert.ok(Date.now() - t >= 90);
});

test('a first write that fails: the .tmp goes once the key has its file, and else stays and is named', () => {
  for (const kept of [true, false]) {
    const dir = tmp(), logs = [];
    const s = createClaimStore({ dir, fs: { ...fs, renameSync: () => { throw coded('ENOSPC'); } }, randomId: ids(), log: (l) => logs.push(l),
      keepKey: () => { if (!kept) throw new Error('no room'); } });
    assert.throws(() => s.begin(hit()), /ENOSPC/);
    const left = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.equal(left.length, kept ? 0 : 1);
    assert.equal(logs.some((l) => l.includes(path.join(dir, left[0] || '?')) && /only copy of the key on disk/.test(l)), !kept, logs.join());
  }
});

test('a later write that fails: its .tmp, the key in it, goes when the claim ends', () => {
  for (const end of ['accept', 'dismiss', 'tmp held']) {
    const dir = tmp(), logs = [];
    let held = false;
    const s = createClaimStore({ dir, randomId: ids(), sleep: () => {}, log: (l) => logs.push(l), fs: { ...fs,
      renameSync: (a, b) => { if (held) throw coded('EPERM'); return fs.renameSync(a, b); },
      unlinkSync: (f) => { if (end === 'tmp held' && !held && f.endsWith('.json.tmp')) throw coded('EBUSY'); return fs.unlinkSync(f); } } });
    const r = toSigned(s);
    held = true;
    assert.throws(() => s.patch(r.id, { attempts: 1 }), /EPERM/);
    const stray = path.join(dir, `claim-${r.id}.json.tmp`);
    assert.ok(fs.readFileSync(stray, 'utf8').includes('4c5ce114686a1336e07'), 'the key is in it');
    held = false;
    if (end === 'dismiss') s.dismiss(r.id, 'stopped by the user', { any: true });
    else s.accept(r.id, { shield: { txid: 'a'.repeat(64) } });
    assert.deepEqual(s.active(), []); assert.equal(s.receipts().length, 1, end);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== 'done'), end === 'tmp held' ? [`claim-${r.id}.json.tmp`] : [], end);
    assert.equal(logs.some((l) => l.includes(stray) && /EBUSY/.test(l) && /the key is in it/.test(l)), end === 'tmp held', logs.join());
  }
});
