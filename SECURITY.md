# Security

BTC Puzzle Box handles private keys and, if it ever finds one, a real prize. A flaw here can cost someone money, so
please report it privately first.

## Reporting a problem

Use GitHub's *Report a vulnerability* on the repository's Security tab (private to you and the maintainers), or email
**btcpuzzlebox@proton.me**. Please include:

- what an attacker could do, and what they would need (local access, a malicious page, a network position…);
- the app version (About tab), your system, and the engine (Options tab, "Running now");
- steps to reproduce, or a proof of concept.

Never send a real private key, a claim key file, or a key found. Describe it instead.

Please give us a chance to fix it before you publish. You will get a reply by email, and credit in the release notes
if you want it.

## What counts

In scope, for example:

- anything that could expose a key found, or a claim before a pool mines it;
- anything that could send a prize anywhere other than the payout address the user entered;
- the claim key and the encrypted backup copy of a claim (reading it, or replacing the key it goes to);
- the vendored claim libraries in `app/vendor/` and how they are loaded;
- the release files and their signatures.

Out of scope: the odds, the behaviour of the mining pools, block explorers or Nostr relays themselves, and problems that
need someone already in control of the user's computer.

## Supported versions

Only the latest release. Fixes are not backported.

## Checking a download

Each release has `SHA256SUMS`, signed in `SHA256SUMS.asc` with the project's release key:

```
A41F A166 837E EEA6 4231  A703 5722 E444 1966 C7D5
BTC Puzzle Box <btcpuzzlebox@proton.me>
```

The public key is [docs/release-key.asc](docs/release-key.asc). Import it once, then check a download:

```bash
gpg --import docs/release-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

Check the fingerprint `gpg` prints against the one above, which is also on the project's web page.

## Known limitations

Deliberate or still open, so nobody reports them as new:

- **On Linux without a login keyring (and in the browser) a key found is kept unencrypted** in the app's local storage
  (`~/.config/BTC Puzzle Box/`), so it can never be lost. With a keyring (libsecret or KWallet) the app seals it, and the
  claim key, with that keyring; on Windows it seals both to your Windows account (DPAPI). Either way only after
  checking that the sealed copy opens again: a key is written plain first, and stays plain if the seal does not check
  out. The page says where it is. Keys found by older versions stay as they were, unencrypted, in `FOUND-KEY-*.txt`
  files in the app's folder (on Windows `%APPDATA%\BTC Puzzle Box\`) and in the page's storage: once the claim
  transaction has confirmed and the prize is in your wallet (a pool accepting it is not enough), or after you have copied
  the key somewhere safe, delete those files by hand. Windows sealing is untested on a real Windows PC.
- **A sealed key opens only for the account that sealed it.** On Windows a password reset by someone else (not a change
  you make yourself), or a lost `Local State` file in the app's folder, makes a sealed key unopenable. A key that will
  not open is kept exactly as it is and never claimed, ended or deleted, and the claim relays hold backup copies of
  the signed claim.
- **Two private pools only** (Rebar Shield and MARA Slipstream). While a claim waits unmined, the pools' operators
  know the public key; the app retries until a pool accepts it and warns after 3, 6 and 12 blocks. A search on
  2026-12-08 found no other public route that takes the raw transaction privately: transaction accelerators take the
  txid of a transaction that is already public, which would reveal the public key.
- **Browser and WebGPU offline queue:** a queued claim goes to Shield's RPC as the standard transaction, and whether
  Shield mines a transaction that does not pay its fee output is unverified. The desktop app submits to both pools.

The history of these findings is in [docs/REVIEW-4.0.2.md](docs/REVIEW-4.0.2.md).
