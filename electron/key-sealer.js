'use strict';
// Sealing a key at rest with the Linux login keyring (Electron's safeStorage). A sealer exists only when the keyring
// really is one: with libsecret or KWallet. Electron's fallback ("basic_text", or "unknown") would only obscure the key
// with a fixed password, so there the keys stay plain 0600 files, as before. Pure: safeStorage is injected.
const LINUX_KEYRINGS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

// -> { seal(text) -> base64, open(base64) -> text, backend } or null. Anything that throws means no sealer.
function makeSealer({ safeStorage, platform = process.platform } = {}) {
  try {
    if (platform !== 'linux' || !safeStorage || !safeStorage.isEncryptionAvailable()) return null;
    const backend = safeStorage.getSelectedStorageBackend();
    if (!LINUX_KEYRINGS.has(backend)) return null;
    return {
      backend,
      seal: (t) => safeStorage.encryptString(String(t)).toString('base64'),
      open: (b) => safeStorage.decryptString(Buffer.from(String(b), 'base64')),
    };
  } catch { return null; }
}

// The sealed value of text, but only if it opens again to exactly text; otherwise null (the caller keeps the plain form).
function sealChecked(sealer, text) {
  try {
    const sealed = sealer.seal(text);
    return typeof sealed === 'string' && sealed && sealer.open(sealed) === text ? sealed : null;
  } catch { return null; }
}

module.exports = { makeSealer, sealChecked, LINUX_KEYRINGS };
