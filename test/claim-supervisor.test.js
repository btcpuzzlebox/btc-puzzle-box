'use strict';
// electron/claim-supervisor.js with the real store, a fake clock and a scripted page: every claim in progress is run
// once at a time, retried with backoff until a pool accepts, resumed after a restart, and waits for the page.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaimStore } = require('../electron/claim-store');
const { createClaimSupervisor, backoff, cleanUpdate } = require('../electron/claim-supervisor');

const T71 = '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU', PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const CTX = { puzzle: 71, address: T71, payout: PAY, source: 'scan' };
const TX = 'ab'.repeat(32);

const rig = (dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-sup-')), 'claims')) => {
  const clock = { t: 1_000_000 };
  const sent = [], notes = [], pages = [];
  let changes = 0, accept = true;
  const store = createClaimStore({ dir, now: () => clock.t });
  const sup = createClaimSupervisor({
    store, now: () => clock.t, rng: () => 0.5, setTimer: () => null, clearTimer: () => {},
    sendToPage: (r) => { if (!accept) return false; sent.push(r); return true; },
    ensurePage: () => pages.push(clock.t), notify: (t) => notes.push(t), onChange: () => changes++,
  });
  return { dir, clock, sent, notes, pages, store, sup, changes: () => changes, refuse: () => { accept = false; } };
};

test('backoff: 30 s, 1, 2, 5, 10 min, then 15 min for ever (±10%)', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 50].map((a) => backoff(a, () => 0.5)), [30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 900e3, 900e3]);
  assert.equal(backoff(1, () => 0), 27e3); assert.equal(backoff(1, () => 1), 33e3);
});

test('a key found: the record at once; the page runs it once (lease), not twice', () => {
  const x = rig();
  const r = x.sup.onHit('4c5ce114686a1336e07', CTX);
  assert.equal(r.state, 'unverified'); assert.equal(x.changes(), 1); assert.ok(x.sup.busy());
  x.sup.tick(); assert.equal(x.sent.length, 0, 'no page yet'); assert.equal(x.pages.length, 1, 'the page is asked for');
  x.sup.ready();
  assert.equal(x.sent.length, 1); assert.equal(x.sent[0].id, r.id); assert.ok(x.sent[0].inFlightSince);
  x.clock.t += 60e3; x.sup.tick(); assert.equal(x.sent.length, 1, 'the lease holds');
  // the page checks the key, signs, a pool accepts
  x.sup.update(r.id, { verified: true });
  x.sup.update(r.id, { signed: { standardHex: '0200ff', txid: TX, userAmount: 7 } });
  assert.equal(x.store.get(r.id).state, 'signed');
  x.sup.accepted(r.id, { shield: { txid: TX } });
  assert.equal(x.sup.busy(), false);
  x.clock.t += 3600e3; x.sup.tick(); assert.equal(x.sent.length, 1, 'never again');
});

test('refused by both pools: retried on the schedule until accepted; offline does not count', () => {
  const x = rig(); x.sup.ready();
  const r = x.sup.onHit('1234abcd', CTX); x.sup.tick();
  assert.equal(x.sent.length, 1);
  x.sup.failed(r.id, { error: 'shield: 503; slipstream: timeout' });
  let s = x.store.get(r.id); assert.equal(s.attempts, 1); assert.equal(s.nextAttemptAt, x.clock.t + 30e3); assert.equal(s.inFlightSince, null);
  x.clock.t += 29e3; x.sup.tick(); assert.equal(x.sent.length, 1);
  x.clock.t += 2e3; x.sup.tick(); assert.equal(x.sent.length, 2, 'due after 30 s');
  x.sup.failed(r.id, { error: 'offline', offline: true });
  s = x.store.get(r.id); assert.equal(s.attempts, 1, 'offline does not count'); assert.equal(s.nextAttemptAt, x.clock.t + 10e3);
  x.clock.t += 10e3; x.sup.tick(); assert.equal(x.sent.length, 3);
  x.sup.failed(r.id, { error: 'both refused' });
  assert.equal(x.store.get(r.id).nextAttemptAt, x.clock.t + 60e3);
  // asleep for ten hours: on wake the overdue claim runs on the next tick
  x.clock.t += 10 * 3600e3; x.sup.tick(); assert.equal(x.sent.length, 4);
  x.sup.accepted(r.id, { slipstream: { txid: TX } }); assert.equal(x.sup.busy(), false);
});

test('the page dies mid-run: the lease runs out, that counts as a failed attempt, and it runs again', () => {
  const x = rig(); x.sup.ready();
  const r = x.sup.onHit('99', CTX); x.sup.tick(); assert.equal(x.sent.length, 1);
  x.clock.t += 181e3; x.sup.tick();
  const s = x.store.get(r.id); assert.equal(s.attempts, 1); assert.match(s.lastError, /did not finish/);
  x.clock.t += 31e3; x.sup.tick(); assert.equal(x.sent.length, 2);
});

test('a restart resumes every claim in progress from disk; the page is waited for and asked about once', () => {
  const a = rig(); const r1 = a.sup.onHit('aa', CTX); const r2 = a.sup.onHit('bb', { ...CTX, source: 'kangaroo', puzzle: 135, address: '16RGFo6hjq9ym6Pj7N5H7L1NR1rVPJyw2v' });
  a.sup.update(r1.id, { verified: true });   // (no lease needed to have been taken for the test)
  // the app crashes here; a new start on the same folder
  const b = rig(a.dir);
  b.sup.start(); assert.equal(b.sent.length, 0); assert.equal(b.pages.length, 1);
  b.clock.t += 61e3; b.sup.tick(); assert.deepEqual(b.notes, ['A prize claim is waiting']);
  b.clock.t += 61e3; b.sup.tick(); assert.equal(b.notes.length, 1, 'said once');
  b.sup.ready();
  assert.deepEqual(b.sent.map((r) => r.id).sort(), [r1.id, r2.id].sort());
  assert.equal(b.sent.find((r) => r.id === r1.id).state, 'found');
  assert.equal(b.sent.find((r) => r.id === r2.id).puzzle, 135);
});

test('the page is still loading when a claim is due: the lease is given back, it stays ready, the claim runs on the next tick', () => {
  const x = rig(); x.sup.ready(); x.refuse();
  const r = x.sup.onHit('cc', CTX); x.sup.tick();
  assert.equal(x.store.get(r.id).inFlightSince, null); assert.equal(x.sup.isPageReady(), true, 'a refused send is not a page gone');
  assert.equal(x.store.get(r.id).attempts, 0, 'not an attempt');
});

test('a signed transaction refused again and again is built afresh; the user can stop retrying (never automatic)', () => {
  const x = rig(); x.sup.ready();
  const r = x.sup.onHit('ab', CTX); x.sup.tick();
  x.sup.update(r.id, { verified: true });
  x.sup.update(r.id, { utxos: [{ txid: TX, vout: 0, value: 5 }], signed: { standardHex: '0200', txid: TX, userAmount: 4 } });
  const fresh = x.sup.update(r.id, { rebuild: true });
  assert.equal(fresh.state, 'found'); assert.equal(fresh.signed, null); assert.equal(fresh.utxos, null, 'fresh inputs too');
  assert.throws(() => x.sup.dismiss(r.id, 'x'), /only an unchecked key/, 'the page cannot drop a checked claim');
  const rec = x.sup.giveUp(r.id);
  assert.equal(rec.state, 'dismissed'); assert.match(rec.reason, /stopped by the user/); assert.equal(x.sup.busy(), false);
});

test('the page begins a claim itself: same record as the worker’s (its payout wins), lease taken, checked', () => {
  const x = rig(); x.sup.ready();
  const r = x.sup.onHit('dd', CTX);
  const b = x.sup.begin({ priv: '0xDD', verified: true }, { ...CTX, payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', source: 'page' });
  assert.equal(b.id, r.id); assert.equal(b.payout, PAY); assert.equal(b.state, 'found'); assert.ok(b.inFlightSince);
  x.sup.tick(); assert.equal(x.sent.length, 0, 'leased by the page: not sent again');
  // a key the page found false is dismissed
  const y = rig(); const s = y.sup.onHit('ee', CTX); y.sup.dismiss(s.id, 'CPU check failed'); assert.equal(y.sup.busy(), false);
});

test('updates from the page are checked and trimmed; the public summary has no key', () => {
  assert.throws(() => cleanUpdate({ utxos: [{ txid: 'x', vout: 0, value: 1 }] }), /bad utxo/);
  assert.throws(() => cleanUpdate({ signed: { standardHex: 'zz', txid: TX } }), /bad signed/);
  assert.deepEqual(cleanUpdate({ utxos: [{ txid: TX.toUpperCase(), vout: 1, value: '5', junk: 1 }], priv: '1', payout: 'x' }), { utxos: [{ txid: TX, vout: 1, value: 5 }] });
  const x = rig(); x.sup.ready(); const r = x.sup.onHit('ff', CTX);
  assert.throws(() => x.sup.accepted(r.id, { shield: { txid: 'short' } }), /pool txid/);
  assert.throws(() => x.sup.update('0000000000000000', {}), /no such claim/);
  const sum = x.sup.summary();
  assert.equal(sum.length, 1); assert.equal(JSON.stringify(sum).includes('"ff"'), false); assert.equal(sum[0].payout, PAY);
});

test('a disk error on one claim neither stops the others nor throws out of the timer', () => {
  const x = rig(); x.sup.ready();
  const a = x.sup.onHit('a1', CTX), b = x.sup.onHit('b2', CTX);
  const patch = x.store.patch;
  x.store.patch = (id, c) => { if (id === a.id) throw new Error('ENOSPC'); return patch(id, c); };
  assert.doesNotThrow(() => x.sup.tick());
  assert.deepEqual(x.sent.map((r) => r.id), [b.id], 'the other claim still ran');
});

test('a sealed record the keyring cannot open is never submitted or touched, and is reported once', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-sup-')), 'claims');
  const seal = { seal: (t) => `S:${t}`, open: (b) => b.slice(2) };
  const first = createClaimStore({ dir, sealer: seal });
  const r0 = first.begin({ priv: '4c5ce114686a1336e07', puzzle: 71, address: T71, payout: PAY, source: 'scan' });
  const file = path.join(dir, `claim-${r0.id}.json`), before = fs.readFileSync(file, 'utf8');
  const x = rig(dir);   // the same folder, no sealer: the record cannot open
  const store = createClaimStore({ dir, now: () => x.clock.t });
  const sent = [], notes = []; let changes = 0;
  const sup = createClaimSupervisor({ store, now: () => x.clock.t, setTimer: () => null, sendToPage: (r) => { sent.push(r); return true; },
    notify: (t) => notes.push(t), onChange: () => changes++ });
  sup.start(); sup.ready(); x.clock.t += 3600e3; sup.tick(); sup.tick();
  assert.equal(sent.length, 0, 'never submitted'); assert.equal(notes.length, 1, 'reported once'); assert.equal(changes, 1);
  assert.equal(sup.busy(), false); assert.equal(sup.summary()[0].sealedUnopened, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before); assert.deepEqual(fs.readdirSync(dir).filter((n) => /corrupt/.test(n)), []);
  assert.throws(() => sup.giveUp(r0.id), /sealed|no such claim/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

// ---- the claim file hooks (electron/claim-file.js is the real consumer; here they are recorded)
const U1 = [{ txid: '11'.repeat(32), vout: 0, value: 710000000 }];
const shieldOf = (o = {}) => ({ hex: '0200' + '11'.repeat(32).match(/../g).reverse().join('') + 'aa', txid: 'cd'.repeat(32), standardTxid: TX, userAmount: 5, shieldFee: 2, ...o });

test('cleanUpdate: signed takes an optional fee and rate; shield is checked and lowercased', () => {
  const s = { standardHex: '0200ff', txid: TX, userAmount: 7 };
  assert.deepEqual(cleanUpdate({ signed: { ...s, fee: 10000, feeRateSatPerVb: 69 } }).signed, { standardHex: '0200ff', txid: TX, userAmount: 7, fee: 10000, feeRateSatPerVb: 69 });
  assert.deepEqual(cleanUpdate({ signed: s }).signed, { standardHex: '0200ff', txid: TX, userAmount: 7 }, 'old shape still fine');
  for (const bad of [{ fee: -1 }, { fee: 1.5 }, { fee: '5' }, { feeRateSatPerVb: 0 }, { feeRateSatPerVb: NaN }, { feeRateSatPerVb: 100001 }]) assert.deepEqual(cleanUpdate({ signed: { ...s, ...bad } }).signed, { standardHex: '0200ff', txid: TX, userAmount: 7 }, JSON.stringify(bad));
  const ok = cleanUpdate({ shield: shieldOf({ hex: 'AABB', txid: 'CD'.repeat(32), standardTxid: TX.toUpperCase() }) }).shield;
  assert.deepEqual(ok, { hex: 'aabb', txid: 'cd'.repeat(32), standardTxid: TX, userAmount: 5, shieldFee: 2 });
  for (const bad of [null, {}, shieldOf({ hex: 'xyz' }), shieldOf({ hex: '' }), shieldOf({ hex: 'aa'.repeat(400001) }), shieldOf({ txid: 'ab' }), shieldOf({ standardTxid: 'ab' }), shieldOf({ userAmount: -1 }), shieldOf({ shieldFee: 1.5 }), shieldOf({ userAmount: '5' })]) {
    assert.throws(() => cleanUpdate({ shield: bad }), /bad Shield variant/, JSON.stringify(bad) && String(bad && bad.hex).slice(0, 8));
  }
  assert.deepEqual(cleanUpdate({ shield: shieldOf({ hex: 'aa'.repeat(400000) }) }).shield.hex.length, 800000, 'the cap is 800000 characters');
});

test('onSigned: on signed and shield updates and at start for signed claims; a throwing hook never throws out; onAccepted once', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-sup-')), 'claims');
  const x = rig(dir);
  const signedCalls = [], acceptedCalls = [], logs = [];
  const mk = (store, extra = {}) => createClaimSupervisor({ store, now: () => x.clock.t, setTimer: () => null, clearTimer: () => {}, log: (l) => logs.push(l),
    onSigned: (r) => signedCalls.push(r), onAccepted: (r) => acceptedCalls.push(r), ...extra });
  const sup = mk(x.store);
  const r = sup.onHit('4c5ce114686a1336e07', CTX);
  sup.update(r.id, { verified: true });
  assert.equal(signedCalls.length, 0, 'nothing signed yet');
  sup.update(r.id, { utxos: U1, signed: { standardHex: '0200ff', txid: TX, userAmount: 7, fee: 10, feeRateSatPerVb: 69 } });
  assert.equal(signedCalls.length, 1); assert.equal(signedCalls[0].signed.txid, TX); assert.ok(signedCalls[0].signed.at);
  sup.update(r.id, { shield: shieldOf() });
  assert.equal(signedCalls.length, 2); assert.equal(signedCalls[1].signed.shield.txid, 'cd'.repeat(32));
  sup.failed(r.id, { error: 'x' }); assert.equal(signedCalls.length, 2, 'other updates do not call it');
  // at start: a signed claim; a claim not signed is skipped
  const other = sup.onHit('1234', CTX); sup.update(other.id, { verified: true });
  signedCalls.length = 0;
  mk(x.store).start();
  assert.deepEqual(signedCalls.map((c) => c.id), [r.id]);
  // a hook that throws: update, start and accepted carry on
  const boom = mk(x.store, { onSigned: () => { throw new Error('disk full'); }, onAccepted: () => { throw new Error('cannot move'); } });
  boom.update(r.id, { shield: shieldOf() });
  assert.doesNotThrow(() => boom.start());
  assert.equal(boom.accepted(r.id, { shield: { txid: TX } }).state, 'accepted');
  assert.ok(logs.some((l) => /claim file failed \(disk full\)/.test(l)) && logs.some((l) => /claim file move failed \(cannot move\)/.test(l)));
  // onAccepted, once, with the receipt
  const s2 = rig(), calls = [];
  const sup2 = createClaimSupervisor({ store: s2.store, now: () => s2.clock.t, setTimer: () => null, clearTimer: () => {}, onAccepted: (rec) => calls.push(rec) });
  const r2 = sup2.onHit('4c5ce114686a1336e07', CTX); sup2.update(r2.id, { verified: true });
  sup2.update(r2.id, { signed: { standardHex: '0200ff', txid: TX, userAmount: 7 } });
  sup2.accepted(r2.id, { shield: { txid: TX } });
  assert.equal(calls.length, 1); assert.equal(calls[0].id, r2.id); assert.equal(calls[0].state, 'accepted');
});

test('cleanUpdate: signed.ladder is checked and kept; a bad version is refused', () => {
  const s = { standardHex: '0200ff', txid: TX, userAmount: 7 };
  const v = { hex: 'AABB', txid: 'CD'.repeat(32), fee: 5, userAmount: 6, feeRateSatPerVb: 200 };
  assert.deepEqual(cleanUpdate({ signed: { ...s, ladder: [v] } }).signed.ladder, [{ ...v, hex: 'aabb', txid: 'cd'.repeat(32) }]);
  assert.ok(!('ladder' in cleanUpdate({ signed: { ...s, ladder: [] } }).signed));
  for (const bad of [{ hex: 'zz' }, { hex: 'aa'.repeat(400001) }, { txid: 'x' }, { fee: -1 }, { userAmount: 1.5 }, { feeRateSatPerVb: 0 }])
    assert.throws(() => cleanUpdate({ signed: { ...s, ladder: [{ ...v, ...bad }] } }), /bad higher-fee version/, Object.keys(bad)[0]);
  assert.throws(() => cleanUpdate({ signed: { ...s, ladder: [v, v, v, v, v] } }), /bad higher-fee version/);
});

test('a full disk: an accepted and a stopped claim stay in progress, and end once there is room', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-sup-')), 'claims');
  let full = true, changes = 0;
  const files = new Set();
  const store = createClaimStore({ dir, keepKey: (k) => { if (full) throw new Error('ENOSPC: no space left on device'); files.add(k); } });
  const sup = createClaimSupervisor({ store, setTimer: () => null, onChange: () => changes++ });
  const a = sup.begin({ priv: '1234abcd' }, CTX), b = sup.begin({ priv: '5678' }, CTX);
  changes = 0;
  assert.ok(sup.accepted(a.id, { shield: { txid: TX } }).accepted, 'a pool has it: kept, not thrown');
  assert.throws(() => sup.giveUp(b.id), /could not be saved/);
  assert.throws(() => sup.dismiss(b.id, 'false key'), /could not be saved/);
  assert.equal(changes, 3, 'the error may come after the key got its file: the tray looks again');
  assert.deepEqual(sup.active().map((r) => r.priv).sort(), ['1234abcd', '5678']);
  assert.deepEqual(store.receipts(), []); assert.ok(sup.busy());
  full = false;
  assert.equal(sup.accepted(a.id, { shield: { txid: TX } }).state, 'accepted');
  assert.equal(sup.giveUp(b.id).state, 'dismissed');
  assert.equal(sup.busy(), false); assert.deepEqual([...files].sort(), ['1234abcd', '5678']);
  // found again after its claim ended: it may just have got its file, so the change is reported (the tray item)
  changes = 0;
  assert.equal(sup.begin({ priv: '5678' }, CTX).state, 'dismissed');
  assert.equal(changes, 1);
  // and after an error: the record could not be written, the key's file perhaps could
  assert.throws(() => createClaimSupervisor({ store: { begin: () => { throw new Error('EPERM'); } }, setTimer: () => null, onChange: () => changes++ }).begin({ priv: '9abc' }, CTX), /EPERM/);
  assert.equal(changes, 2);
});

// ---- a pool accepted, the claim cannot end --------------------------------------------------------------------------
const stuck = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kp-sup-')), 'claims');
  const x = { dir, clock: { t: 1_000_000 }, full: false, broken: false, sent: [], notes: [], done: [], keeps: 0 };
  x.store = createClaimStore({ dir, now: () => x.clock.t, keepKey: () => { x.keeps++; if (x.full) throw new Error('ENOSPC: no space left on device'); } });
  const patch = x.store.patch;
  x.store.patch = (id, c) => { if (x.broken && c.accepted) throw new Error('EROFS'); return patch(id, c); };
  x.make = () => createClaimSupervisor({ store: x.store, now: () => x.clock.t, rng: () => 0.5, setTimer: () => null, clearTimer: () => {},
    sendToPage: (r) => { x.sent.push(r); return true; }, notify: (t, b) => x.notes.push([t, b]), onAccepted: (r) => x.done.push(r) });
  x.sup = x.make(); x.sup.ready();
  x.r = x.sup.begin({ priv: '1234abcd', verified: true }, CTX);
  x.sup.update(x.r.id, { signed: { standardHex: '0200ff', txid: TX, userAmount: 7 } });
  x.full = true;
  return x;
};

test('accepted with no file for the key: kept, said once, never sent again, ended on the schedule once it can be', () => {
  const x = stuck();
  const r = x.sup.accepted(x.r.id, { shield: { txid: TX } });
  assert.deepEqual([r.state, r.accepted.pools, r.inFlightSince], ['signed', { shield: { txid: TX } }, null]);
  assert.deepEqual(x.store.get(x.r.id).accepted, r.accepted);
  assert.deepEqual(x.notes, [['BTC Puzzle Box: claim accepted, key file not written',
    "A private pool accepted the claim for puzzle #71. Its key could not be saved to a file of its own (ENOSPC: no space left on device), so the claim stays open, with the key in the app's claims folder. Free some disk space: the app tries again."]]);
  assert.equal(x.sup.busy(), false); assert.equal(x.sup.summary()[0].accepted, true);
  assert.throws(() => x.sup.giveUp(x.r.id), /already accepted/);
  const b = x.sup.begin({ priv: '1234abcd', verified: true }, CTX);
  assert.equal(b.id, x.r.id); assert.ok(b.accepted); assert.equal(b.inFlightSince, null, 'no lease');
  // 30 s, 1, 2, 5, 10, then every 15 minutes
  x.keeps = 0;
  for (const [n, s] of [30, 60, 120, 300, 600, 900, 900].entries()) {
    x.clock.t += s * 1000 - 1; x.sup.tick(); assert.equal(x.keeps, n, `not before ${s} s`);
    x.clock.t += 1; x.sup.tick(); assert.equal(x.keeps, n + 1);
  }
  assert.equal(x.sent.length, 0); assert.equal(x.notes.length, 1); assert.equal(x.done.length, 0);
  x.full = false; x.clock.t += 900e3; x.sup.tick(); x.sup.tick();
  assert.equal(x.done.length, 1); assert.equal(x.done[0].state, 'accepted');
  assert.deepEqual(x.sup.active(), []); assert.equal(x.sent.length, 0);
});

test('a restart ends an accepted claim at once, without the page', () => {
  const x = stuck();
  x.sup.accepted(x.r.id, { shield: { txid: TX } });
  x.full = false;
  x.make().start();
  assert.equal(x.done.length, 1); assert.equal(x.sent.length, 0);
});

test('when not even the record can say it, the acceptance is held for this run', () => {
  const x = stuck();
  x.broken = true;
  const r = x.sup.accepted(x.r.id, { slipstream: { txid: TX } });
  assert.ok(r.accepted); assert.ok(!x.store.get(x.r.id).accepted);
  assert.ok(x.sup.active()[0].accepted); assert.equal(x.sup.summary()[0].accepted, true); assert.equal(x.sup.summary()[0].running, false);
  assert.equal(x.sup.busy(), false);
  x.clock.t += 3600e3; x.sup.tick(); assert.equal(x.sent.length, 0); assert.equal(x.notes.length, 1);
  x.full = false; x.clock.t += 900e3; x.sup.tick();
  assert.equal(x.done.length, 1); assert.deepEqual(x.done[0].pools, { slipstream: { txid: TX } });
  assert.deepEqual(x.sup.active(), []);
});

test('ours: claims in progress, accepted ones and ones the user stopped, not a key dismissed as false', () => {
  const x = rig();
  assert.deepEqual(x.sup.ours(), []);
  const at = (puzzle, priv) => x.sup.onHit(priv, { ...CTX, puzzle });
  at(135, 'a1'); at(135, 'a2');
  const done = at(71, 'b1'); x.sup.update(done.id, { verified: true }); x.sup.accepted(done.id, { shield: { txid: TX } });
  x.sup.giveUp(at(66, 'c1').id);
  x.sup.dismiss(at(80, 'd1').id, 'the key does not unlock the target address (independent check)');
  assert.deepEqual(x.sup.ours(), [66, 71, 135]);
});
