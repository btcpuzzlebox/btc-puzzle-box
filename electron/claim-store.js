'use strict';
// Claims in progress, on disk (CONTEXT.md: "claim in progress"). A key found is written here by the main process the
// moment the worker reports it, before anything else can fail, and the record stays until a private pool accepted the
// claim. It lives in the app's own folder (not in the page's storage, which is tied to the page's port), so a crash, a
// reload, a closed window or a port change never loses it: the next start resumes it.
//
//   <dir>/claim-<id>.json        a claim in progress (0600, folder 0700)
//   <dir>/done/claim-<id>.json   its receipt once accepted or dismissed: the private key is replaced by a fingerprint
//
// States only move forward:  unverified -> found -> signed -> accepted | dismissed
//   unverified  the worker reported the key; the page has not checked it yet
//   found       the page checked it (the key unlocks the target address)
//   signed      the claim transaction is built and kept here before it is first submitted: a retry resends exactly it
// Writes are atomic (temp file, fsync, rename): a record is always the old version or the new one. A record that does not
// parse is renamed *.corrupt, never deleted. Pure Node; fs, clock and ids are injectable for tests.
const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATES = ['unverified', 'found', 'signed', 'accepted', 'dismissed'];
const ACTIVE = new Set(['unverified', 'found', 'signed']);
const HEX = (max) => new RegExp(`^[0-9a-f]{1,${max}}$`, 'i');
const ID_RE = /^[0-9a-f]{16}$/;
const TXID_RE = /^[0-9a-f]{64}$/i;
const ADDR_RE = /^(1|3)[1-9A-HJ-NP-Za-km-z]{25,34}$|^bc1[02-9ac-hj-np-z]{11,87}$/;
const SOURCES = new Set(['scan', 'kangaroo', 'page', 'found-key-file']);

const normPriv = (h) => String(h).toLowerCase().replace(/^0x/, '').replace(/^0+(?=.)/, '');
const fingerprint = (priv) => crypto.createHash('sha256').update(normPriv(priv)).digest('hex').slice(0, 8);

// isValidAddress: the app's checksum-checking validator (electron/address.js); the default is only a shape check
function createClaimStore({ dir, fs = nodeFs, now = () => Date.now(), randomId = () => crypto.randomBytes(8).toString('hex'), log = () => {},
                            isValidAddress = (a) => ADDR_RE.test(String(a)) } = {}) {
  if (!dir) throw new Error('claim store needs a folder');
  const doneDir = path.join(dir, 'done');
  const fileOf = (id) => path.join(dir, `claim-${id}.json`);
  const ensureDirs = () => {
    fs.mkdirSync(doneDir, { recursive: true, mode: 0o700 });
    for (const d of [dir, doneDir]) { try { fs.chmodSync(d, 0o700); } catch { /* best effort */ } }
  };

  const writeAtomic = (file, obj) => {
    ensureDirs();
    const tmp = `${file}.tmp`;
    try { fs.unlinkSync(tmp); } catch { /* none */ }
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeSync(fd, JSON.stringify(obj, null, 1) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not every fs allows it */ }
  };

  const valid = (r) => r && r.v === 1 && ID_RE.test(r.id) && STATES.includes(r.state) && HEX(64).test(String(r.priv || '')) &&
    Number.isInteger(r.puzzle) && isValidAddress(String(r.address)) && isValidAddress(String(r.payout));

  // every record in the folder; one that does not parse is set aside (renamed, never deleted) and reported
  const readAll = () => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!/^claim-[0-9a-f]{16}\.json$/.test(n)) continue;
      const f = path.join(dir, n);
      try {
        const r = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!valid(r)) throw new Error('not a valid claim record');
        out.push(r);
      } catch (e) {
        try { fs.renameSync(f, `${f}.corrupt-${now()}`); } catch { /* leave it */ }
        log(`claim record ${n} could not be read (${e.message}); kept as .corrupt`);
      }
    }
    return out.sort((a, b) => a.foundAt - b.foundAt);
  };

  const active = () => readAll().filter((r) => ACTIVE.has(r.state));
  const get = (id) => (ID_RE.test(String(id)) ? active().find((r) => r.id === id) || null : null);
  const receipts = () => {
    let names = [];
    try { names = fs.readdirSync(doneDir); } catch { return []; }
    return names.filter((n) => /^claim-[0-9a-f]{16}\.json$/.test(n)).map((n) => { try { return JSON.parse(fs.readFileSync(path.join(doneDir, n), 'utf8')); } catch { return null; } }).filter(Boolean);
  };

  // A key found: the record of its claim. The same key again returns the claim already there (or its receipt).
  const begin = ({ priv, puzzle, address, payout, source }) => {
    if (!HEX(64).test(String(priv || '').replace(/^0x/i, ''))) throw new Error('claim: bad private key');
    if (!Number.isInteger(puzzle) || puzzle < 1 || puzzle > 256) throw new Error('claim: bad puzzle number');
    if (!isValidAddress(String(address))) throw new Error('claim: bad target address');
    if (!isValidAddress(String(payout))) throw new Error('claim: a valid payout address is required');
    if (!SOURCES.has(source)) throw new Error('claim: bad source');
    const p = normPriv(priv);
    const same = active().find((r) => normPriv(r.priv) === p);
    if (same) return same;
    const done = receipts().find((r) => r.privFp === fingerprint(p) && r.puzzle === puzzle);
    if (done) return done;
    const t = now();
    const r = { v: 1, id: randomId(), state: 'unverified', foundAt: t, source, priv: p, puzzle, address, payout,
                utxos: null, signed: null, attempts: 0, nextAttemptAt: null, inFlightSince: null, lastAttemptAt: null, lastError: '' };
    if (!ID_RE.test(r.id)) throw new Error('claim: bad id');
    writeAtomic(fileOf(r.id), r);
    return r;
  };

  // Only these fields change after a record is made; the key, puzzle, target and payout never do.
  const patch = (id, change) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    const next = { ...r };
    if (change.verified === true) { if (r.state === 'unverified') next.state = 'found'; }
    if (change.rebuild === true && r.state === 'signed') { next.state = 'found'; next.signed = null; next.utxos = null; }   // fresh fee and inputs
    if (change.utxos !== undefined) next.utxos = change.utxos;
    if (change.signed !== undefined) {
      if (r.state === 'unverified') throw new Error('claim: the key was not checked yet');
      next.signed = change.signed; next.state = 'signed';
    }
    for (const k of ['attempts', 'nextAttemptAt', 'inFlightSince', 'lastAttemptAt', 'lastError']) if (change[k] !== undefined) next[k] = change[k];
    writeAtomic(fileOf(id), next);
    return next;
  };

  // The end of a claim in progress: a receipt in done/ without the private key, then the record goes.
  const finish = (id, state, extra) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    const { priv, ...rest } = r;
    const receipt = { ...rest, state, privFp: fingerprint(priv), endedAt: now(), inFlightSince: null, nextAttemptAt: null, ...extra };
    writeAtomic(path.join(doneDir, `claim-${id}.json`), receipt);
    fs.unlinkSync(fileOf(id));
    return receipt;
  };
  const accept = (id, pools) => {
    const ok = Object.entries(pools || {}).filter(([k, v]) => (k === 'shield' || k === 'slipstream') && v && TXID_RE.test(String(v.txid)));
    if (!ok.length) throw new Error('claim: accepted needs a pool txid');
    return finish(id, 'accepted', { pools: Object.fromEntries(ok.map(([k, v]) => [k, { txid: String(v.txid).toLowerCase() }])) });
  };
  // an unchecked key the page found false; or, with { any: true }, the user giving up (never automatic)
  const dismiss = (id, reason, { any = false } = {}) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    if (r.state !== 'unverified' && !any) throw new Error('claim: only an unchecked key can be dismissed');
    return finish(id, 'dismissed', { reason: String(reason || '').slice(0, 200) });
  };

  return { dir, active, get, begin, patch, accept, dismiss, receipts, fingerprint };
}

module.exports = { createClaimStore, ACTIVE_STATES: ACTIVE, fingerprint };
