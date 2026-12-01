# Changelog

What changed in each release, for people who use the app. The release script (`npm run release -- x.y.z`) takes the
section for the version it releases as the GitHub release notes, so write it before releasing: rename *Unreleased* to
the version number.

## Unreleased

- About tab: shows the app's version, with a link to its release notes.
- A web page for the project, and a signed-download guide in SECURITY.md with the release key.

## 4.29.0

- Windows: the CUDA engine (and vanity search) is in the Windows packages.
- Windows: the claim key's private part is sealed to your Windows account. Use **Save a copy…** to back it up: copying
  the file by hand is no backup.
- The AppImage is named without spaces (`btc-puzzle-box-<version>-x86_64.AppImage`), so its checksum matches the file
  you download.

## 4.28.0

- Windows preview build: an installer and a zip, with checksums and a signature like the Linux files.
- Options shows which GPU the app uses; on Windows, how to pick the faster one.
- A GPU's own load menu shows the default GPU load's value.

## 4.27.0

- **Options tab:** every setting moved here from the tray menu: start the search automatically, start hidden, start at
  login, keep the computer awake, default GPU load, engine and GPU mode. Engine and GPU mode apply after
  **Restart to apply**, which waits for a claim in progress. The tray has **Options…**.
- **About tab:** what the app is, links to the source, user guide and contact, and a tip address with a QR code.

## 4.26.0

- The search record is drawn to scale: a ladder of ever smaller slices of the range, instead of a strip that looked
  searched after a few hours.
- Vanity tab: each saved key has **Delete**. The app asks first and moves the file to the trash.

## 4.25.0

- The payout address is checked with its checksum when you press Start, so a typo is caught now, not when a key is
  found.
- When the GPU engine does not start, the app says why and offers **Restart the app and try again**.
- The data folder is now `~/.config/BTC Puzzle Box/`; an older folder is moved there once, with everything in it.

## 4.24.0

- A pool counts as having accepted a claim only when it confirms the exact transaction the app signed.
- Claims in progress work with both engines.
- The claim key is written so it can never be half-written or overwritten by accident.

## 4.23.0

- A key found always becomes a claim: the app keeps a private record of it and keeps submitting the claim, through
  crashes and restarts, until a pool accepts it.

Earlier versions: see the commit history.
