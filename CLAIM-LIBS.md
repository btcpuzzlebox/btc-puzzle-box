# Claim libraries: no third-party code on the day a key is found

When a key is found, three third-party libraries run with the private key in scope: `@scure/btc-signer` and `@scure/base`
(build and sign the transaction) and `nostr-tools` (the encrypted relay copy). Until now they were fetched from esm.sh at
that very moment. If that CDN were gone, blocked or compromised, the claim would fail, or worse. The code's own comments call
this "the likeliest shape of a hit years from now".

`npm run vendor:claim` bundles them once into `app/vendor/`. After that the app runs only those files.

## One-off setup (needs the network and npm, once)

```bash
npm run vendor:claim     # installs EXACT pinned versions into a temp dir, bundles them, writes app/vendor/
npm start                # the startup log should now say: Claim libraries: vendored and verified (...)
git add app/vendor && git commit -m "Vendor the claim libraries"
npm run vendor:check     # any time later: rebuilds from the pinned packages and proves app/vendor matches, byte for byte
```

## Behaviour

| State | What the app does |
|---|---|
| No `app/vendor/MANIFEST.json` yet | Same as before (pinned esm.sh import on a hit), plus a startup warning and a banner. Nothing contacts a CDN at startup. |
| Vendored | Each bundle is fetched, its SHA-256 is compared with `MANIFEST.json`, and **exactly those verified bytes** are executed. The CDN is never used. |
| Vendored, but a file is missing, altered, or lacks something the claim calls | **Refuses**, with a red banner at startup naming the file. It does NOT fall back to a CDN: a damaged or tampered bundle must fail loudly, not silently switch source. |
| Manifest unreadable or malformed | Treated as an error, never as "not vendored". |

The preflight runs at startup, locally, so a broken setup is found then and not when a key turns up. It also checks that each
library still provides every function the claim code uses (`Transaction`, `hex.encode/decode`, `generateSecretKey`,
`nip19.decode`, `nip59.wrapEvent`); `test/claim-wiring.test.js` fails if the code ever starts using something the check does
not cover.

## What this protects against, and what it does not

Protects against: the CDN being unavailable, blocked, or serving different code at the moment of a hit; a network attacker
altering what is downloaded; and silent change of the libraries between runs (hashes are pinned in the manifest).

Does not protect against: a malicious release of the pinned packages themselves at the moment you run `vendor:claim`.
Mitigations: versions are pinned exactly and the script aborts if anything resolves differently; the registry integrity hash of
every package is recorded in `MANIFEST.json` for later audit; `vendor:check` shows the bundles are reproducible from those
packages; and the bundles are plain, un-minified ES modules you can diff and read.

## What was verified, and what was not

Verified (`npm test`): the whole loader policy with fake bundles (intact, tampered, missing, malformed or unreadable manifest,
missing export, hanging load, retry after failure, CDN never touched when vendored), 9 injected policy bugs all caught; the
manifest and lockfile logic; that the pinned versions match the CDN fallback versions; and that no other module imports
third-party code from a URL.

**Not verified here (no network in the build environment):** the real bundling (`npm run vendor:claim` has not been run), that
the real libraries bundle and run as expected, and the browser-only step of executing the verified bytes from a blob URL.
The startup preflight exercises all three on your first launch after vendoring: it will say "vendored and verified" or name the
problem.
