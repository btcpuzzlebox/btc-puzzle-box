'use strict';
// electron/key-sealer.js: a Linux sealer only with a real login keyring; every doubt means no sealer; a seal is checked.
const test = require('node:test');
const assert = require('node:assert');
const { makeSealer, sealChecked } = require('../electron/key-sealer');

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
  assert.equal(makeSealer({ safeStorage: ss('gnome_libsecret'), platform: 'win32' }), null);
  assert.equal(makeSealer({ platform: 'linux' }), null);
});

test('sealChecked gives the sealed value only when it opens to the input', () => {
  const good = { seal: (t) => `S${t}`, open: (b) => b.slice(1) };
  assert.equal(sealChecked(good, 'k1'), 'Sk1');
  assert.equal(sealChecked({ seal: (t) => `S${t}`, open: () => 'other' }, 'k1'), null, 'opens to something else');
  assert.equal(sealChecked({ seal: () => 'x', open: () => { throw new Error('locked'); } }, 'k1'), null, 'open throws');
  assert.equal(sealChecked({ seal: () => { throw new Error('no'); }, open: () => '' }, 'k1'), null, 'seal throws');
  assert.equal(sealChecked({ seal: () => '', open: () => '' }, ''), null, 'empty is not a seal');
});
