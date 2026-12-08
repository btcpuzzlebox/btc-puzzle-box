'use strict';
// electron/key-sealer.js: a Linux sealer only with a real login keyring, a Windows one with DPAPI; every doubt means no
// sealer; a seal is checked.
const test = require('node:test');
const assert = require('node:assert');
const { makeSealer, sealChecked, sealerLabel } = require('../electron/key-sealer');

const ss = (backend, extra = {}) => ({
  isEncryptionAvailable: () => true, getSelectedStorageBackend: () => backend,
  encryptString: (t) => Buffer.from(`ENC:${t}`), decryptString: (b) => b.toString().replace(/^ENC:/, ''), ...extra,
});

test('each keyring backend gives a sealer that round-trips; basic_text and unknown give none', () => {
  for (const b of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
    const s = makeSealer({ safeStorage: ss(b), platform: 'linux' });
    assert.ok(s, b); assert.equal(s.backend, b);
    assert.equal(s.open(s.seal('abc123')), 'abc123');
  }
  for (const b of ['basic_text', 'unknown', 'something_new', undefined]) assert.equal(makeSealer({ safeStorage: ss(b), platform: 'linux' }), null, String(b));
});

test('not available, a throw anywhere, another platform, or no safeStorage: no sealer', () => {
  assert.equal(makeSealer({ safeStorage: ss('gnome_libsecret', { isEncryptionAvailable: () => false }), platform: 'linux' }), null);
  assert.equal(makeSealer({ safeStorage: ss('gnome_libsecret', { isEncryptionAvailable: () => { throw new Error('no dbus'); } }), platform: 'linux' }), null);
  assert.equal(makeSealer({ safeStorage: ss('gnome_libsecret', { getSelectedStorageBackend: () => { throw new Error('old electron'); } }), platform: 'linux' }), null);
  assert.equal(makeSealer({ platform: 'linux' }), null);
});

// Windows: DPAPI through safeStorage. Available is enough; getSelectedStorageBackend is Linux-only and never asked.
const winSs = (extra = {}) => ss(undefined, { getSelectedStorageBackend: () => { throw new Error('Linux only'); }, ...extra });

test('Windows with DPAPI available gives a sealer that round-trips, backend dpapi, without asking for a backend', () => {
  let asked = 0;
  const s = makeSealer({ safeStorage: winSs({ getSelectedStorageBackend: () => { asked++; return 'basic_text'; } }), platform: 'win32' });
  assert.ok(s); assert.equal(s.backend, 'dpapi'); assert.equal(asked, 0);
  assert.equal(s.open(s.seal('abc123')), 'abc123');
  assert.equal(s.seal('abc123'), Buffer.from('ENC:abc123').toString('base64'), 'the same format as the old inline claim-key sealer');
});

test('Windows unavailable or throwing, macOS, or no safeStorage: no sealer', () => {
  assert.equal(makeSealer({ safeStorage: winSs({ isEncryptionAvailable: () => false }), platform: 'win32' }), null);
  assert.equal(makeSealer({ safeStorage: winSs({ isEncryptionAvailable: () => { throw new Error('no DPAPI'); } }), platform: 'win32' }), null);
  assert.equal(makeSealer({ platform: 'win32' }), null);
  for (const b of ['gnome_libsecret', 'basic_text', undefined]) assert.equal(makeSealer({ safeStorage: ss(b), platform: 'darwin' }), null, String(b));
});

test('sealerLabel: the Windows wording for dpapi, the login keyring otherwise', () => {
  const w = sealerLabel('dpapi');
  assert.equal(w.storage, 'windows'); assert.equal(w.with, 'your Windows account');
  assert.equal(w.where, 'sealed to your Windows account (only you, on this computer, can open it)');
  for (const b of ['gnome_libsecret', 'kwallet5', undefined]) {
    const l = sealerLabel(b);
    assert.equal(l.storage, 'keyring'); assert.equal(l.with, 'your login keyring'); assert.match(l.where, /login keyring/);
  }
});

test('sealChecked gives the sealed value only when it opens to the input', () => {
  const good = { seal: (t) => `S${t}`, open: (b) => b.slice(1) };
  assert.equal(sealChecked(good, 'k1'), 'Sk1');
  assert.equal(sealChecked({ seal: (t) => `S${t}`, open: () => 'other' }, 'k1'), null, 'opens to something else');
  assert.equal(sealChecked({ seal: () => 'x', open: () => { throw new Error('locked'); } }, 'k1'), null, 'open throws');
  assert.equal(sealChecked({ seal: () => { throw new Error('no'); }, open: () => '' }, 'k1'), null, 'seal throws');
  assert.equal(sealChecked({ seal: () => '', open: () => '' }, ''), null, 'empty is not a seal');
});
