'use strict';
// electron/claim-store.js: claims in progress on disk, written atomically, forward-only, receipts without the key.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  assert.equal(fs.statSync(f).mode & 0o777, 0o600); assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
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
  const crashing = { ...fs, writeSync: (fd, s) => { fs.writeSync(fd, String(s).slice(0, 30)); throw new Error('power cut'); } };
  const s2 = createClaimStore({ dir, fs: crashing });
  assert.throws(() => s2.patch(r.id, { lastError: 'x' }), /power cut/);
  assert.equal(fs.readFileSync(path.join(dir, `claim-${r.id}.json`), 'utf8'), before);
  assert.equal(createClaimStore({ dir }).get(r.id).state, 'found', 'readable after the crash; the stale temp file is ignored');
  fs.writeFileSync(path.join(dir, 'claim-00000000000000ff.json'), '{"v":1,"id":');
  const logs = [];
  assert.equal(createClaimStore({ dir, log: (l) => logs.push(l) }).active().length, 1);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('claim-00000000000000ff.json.corrupt-')));
  assert.match(logs[0], /could not be read/);
});
