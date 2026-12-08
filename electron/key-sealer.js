'use strict';
// Sealing a key at rest with Electron's safeStorage.
//   Linux: the login keyring. A sealer exists only when the keyring really is one: with libsecret or KWallet. Electron's
//   fallback ("basic_text", or "unknown") would only obscure the key with a fixed password, so there the keys stay plain
//   0600 files, as before.
//   Windows: DPAPI, which seals to this Windows account on this computer. It needs no keyring, so encryption being
//   available is enough. (getSelectedStorageBackend is Linux-only and is never asked here.)
//   macOS: none.
// Pure: safeStorage is injected.
const LINUX_KEYRINGS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

const sealerOf = (safeStorage, backend) => ({
  backend,
  seal: (t) => safeStorage.encryptString(String(t)).toString('base64'),
  open: (b) => safeStorage.decryptString(Buffer.from(String(b), 'base64')),
});

// -> { seal(text) -> base64, open(base64) -> text, backend } or null. Anything that throws means no sealer.
function makeSealer({ safeStorage, platform = process.platform } = {}) {
  try {
    if (!safeStorage || (platform !== 'linux' && platform !== 'win32')) return null;
    if (!safeStorage.isEncryptionAvailable()) return null;
    if (platform === 'win32') return sealerOf(safeStorage, 'dpapi');
    const backend = safeStorage.getSelectedStorageBackend();
    if (!LINUX_KEYRINGS.has(backend)) return null;
    return sealerOf(safeStorage, backend);
  } catch { return null; }
}

// How a sealed key is said to the user, by the sealer's backend: what it is sealed with, what opens it, and the name of
// the thing that could not open it.
//   with      "sealed with <with>" (the FOUND-KEY file's line, the claim text)
//   where     a longer phrase for help text and notes
//   opener    "<opener> could not open it"
//   fix       what to do when it does not open
function sealerLabel(backend) {
  if (backend === 'dpapi') {
    return {
      storage: 'windows',
      with: 'your Windows account',
      where: 'sealed to your Windows account (only you, on this computer, can open it)',
      opener: 'your Windows account',
      fix: 'Sign in to Windows as the user who found it, on the computer where it was found, and try again.',
    };
  }
  return {
    storage: 'keyring',
    with: 'your login keyring',
    where: 'sealed with your login keyring',
    opener: 'the login keyring',
    fix: 'Unlock or restore the keyring and try again.',
  };
}

// The sealed value of text, but only if it opens again to exactly text; otherwise null (the caller keeps the plain form).
function sealChecked(sealer, text) {
  try {
    const sealed = sealer.seal(text);
    return typeof sealed === 'string' && sealed && sealer.open(sealed) === text ? sealed : null;
  } catch { return null; }
}

module.exports = { makeSealer, sealChecked, sealerLabel, LINUX_KEYRINGS };
