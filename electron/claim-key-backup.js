'use strict';
// A copy of this install's claim key somewhere else. The backup copy of a claim is encrypted to the claim key, so if the
// key file is lost (a reinstall, a dead disk) no copy can ever be opened. The app offers to save a copy (to a USB stick, a
// synced folder, a password manager's attachment) and keeps reminding until one is saved or the user says they made one.
//
// saveKeyCopy copies the file byte for byte, 0600, never over an existing file and never over the key itself, reads the
// copy back and checks it is the same key, then records where and when (a small state file next to the key; no secret
// in it). backupState says whether this key (by npub) has a recorded copy. Pure Node, testable.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STATE = 'backup.json';
const stateFile = (keyFile) => path.join(path.dirname(keyFile), STATE);
// parse/text: how the install's key file is read and written (scripts/claim-key.mjs parseKey / keyText: on Windows
// the private part is sealed). The defaults read and write a plain key file.
const plainParse = (text) => {
  const k = JSON.parse(text);
  if (!/^npub1/.test(k.npub) || !/^nsec1/.test(k.nsec)) throw new Error('not a claim key file');
  return k;
};
const readKey = (file, parse = plainParse) => parse(fs.readFileSync(file, 'utf8'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// -> { npub, at, savedTo } of the recorded copy of THIS key, or null
function backupState(keyFile, { parse } = {}) {
  try {
    const { npub } = readKey(keyFile, parse);
    const s = JSON.parse(fs.readFileSync(stateFile(keyFile), 'utf8'));
    return s && s.npub === npub && typeof s.at === 'string' && typeof s.savedTo === 'string' ? { npub, at: s.at, savedTo: s.savedTo } : null;
  } catch { return null; }
}

// The copy is always a plain key file (text(key, { seal: false })): a sealed one would open only on this computer.
function saveKeyCopy({ keyFile, dest, now = () => new Date(), parse, text }) {
  if (typeof dest !== 'string' || !dest.trim()) throw new Error('no destination');
  const to = path.resolve(dest);
  const key = readKey(keyFile, parse);
  const src = text ? Buffer.from(text(key, { seal: false })) : fs.readFileSync(keyFile);
  if (to === path.resolve(keyFile) || path.dirname(to) === path.dirname(path.resolve(keyFile))) throw new Error('choose a place outside the claim key folder: a copy next to the key is lost with it');
  fs.writeFileSync(to, src, { mode: 0o600, flag: 'wx' });   // wx: never overwrite anything
  const back = fs.readFileSync(to);
  if (sha(back) !== sha(src) || readKey(to).npub !== key.npub) { try { fs.unlinkSync(to); } catch { /* best effort */ } throw new Error('the copy did not read back the same; nothing was recorded'); }
  const rec = { npub: key.npub, at: now().toISOString(), savedTo: to };
  fs.writeFileSync(stateFile(keyFile), JSON.stringify(rec, null, 1) + '\n', { mode: 0o600 });
  return rec;
}

// Put a saved copy back (after a reinstall, on a new computer): the copy must be a claim key file whose pair WORKS
// (verify: encrypts a test copy to the npub and opens it with the nsec). The key this install has now is never
// deleted: it is kept next to it as claim-key.json.replaced-<time>. The copy it came from counts as the saved copy.
// Returns { npub, replaced (file or null), same (true when the copy IS the current key) }.
async function restoreKey({ keyFile, source, verify, now = () => new Date(), parse, text }) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('no file chosen');
  const from = path.resolve(source);
  if (from === path.resolve(keyFile)) throw new Error('that is the key this install already uses');
  let raw, k;
  try { raw = fs.readFileSync(from); k = readKey(from, parse); } catch (e) { throw new Error(`not a claim key file (${e.code || e.message})`); }
  if (!/^npub1[02-9ac-hj-np-z]{58}$/.test(k.npub) || !/^nsec1[02-9ac-hj-np-z]{58}$/.test(k.nsec)) throw new Error('not a claim key file (bad npub / nsec)');
  let works = false;
  try { works = await verify(k.npub, k.nsec); } catch { works = false; }
  if (!works) throw new Error('this key pair does not work (its test copy could not be opened); nothing was changed');
  let current = null;
  try { current = readKey(keyFile, parse).npub; } catch { current = null; }
  if (text) raw = Buffer.from(text(k, { seal: true }));   // this install's file: sealed again where the app seals
  // the file it came from is a copy elsewhere, unless it sits in the key's own folder (an old .replaced key)
  const elsewhere = path.dirname(from) !== path.dirname(path.resolve(keyFile));
  const record = () => { if (elsewhere) fs.writeFileSync(stateFile(keyFile), JSON.stringify({ npub: k.npub, at: now().toISOString(), savedTo: from }, null, 1) + '\n', { mode: 0o600 }); };
  if (current === k.npub) { record(); return { npub: k.npub, replaced: null, same: true }; }
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  // Never a moment without a key file: the new key is written and flushed first, the current one is COPIED aside
  // (flushed), and only then does one atomic rename put the new key in place.
  const tmp = `${keyFile}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, raw); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  let replaced = null;
  if (fs.existsSync(keyFile)) {
    replaced = `${keyFile}.replaced-${now().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(keyFile, replaced, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(replaced, 0o600);
    // 'r+', not 'r': Windows refuses to flush a handle that was opened read-only (EPERM)
    const rfd = fs.openSync(replaced, 'r+'); try { fs.fsyncSync(rfd); } finally { fs.closeSync(rfd); }
  }
  fs.renameSync(tmp, keyFile);
  if (elsewhere) record(); else { try { fs.unlinkSync(stateFile(keyFile)); } catch { /* none */ } }
  return { npub: k.npub, replaced, same: false };
}

// Is the 'save a copy' reminder due? At most once every 24 hours.
const backupNagDue = (lastIso, now = Date.now()) => { const t = Date.parse(lastIso); return !Number.isFinite(t) || now - t >= 24 * 3600 * 1000; };

module.exports = { saveKeyCopy, backupState, restoreKey, backupNagDue, STATE };
