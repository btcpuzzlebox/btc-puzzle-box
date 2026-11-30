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
const readKey = (file) => {
  const k = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!/^npub1/.test(k.npub) || !/^nsec1/.test(k.nsec)) throw new Error('not a claim key file');
  return k;
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// -> { npub, at, savedTo } of the recorded copy of THIS key, or null
function backupState(keyFile) {
  try {
    const { npub } = readKey(keyFile);
    const s = JSON.parse(fs.readFileSync(stateFile(keyFile), 'utf8'));
    return s && s.npub === npub && typeof s.at === 'string' && typeof s.savedTo === 'string' ? { npub, at: s.at, savedTo: s.savedTo } : null;
  } catch { return null; }
}

function saveKeyCopy({ keyFile, dest, now = () => new Date() }) {
  if (typeof dest !== 'string' || !dest.trim()) throw new Error('no destination');
  const to = path.resolve(dest);
  const src = fs.readFileSync(keyFile);
  const key = readKey(keyFile);
  if (to === path.resolve(keyFile) || path.dirname(to) === path.dirname(path.resolve(keyFile))) throw new Error('choose a place outside the claim key folder: a copy next to the key is lost with it');
  fs.writeFileSync(to, src, { mode: 0o600, flag: 'wx' });   // wx: never overwrite anything
  const back = fs.readFileSync(to);
  if (sha(back) !== sha(src) || readKey(to).npub !== key.npub) { try { fs.unlinkSync(to); } catch { /* best effort */ } throw new Error('the copy did not read back the same; nothing was recorded'); }
  const rec = { npub: key.npub, at: now().toISOString(), savedTo: to };
  fs.writeFileSync(stateFile(keyFile), JSON.stringify(rec, null, 1) + '\n', { mode: 0o600 });
  return rec;
}

module.exports = { saveKeyCopy, backupState, STATE };
