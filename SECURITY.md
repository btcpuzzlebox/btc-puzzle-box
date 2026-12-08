# Security

BTC Puzzle Box handles private keys and, if it ever finds one, a real prize. A flaw here can cost someone money, so
please report it privately first.

## Reporting a problem

Email **btcpuzzlebox@proton.me** (or use GitHub's *Report a vulnerability* on the Security tab, if it is on). Please
include:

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
  claim key, with that keyring, after checking that the sealed copy opens again. On Windows a found key is still kept
  unencrypted (only the claim key is sealed there). The page says where it is.
- **Two private pools only** (Rebar Shield and MARA Slipstream). While a claim waits unmined, the pools' operators
  know the public key; the app retries until a pool accepts it and warns after 3, 6 and 12 blocks. A third private
  route is still open.
- **Browser and WebGPU offline queue:** a queued claim goes to Shield's RPC as the standard transaction, and whether
  Shield mines a transaction that does not pay its fee output is unverified. The desktop app submits to both pools.

The history of these findings is in [docs/REVIEW-4.0.2.md](docs/REVIEW-4.0.2.md).
