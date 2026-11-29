# BTC Puzzle Box: Ubuntu desktop app (Electron, system tray)

Standalone app that wraps the existing WebGPU logic in `app/` (unchanged). It runs the
search in a window, and **closing or minimizing hides it to the system tray** while the
search keeps running at full speed.

> **Engines.** The app can search with WebGPU (in Chromium) or with a native CUDA worker. See
> [NATIVE.md](NATIVE.md) for the native engine: build, tuning, and exactly what has and has not been verified.

> **Claim watch.** After a claim is submitted the app watches the chain and notifies you of confirmation, a lost race, or a stall; see [CLAIM-WATCH.md](CLAIM-WATCH.md).
>
> **Dynamic claim fee.** The standard claim picks its fee rate from live network quotes (never below 69 sat/vB); see [CLAIM-FEE.md](CLAIM-FEE.md).
>
> **Vanity addresses.** Tray menu → "Vanity address search…" searches for a Bitcoin address (`1…` or `bc1q…`) with your prefix/suffix on the GPU and saves each key to its own file; see [VANITY.md](VANITY.md).
> **Claim rehearsal.** `npm run rehearse` runs the real claim code on a throwaway key and verifies it independently, offline and free; `npm run rehearse:funded` does it for real with a small UTXO of your own; see [CLAIM-REHEARSAL.md](CLAIM-REHEARSAL.md).
> **Claim libraries.** Run `npm run vendor:claim` once so no third-party code is fetched when a key is found; see [CLAIM-LIBS.md](CLAIM-LIBS.md).

## Build and install (Ubuntu 26.04)

```bash
sudo apt install nodejs npm        # Node 20+ is fine
npm install
npm run dist:deb                   # -> dist/btc-puzzle-box_4.0.0_amd64.deb
sudo apt install ./dist/btc-puzzle-box_*.deb
```

Launch **BTC Puzzle Box** from the app menu. The .deb installer sets the `chrome-sandbox` helper
setuid root, which Ubuntu 24.04+/26.04 needs because AppArmor restricts unprivileged user
namespaces. `npm run dist` also builds an AppImage (needs `libfuse2`, and on 26.04 it
will only run with `--no-sandbox` for the same reason, so prefer the .deb).

Try from source without installing: `npm install && npm start` (starts with `--no-sandbox`;
development only).

## Using it

1. Enter your payout address in the app (it is saved and checksum-validated by the app).
2. Wait for the GPU capability check, press **Start**.
3. Close or minimize the window: it goes to the tray. The tray icon shows state
   (grey idle, coloured ready, green dot searching, yellow dot error or key found) and the
   tooltip shows the current rate.

Tray menu: show/hide, status, auto-start search on launch, start hidden, launch at login,
keep system awake while searching, GPU load (10 to 100 %), GPU mode, `chrome://gpu`, quit.

- **Auto-start on launch** needs a saved valid payout address. The app re-syncs it from
  the page, so it can never use an outdated address; if the page address is cleared or
  invalid, auto-start turns itself off.
- **Launch at login** writes `~/.config/autostart/btc-puzzle-box.desktop` (starts hidden).
- **If a key is found** the window is raised and a critical notification is shown. Quit asks
  for confirmation in that case. The private key is never written to logs (redacted).
- **No tray icon visible?** Ubuntu's AppIndicator extension must be enabled. Launching
  BTC Puzzle Box again always raises the existing window.

## GPU modes

Chromium on Linux needs the right Vulkan flags to reach the GPU. On start the app tries
`default`, then `vulkan`, `vulkan-x11`, `vulkan-nosurface`, `native`, relaunching itself
when a mode fails (WebGPU unavailable / software renderer) and remembering the first that
works. Pin one via the tray menu or `KRACKPOT_GPU_PROFILE=vulkan krackpot`. Extra flags:
`KRACKPOT_EXTRA_FLAGS="--flag1 --flag2"`. If nothing works:
`sudo apt install mesa-vulkan-drivers vulkan-tools && vulkaninfo --summary`.

## Notes

- Config lives in `~/.config/Krackpot/config.json`.
- The Cloudflare analytics beacon in `index.html` is blocked in this desktop build.
- The old browser/Chrome launcher is kept in `legacy/`. Its `npm start` script had a
  payout address hardcoded; that is removed here. The payout address is always yours.
- Tests for the address validator, log parser and local server: `npm test`.
