'use strict';
// Loads the ES module through a data: URL so it works on any Node version.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert');

const load = async (rel) => import('data:text/javascript;base64,' +
  Buffer.from(fs.readFileSync(path.join(__dirname, '..', 'app', 'src', rel), 'utf8')).toString('base64'));

const ADDR = '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU';
const sha = (b) => crypto.createHash('sha256').update(b).digest();

// A minimal legacy tx paying `value` to the target script, to stand in for a post-snapshot deposit.
function fakeDeposit(script, value) {
  const le = (n, len) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b.subarray(0, len); };
  const sc = Buffer.from(script, 'hex');
  const hex = Buffer.concat([
    le(1, 4), Buffer.from([1]), crypto.randomBytes(32), le(0, 4), Buffer.from([0]), Buffer.from('ffffffff', 'hex'),
    Buffer.from([1]), le(value, 8), Buffer.from([sc.length]), sc, le(0, 4),
  ]);
  return { hex: hex.toString('hex'), txid: Buffer.from(sha(sha(hex))).reverse().toString('hex') };
}

async function setup() {
  const { PUZZLE_UTXOS } = await load('puzzle-utxos.js');
  const snapshot = PUZZLE_UTXOS.addresses[ADDR];
  const mod = await load('utxo-refresh.js');
  const script = mod.p2pkhScriptHex(ADDR);
  const mk = (utxos, txs = {}, failList = false) => async (url) => {
    const u = String(url);
    if (u.includes('/utxo')) return failList ? { ok: false, status: 503 } : { ok: true, json: async () => utxos };
    const m = /\/tx\/([0-9a-f]{64})\/hex/.exec(u);
    if (m && txs[m[1]]) return { ok: true, text: async () => txs[m[1]] };
    return { ok: false, status: 404 };
  };
  const live = (list) => list.map((s) => ({ txid: s.txid, vout: s.vout, value: s.value, status: { confirmed: true } }));
  return { snapshot, mod, script, mk, live };
}

test('p2pkh script', async () => {
  const { mod } = await setup();
  assert.equal(mod.p2pkhScriptHex(ADDR), '76a914f6f5431d25bbf7b12e8add9af5e3475c44a0a5b888ac');
});

test('snapshot prev txs parse and validate', async () => {
  const { snapshot, mod, script } = await setup();
  for (const u of snapshot) {
    const t = await mod.parseTx(u.prevTxHex);
    assert.equal(t.txid, u.txid); assert.equal(t.outs[u.vout].script, script); assert.equal(t.outs[u.vout].value, BigInt(u.value));
  }
});

test('live == snapshot: uses live set, nothing added/removed', async () => {
  const { snapshot, mod, mk, live } = await setup();
  const r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(live(snapshot)) });
  assert.equal(r.source, 'live'); assert.deepEqual(r.added, []); assert.deepEqual(r.removed, []);
  assert.equal(r.utxos.length, snapshot.length);
});

test('a snapshot UTXO was spent: it is removed from the claim', async () => {
  const { snapshot, mod, mk, live } = await setup();
  const spent = snapshot.find((u) => u.value === 7100000);
  const r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(live(snapshot.filter((u) => u !== spent))) });
  assert.equal(r.source, 'live'); assert.deepEqual(r.removed, [`${spent.txid}:${spent.vout}`]);
  assert.ok(!r.utxos.some((u) => u.txid === spent.txid));
});

test('a new deposit is fetched, verified and added; sub-dust and unconfirmed are ignored', async () => {
  const { snapshot, mod, script, mk, live } = await setup();
  const dep = fakeDeposit(script, 77729); const dust = fakeDeposit(script, 5000); const unconf = fakeDeposit(script, 90000);
  const list = [...live(snapshot),
    { txid: dep.txid, vout: 0, value: 77729, status: { confirmed: true } },
    { txid: dust.txid, vout: 0, value: 5000, status: { confirmed: true } },
    { txid: unconf.txid, vout: 0, value: 90000, status: { confirmed: false } }];
  const r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(list, { [dep.txid]: dep.hex, [dust.txid]: dust.hex, [unconf.txid]: unconf.hex }) });
  assert.equal(r.source, 'live'); assert.deepEqual(r.added, [`${dep.txid}:0`]);
  assert.equal(r.utxos.length, snapshot.length + 1);
});

test('a lying API (wrong tx, wrong value, wrong script) is dropped, not trusted', async () => {
  const { snapshot, mod, script, mk, live } = await setup();
  const good = fakeDeposit(script, 80000), other = fakeDeposit('76a914' + '00'.repeat(20) + '88ac', 80000);
  const list = [...live(snapshot),
    { txid: good.txid, vout: 0, value: 99999, status: { confirmed: true } },   // value mismatch
    { txid: other.txid, vout: 0, value: 80000, status: { confirmed: true } },  // pays someone else
    { txid: 'ab'.repeat(32), vout: 0, value: 80000, status: { confirmed: true } }]; // hex hashes to a different txid
  const r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(list, { [good.txid]: good.hex, [other.txid]: other.hex, ['ab'.repeat(32)]: good.hex }) });
  assert.equal(r.source, 'live'); assert.deepEqual(r.added, []); assert.equal(r.dropped.length, 3);
});

test('any failure falls back to the snapshot untouched', async () => {
  const { snapshot, mod, mk, live } = await setup();
  let r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk([], {}, true) });
  assert.equal(r.source, 'snapshot'); assert.strictEqual(r.utxos, snapshot);
  r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(r.source, 'snapshot');
  r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk([]) });                       // empty list
  assert.equal(r.source, 'snapshot');
  r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(live(snapshot.slice(3))) });   // ~0.001 BTC: below the 0.01 BTC minimum
  assert.equal(r.source, 'snapshot');
  r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: () => new Promise(() => {}), deadlineMs: 50 }); // hangs
  assert.equal(r.source, 'snapshot');
  // the whole balance is claimed, so a smaller live set (here ~0.072 BTC) is used rather than a snapshot full of spent inputs
  r = await mod.refreshUtxos(ADDR, snapshot, { fetchFn: mk(live(snapshot.slice(2))) });
  assert.equal(r.source, 'live'); assert.equal(r.utxos.length, 4);
});
