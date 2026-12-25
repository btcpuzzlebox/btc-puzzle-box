'use strict';
// Claims in progress, on disk (CONTEXT.md: "claim in progress"). A key found is written here by the main process the
// moment the worker reports it, before anything else can fail, and the record stays until a private pool accepted the
// claim. It lives in the app's own folder (not in the page's storage, which is tied to the page's port), so a crash, a
// reload, a closed window or a port change never loses it: the next start resumes it.
//
//   <dir>/claim-<id>.json        a claim in progress (0600, folder 0700)
//   <dir>/done/claim-<id>.json   its receipt once accepted or dismissed: the private key is replaced by a fingerprint
//
// The key also gets a file of its own, whichever engine found it: keepKey(priv), which returns once a file holds the key
// and throws if none can be written. The receipt has no key, so a claim ends only after keepKey succeeded.
//
// A signed claim a pool accepted, but whose end could not be written (no room for the key's file or the receipt),
// stays signed and says so in accepted: { pools, at }. It is never sent again (electron/claim-supervisor.js).
//
// States only move forward:  unverified -> found -> signed -> accepted | dismissed
//   unverified  the worker reported the key; the page has not checked it yet
//   found       the page checked it (the key unlocks the target address)
//   signed      the claim transaction is built and kept here before it is first submitted: a retry resends exactly it
// Writes are atomic (temp file, fsync, rename): a record is always the old version or the new one. A record that does not
// parse is renamed *.corrupt, never deleted. Pure Node; fs, clock and ids are injectable for tests.
//
// With a sealer (the Linux login keyring or the Windows account, electron/key-sealer.js) a record made from now on holds privSealed and privFp
// instead of priv. The key is written plain first, then sealed, opened again and compared, and only then is the record
// rewritten sealed; if any step fails it stays plain. A record already plain stays plain until it ends. A sealed record
// that will not open here (a locked or reset keyring, a reset Windows password) is kept exactly as it is: listed as sealedUnopened with priv null,
// never renamed, never changed, never ended. In memory a sealed record carries sealed: true (never written).
const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sealChecked } = require('./key-sealer');

const STATES = ['unverified', 'found', 'signed', 'accepted', 'dismissed'];
const ACTIVE = new Set(['unverified', 'found', 'signed']);
const HEX = (max) => new RegExp(`^[0-9a-f]{1,${max}}$`, 'i');
const ID_RE = /^[0-9a-f]{16}$/;
const TXID_RE = /^[0-9a-f]{64}$/i;
const ADDR_RE = /^(1|3)[1-9A-HJ-NP-Za-km-z]{25,34}$|^bc1[02-9ac-hj-np-z]{11,87}$/;
const SOURCES = new Set(['scan', 'kangaroo', 'page', 'found-key-file']);

const normPriv = (h) => String(h).toLowerCase().replace(/^0x/, '').replace(/^0+(?=.)/, '');
const fingerprint = (priv) => crypto.createHash('sha256').update(normPriv(priv)).digest('hex').slice(0, 8);

// Windows: a rename fails while another program (antivirus, a backup) holds the file for a moment
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_TRIES = 10, RENAME_WAIT_MS = 100;
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// the pools that took a claim, as they are kept
const acceptedPools = (pools) => {
  const ok = Object.entries(pools || {}).filter(([k, v]) => (k === 'shield' || k === 'slipstream') && v && TXID_RE.test(String(v.txid)));
  if (!ok.length) throw new Error('claim: accepted needs a pool txid');
  return Object.fromEntries(ok.map(([k, v]) => [k, { txid: String(v.txid).toLowerCase() }]));
};

// isValidAddress: the app's checksum-checking validator (electron/address.js); the default is only a shape check
function createClaimStore({ dir, sealer = null, keepKey = () => {}, fs = nodeFs, now = () => Date.now(), randomId = () => crypto.randomBytes(8).toString('hex'), log = () => {},
                            isValidAddress = (a) => ADDR_RE.test(String(a)), sleep = sleepSync } = {}) {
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
    // Not writeSync: a nearly full disk may take only part of the text, and writeSync does not call that an error. Such a
    // part is taken away again: the key's own file may need the room.
    let whole = false;
    try { fs.writeFileSync(fd, JSON.stringify(obj, null, 1) + '\n'); whole = true; fs.fsyncSync(fd); }
    catch (e) { if (!whole) { try { fs.unlinkSync(tmp); } catch { /* leave it */ } } throw e; }
    finally { fs.closeSync(fd); }
    for (let tries = 1; ; tries++) {
      try { fs.renameSync(tmp, file); break; }
      catch (e) { if (tries >= RENAME_TRIES || !RENAME_BUSY.has(e.code)) throw e; }
      sleep(RENAME_WAIT_MS);
    }
    try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not every fs allows it */ }
  };

  // a record as it is written plain: the key in priv, none of the in-memory marks
  const plainOf = (r) => { const { sealed, sealedUnopened, privSealed, ...rest } = r; return rest; };
  // Write a record. A sealed one (sealIt) is rewritten sealed once the key has been sealed and opened again to the same
  // value. A new record goes to disk plain first (first: true), so the key is safe before anything else can fail; for a
  // record already on disk the old file stays until the sealed one replaces it, which is the same promise. Returns
  // whether the record on disk is sealed.
  const persist = (file, r, { sealIt, first = false }) => {
    if (!sealer || !sealIt) { writeAtomic(file, plainOf(r)); return false; }
    if (first) writeAtomic(file, plainOf(r));
    const s = sealChecked(sealer, r.priv);
    if (s) {
      try {
        const { priv, sealed, sealedUnopened, privSealed, ...rest } = r;
        writeAtomic(file, { ...rest, privFp: fingerprint(priv), privSealed: s });
        return true;
      } catch (e) { log(`claim record ${path.basename(file)}: could not write it sealed (${e.message}); kept plain`); }
    } else log(`claim record ${path.basename(file)}: the seal did not check out; kept plain`);
    if (!first) writeAtomic(file, plainOf(r));
    return false;
  };
  const stamp = (r, sealed) => { const n = { ...r }; if (sealed) n.sealed = true; else delete n.sealed; return n; };

  const valid = (r) => r && r.v === 1 && ID_RE.test(r.id) && STATES.includes(r.state) &&
    (HEX(64).test(String(r.priv || '')) || (typeof r.privSealed === 'string' && r.privSealed.length > 0)) &&
    Number.isInteger(r.puzzle) && isValidAddress(String(r.address)) && isValidAddress(String(r.payout));

  // a sealed record, opened in memory; one that will not open stays as it is on disk and is only marked
  const openSealed = (r) => {
    try {
      const priv = sealer.open(r.privSealed);
      if (!HEX(64).test(String(priv)) || (r.privFp && fingerprint(priv) !== r.privFp)) throw new Error('opened to something else');
      return { ...r, priv: normPriv(priv), sealed: true };
    } catch (e) {
      log(`claim record ${r.id} is sealed and cannot be opened here (${e && e.message ? e.message : e}); it is kept as it is`);
      return { ...r, priv: null, sealedUnopened: true };
    }
  };

  // every record in the folder; one that does not parse is set aside (renamed, never deleted) and reported
  const readAll = () => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!/^claim-[0-9a-f]{16}\.json$/.test(n)) continue;
      const f = path.join(dir, n);
      // A file that cannot be read right now (another program holds it: antivirus, `--show-found-key`) is skipped for
      // this pass and read again on the next; only contents that are not a valid record are set aside as .corrupt.
      let text;
      try { text = fs.readFileSync(f, 'utf8'); } catch (e) { log(`claim record ${n} could not be read this time (${e.code || e.message}); trying again later`); continue; }
      try {
        const r = JSON.parse(text);
        if (!valid(r)) throw new Error('not a valid claim record');
        out.push(r.priv ? r : openSealed(r));
      } catch (e) {
        try { fs.renameSync(f, `${f}.corrupt-${now()}`); } catch { /* leave it */ }
        log(`claim record ${n} is not a valid record (${e.message}); kept as .corrupt`);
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
    // The key's own file, also for a claim that is already there or ended before. The record comes first, and the claim
    // goes on without the file: finish insists on it.
    const kept = (r) => { try { keepKey(p); } catch (e) { log(`claim ${r.id}: the key has no file of its own yet (${e.message})`); } return r; };
    const same = active().find((r) => (r.priv ? normPriv(r.priv) === p : r.privFp === fingerprint(p)));   // an unopened one has only its fingerprint
    if (same) return kept(same);
    const done = receipts().find((r) => r.privFp === fingerprint(p) && r.puzzle === puzzle);
    if (done) {
      // its receipt has no key: without a file the caller must know that nothing on disk holds it (never written)
      try { keepKey(p); } catch (e) { log(`claim ${done.id}: the key has no file of its own yet (${e.message})`); return { ...done, keyUnsaved: e.message }; }
      return done;
    }
    const t = now();
    const r = { v: 1, id: randomId(), state: 'unverified', foundAt: t, source, priv: p, puzzle, address, payout,
                utxos: null, signed: null, attempts: 0, nextAttemptAt: null, inFlightSince: null, lastAttemptAt: null, lastError: '' };
    if (!ID_RE.test(r.id)) throw new Error('claim: bad id');
    let sealed;
    try { sealed = persist(fileOf(r.id), r, { sealIt: true, first: true }); }
    catch (e) {   // no record: the key's own file does not depend on it
      // a rename that failed leaves the record as .tmp, the key plain in it: it goes once the key has its file
      const tmp = `${fileOf(r.id)}.tmp`;
      try { keepKey(p); try { fs.unlinkSync(tmp); } catch { /* none */ } }
      catch (err) {
        log(`claim ${r.id}: the key has no file of its own yet (${err.message})`);
        if (fs.existsSync(tmp)) log(`claim ${r.id}: ${tmp} is the only copy of the key on disk; it was left there`);
      }
      throw e;
    }
    return kept(stamp(r, sealed));
  };

  // Only these fields change after a record is made; the key, puzzle, target and payout never do.
  const patch = (id, change) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    if (r.sealedUnopened) throw new Error('claim: this record is sealed and cannot be opened here; it was left as it is');
    const next = { ...r };
    if (change.verified === true) { if (r.state === 'unverified') next.state = 'found'; }
    if (change.rebuild === true && r.state === 'signed') { next.state = 'found'; next.signed = null; next.utxos = null; }   // fresh fee and inputs
    if (change.utxos !== undefined) next.utxos = change.utxos;
    if (change.signed !== undefined) {
      if (r.state === 'unverified') throw new Error('claim: the key was not checked yet');
      next.signed = { ...change.signed, at: now() }; next.state = 'signed';
    }
    if (change.shield !== undefined) {   // Rebar Shield's variant of the stored claim: only for the very transaction stored
      const sh = change.shield;
      if (r.state !== 'signed' || !r.signed) throw new Error('claim: there is no signed transaction to add the Shield variant to');
      if (sh.standardTxid !== r.signed.txid) throw new Error('claim: the Shield variant belongs to another signed transaction');
      const hex = String(sh.hex).toLowerCase();
      const outpoints = Array.isArray(r.utxos) ? r.utxos : [];
      if (!outpoints.length || !outpoints.every((u) => hex.includes(Buffer.from(String(u.txid), 'hex').reverse().toString('hex')))) throw new Error('claim: the Shield variant does not spend the same inputs');
      next.signed = { ...r.signed, shield: { hex: sh.hex, txid: sh.txid, userAmount: sh.userAmount, shieldFee: sh.shieldFee, at: now() } };
    }
    if (change.accepted !== undefined) {
      if (next.state !== 'signed' || !next.signed) throw new Error('claim: only a signed claim can be marked accepted');
      next.accepted = { pools: acceptedPools(change.accepted.pools), at: now() };
      next.inFlightSince = null;
    }
    for (const k of ['attempts', 'nextAttemptAt', 'inFlightSince', 'lastAttemptAt', 'lastError']) if (change[k] !== undefined) next[k] = change[k];
    return stamp(next, persist(fileOf(id), next, { sealIt: !!r.sealed }));
  };

  // The end of a claim in progress: a receipt in done/ without the private key, then the record goes, and with it any
  // .tmp an earlier write of it left (a rename that failed for good): the key is in that file too.
  const finish = (id, state, extra) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    if (r.sealedUnopened) throw new Error('claim: this record is sealed and cannot be opened here; it was kept');
    const { priv, sealed, sealedUnopened, privSealed, accepted, ...rest } = r;   // a receipt says accepted by its state
    // The key leaves the record only once a file of its own holds it: otherwise nothing is written or removed.
    try { keepKey(priv); }
    catch (e) {
      const why = `the key could not be saved to a file of its own (${e.message})`;
      log(`claim ${id}: ${why}`);
      throw Object.assign(new Error(why), { why: e.message });
    }
    // the receipt keeps the txids of the Shield variant and of the higher-fee versions, not their hex (the standard hex
    // and the inputs stay, as before)
    if (rest.signed && rest.signed.shield) { const { hex, ...shieldRest } = rest.signed.shield; rest.signed = { ...rest.signed, shield: shieldRest }; }
    if (rest.signed && rest.signed.ladder) rest.signed = { ...rest.signed, ladder: rest.signed.ladder.map(({ hex, ...v }) => v) };
    const receipt = { ...rest, state, privFp: fingerprint(priv), endedAt: now(), inFlightSince: null, nextAttemptAt: null, ...extra };
    writeAtomic(path.join(doneDir, `claim-${id}.json`), receipt);
    // before the record: the record and the key's own file still hold the key, and no crash can leave the .tmp alone
    const tmp = `${fileOf(id)}.tmp`;
    try { fs.unlinkSync(tmp); }
    catch (e) { if (e.code !== 'ENOENT') log(`claim ${id}: ${tmp} could not be removed (${e.code || e.message}); the key is in it`); }
    fs.unlinkSync(fileOf(id));
    return receipt;
  };
  // An error from finish is marked (ending): a pool has the claim, only its end could not be written.
  const accept = (id, pools) => {
    const took = acceptedPools(pools);
    try { return finish(id, 'accepted', { pools: took }); }
    catch (e) { e.ending = true; throw e; }
  };
  // an unchecked key the page found false; or, with { any: true }, the user giving up (never automatic)
  const dismiss = (id, reason, { any = false } = {}) => {
    const r = get(id);
    if (!r) throw new Error('claim: no such claim in progress');
    if (r.sealedUnopened) throw new Error('claim: this record is sealed and cannot be opened here; it was kept');
    if (r.state !== 'unverified' && !any) throw new Error('claim: only an unchecked key can be dismissed');
    return finish(id, 'dismissed', { reason: String(reason || '').slice(0, 200) });
  };

  return { dir, fileOf, active, get, begin, patch, accept, dismiss, receipts, fingerprint };
}

module.exports = { createClaimStore, ACTIVE_STATES: ACTIVE, fingerprint };
