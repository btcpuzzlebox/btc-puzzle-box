# BTC Puzzle Box

[![Repo visits](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fvisits.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/graphs/traffic) [![Repo clones](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fclones.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/graphs/traffic) [![Downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fdownloads.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/releases) [![Tests](https://github.com/btcpuzzlebox/btc-puzzle-box/actions/workflows/test.yml/badge.svg)](https://github.com/btcpuzzlebox/btc-puzzle-box/actions/workflows/test.yml)

A free desktop app for Windows and Ubuntu that searches the 2015 Bitcoin puzzles on your graphics card (NVIDIA, AMD or
Intel). If it ever finds a key, it builds the claim on your computer and sends the whole prize, privately, to your own address.

- **Web page:** <https://btcpuzzlebox.github.io/btc-puzzle-box/>
- **Download:** the [latest release](https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest) (Windows installer and zip,
  `.deb` and AppImage, with signed checksums)
- **What changed:** [CHANGELOG.md](CHANGELOG.md)

The odds are tiny: most people who run it will never find a key, and the electricity is real. Read
[License and disclaimer](#license-and-disclaimer) first.

![The Search tab during a search: the payout address and Stop button, the search record drawn to scale, and the live figures](docs/screenshots/search.png)

More of the app: [Closest call, the devices (CPU and GPUs) and the odds](docs/screenshots/live.png),
[Options](docs/screenshots/options.png), [About](docs/screenshots/about.png). These are from an RTX 4050 laptop GPU
after a short search.

## For users

BTC Puzzle Box lets your graphics card search for the private key of one of the
[Bitcoin puzzles](https://privatekeys.pw/puzzles/bitcoin-puzzle-tx): addresses funded in 2015 whose keys lie in
known, ever larger ranges. If it ever finds a key, it builds the claim on your computer and submits it privately,
paying the whole prize, minus the network fee, to **your own** address. Read *License and disclaimer* below first:
the odds are tiny.

**What you need**
- Windows 10 or 11, or Ubuntu 24.04 or newer (64-bit).
- A graphics card with its driver installed: NVIDIA RTX 20 series or newer for the CUDA engine, or an AMD or Intel
  GPU for the Vulkan engine (vanity search needs NVIDIA). Without either the app can still search through WebGPU,
  much more slowly.
- A Bitcoin address of your own for the payout (`1…`, `3…`, `bc1q…` or `bc1p…`).

## Install on Windows

The Windows build is a preview: it does the same as the Ubuntu one but has had less use.

1. From the [latest release](https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest), download the installer
   `btc-puzzle-box-<version>-setup.exe` (or `btc-puzzle-box-<version>-win-x64.zip` to run it without installing), plus
   `SHA256SUMS` and `SHA256SUMS.asc`.
2. Check the download is intact. In PowerShell, in the download folder, compare the hash with the file's line in
   `SHA256SUMS`:
   ```powershell
   Get-FileHash .\btc-puzzle-box-<version>-setup.exe
   Select-String setup.exe .\SHA256SUMS
   ```
   With [Gpg4win](https://www.gpg4win.org/) you can also check the signature: `gpg --verify SHA256SUMS.asc SHA256SUMS`
   (the project key and its fingerprint are in [SECURITY.md](SECURITY.md)).
3. Run the installer; you can choose where it goes. The app is not code-signed yet, so Windows SmartScreen warns about
   an unknown publisher: choose **More info**, then **Run anyway**. With the zip, unzip it anywhere and run
   `btc-puzzle-box.exe`.

On Windows the claim key's private part is sealed to your Windows account, so copying its file by hand is no backup:
use **Save a copy…**, which writes a copy you can restore on any computer.

## Install on Ubuntu

1. On an NVIDIA card, check that `nvidia-smi` lists it; on AMD or Intel, that `vulkaninfo --summary` does.
2. Download `btc-puzzle-box_<version>_amd64.deb`, `SHA256SUMS` and `SHA256SUMS.asc` from the
   [latest release](https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest).
3. Check the download is intact (and, if `SHA256SUMS.asc` is there, that it was signed by the project key):
   ```bash
   sha256sum --check --ignore-missing SHA256SUMS
   gpg --verify SHA256SUMS.asc SHA256SUMS
   ```
4. Install it: `sudo apt install ./btc-puzzle-box_<version>_amd64.deb`, then start **BTC Puzzle Box** from the app menu.

**Or with apt, so updates arrive with `apt upgrade`** (64-bit PCs; the repository always holds the latest release's `.deb`, signed with its own key, fingerprint
`C742 091A F8F5 9972 681E BFF2 B49B 2E48 38D0 8DE8`):

```bash
sudo mkdir -p /etc/apt/keyrings
sudo curl -fsSL https://btcpuzzlebox.github.io/btc-puzzle-box/apt/btc-puzzle-box.asc -o /etc/apt/keyrings/btc-puzzle-box.asc
echo "deb [signed-by=/etc/apt/keyrings/btc-puzzle-box.asc] https://btcpuzzlebox.github.io/btc-puzzle-box/apt ./" | sudo tee /etc/apt/sources.list.d/btc-puzzle-box.list
sudo apt update && sudo apt install btc-puzzle-box
```

## First start

1. Enter your payout address. Start refuses to run without a valid one and says why, right under the field.
2. Save a copy of your claim key ("Save a copy…" in the *Where the prize goes* box) to a USB stick or a password
   manager. It is the only way to open the encrypted backup copy of a claim if this computer dies.
3. Press **Start search**. Closing the window hides it to the tray; the search keeps going. Optionally run the claim
   drill (**Run claim drill** on the Search tab, or the tray menu) to check the claim code on your computer, offline
   and with no money involved.

Your data (settings, claim key, search records, any key found) stays on your computer: in `%APPDATA%\BTC Puzzle Box\` on
Windows, in `~/.config/BTC Puzzle Box/` on Ubuntu.

## Using it

1. Enter your payout address in the app (it is saved and checksum-validated by the app).
2. Wait for the GPU capability check, press **Start search**.
3. Close or minimize the window: it goes to the tray. The tray icon shows state
   (grey idle, coloured ready, green dot searching, yellow dot error or key found) and the
   tooltip shows the current rate.

Options tab (the tray's "Options…" opens it): start the search automatically, start hidden in the tray, start at
login, keep the computer awake while searching, pause on battery, a temperature limit and Smooth mode (native
engine), the benchmark (native engine), default GPU load (10 to 100 %), engine, and with the WebGPU engine the GPU mode and `chrome://gpu`. Changes are saved at once; engine and GPU mode apply after "Restart to apply".
Tray menu: show/hide, status, vanity search, claim drill and claim key, Options…, quit.

- **Auto-start on launch** needs a saved valid payout address. The app re-syncs it from
  the page, so it can never use an outdated address; if the page address is cleared or
  invalid, auto-start turns itself off.
- **Battery and heat guard** (native engine, both on by default, both can be switched off in Options): on battery every
  GPU pauses and carries on when the charger is back, and the computer may then sleep; a GPU that reaches the
  temperature limit (75, 80, 85 or 90 °C; 85 by default) pauses until it is 10 °C cooler. The search itself goes on,
  so nothing is lost: a kangaroo search is held in place, its kangaroos waiting in GPU memory, and carries on from
  where it was; the GPU list says "Paused: on battery" or "Cooling down", and so does the tray.
- **Smooth mode** (native engine, Options, on by default at 78 °C): instead of heating up to the limit, pausing and
  starting again, each GPU's load is eased down when it runs hotter than the target and crept back up when it cools,
  so it can search for days at a steady temperature. Pick 70, 75, 78, 80 or 85 °C, or Off. The GPU list shows the load
  it holds ("Searching · smooth 82%"); the temperature limit above stays as the safety stop. It needs a temperature
  reading: nvidia-smi for NVIDIA, amdgpu on Linux. A GPU with no reading (AMD on Windows for now) is never eased.
- **Benchmark** (native engine, Options): about five minutes on every enabled GPU at once, on a search that cannot
  find a key and is not counted in the search record. Per GPU: its speed cold, its sustained speed once warm under
  Smooth mode, the load it settled on, and the end and peak temperatures. It warns about a GPU that cannot hold the
  target even at a low load. **Apply** puts each GPU's load into Smooth mode, so the next search starts there; if a GPU
  did not settle, it also moves Smooth mode to the next higher temperature (and turns Smooth mode back on if it was
  Off). Nothing changes until you press it. It does not run during a search or
  a prize claim, and a search started meanwhile ends it.
- **Achievements** tab: 15 milestones of your searching (keys checked, a millionth of the range, 24 hours in one go,
  a week and a month in all, three puzzles, a kangaroo search, a passed claim drill, a benchmark, a vanity address...).
  Kept on this computer only; key counts are scan searches (kangaroo jumps are not keys checked).
- **When to search** (native engine, Options): *Always* (the default), *When I'm away* (every GPU waits while the
  computer is in use and searches after 2, 5, 15 or 30 minutes with no keyboard or mouse input; on Ubuntu the idle time
  comes from GNOME's idle monitor as well as Electron's), or *Set hours* (one daily window, such as 23:00 to 07:00).
  It pauses the same way as the battery guard, so nothing is lost; the GPU list says "Waiting".
- **Launch at login** uses Windows' own login item, and on Ubuntu writes `~/.config/autostart/btc-puzzle-box.desktop`
  (it starts hidden).
- **If a key is found** the window is raised and a critical notification is shown. Quit asks
  for confirmation in that case. The private key is never written to logs (redacted).
- **No tray icon visible?** Ubuntu's AppIndicator extension must be enabled. Launching
  BTC Puzzle Box again always raises the existing window.

## Choosing the puzzle

The puzzle picker (left column of the main page) chooses which Bitcoin Puzzle to search: #71 to #120, each with its live
balance; a puzzle with no balance left (solved or emptied) cannot be picked. The addresses are not typed in: they come
from the 2015 transaction that created the puzzles (puzzle N is its output N), in `app/src/puzzles.js`, generated and
checked against the chain by `npm run capture:puzzles` / `npm run check:puzzles`. The key of puzzle N lies in
[2^(N-1), 2^N - 1]; #120 is the largest range the native worker takes.

Choosing a puzzle other than #71 first fetches its prize outputs with their previous transactions from a public explorer,
verifies them (each previous transaction must hash to its txid and pay the puzzle address that exact amount) and keeps
them in the app's storage, so a claim can be built even if the explorer is unreachable at the moment of a hit (the live
set is fetched again at hit time anyway). Without a connection the switch is refused and nothing changes. #71's outputs
ship with the app. The choice is kept per computer; the page reloads to apply it.

## Search record

Under the telemetry, the search record shows, for the chosen puzzle and across every session on this computer: the keys
checked, that number as a share of the range, and so the chance the key would have turned up by now (the key is placed
uniformly in the range, so the two are the same), plus a map of where in the range the searched chunks landed (400
columns, brighter = more chunks). It is a record only: the search still picks chunks at random, because the ranges are
so large that searching a chunk twice is practically impossible (#71 is about 10^11 chunks; a year on one laptop GPU
is about a million). Kept in localStorage per puzzle (`puzzlebox.coverage.<N>`).

## Closest call

Under the search record, a scan search on the native engine (CUDA or Vulkan) shows your **closest call**: of all the keys
checked, the one whose address came nearest the puzzle's, measured in matching leading bits of the 20-byte hash160 (0 to
160), with its address and when it was found. The best five are listed, each with a Copy button for its private key (the key itself is never drawn). Anyone can check it. It is a curiosity, not progress: that
address is empty and worth nothing, and after K keys about log2(K) bits is expected by luck alone. The worker reports a key
(one per launch, its best) only when it reaches 30 bits and beats the session's fifth best, so the five listed are real; the page checks it again with its own code before keeping it.
Kept per puzzle in localStorage (`closestCall:v2:<N>`, a list; the old single `v1` record is read once). The Live panel also shows a ticker of real keys the GPU just checked,
and the Achievements tab has tiers (Common to Mythic) with their odds, closest-call milestones and a few hidden ones. A
CUDA build can drop it for speed (`make CLOSEST=0`, see docs/NATIVE.md).

## Kangaroo mode (public-key puzzles)

Puzzles #135-#160 had their public key revealed on chain (a small spend from each address shows it). With the public key,
Pollard's kangaroo needs about 1.4*sqrt(range) jumps instead of trying every key: for #140 that is ~2^70 jumps instead
of 2^139 keys. The walk uses the negation map (a point and its mirror count as one, so the range is searched folded in
half), which needs about 1.7x fewer jumps than the classic tame/wild walk the app used before; its rules, including how
kangaroos leave the short loops this walk makes, are stated in `app/src/kangaroo.js`. They appear in the puzzle picker marked "kangaroo"; a solved one (no balance, like #135 now) cannot be
picked. Native engine only (CUDA or Vulkan).

- The public keys are in `app/src/puzzle-pubkeys.js`, generated by `npm run capture:pubkeys` from the chain; each one
  must hash to its puzzle's address. `npm run check:pubkeys` re-checks the file.
- Every enabled GPU walks its own kangaroos (32 per GPU thread, ~550 M jumps/s on an RTX 4050); their distinguished
  points go into one store per puzzle in `~/.config/BTC Puzzle Box/kangaroo/` (`puzzle-<N>.json` parameters and totals,
  `puzzle-<N>.dps` points), so the work adds up across sessions, restarts and GPUs. A store made with other parameters is
  set aside, never mixed in; so is a search saved by the earlier classic walk (parameters version 1), which starts again.
- A collision that tells the key (tame meets wild, or two wild kangaroos meet on mirrored points) gives the key; it is verified (k*G equals the public key, k inside the range) and then handled
  exactly like a scan hit: a key copy is saved, the page checks it independently and runs the claim.
- Kangaroos are checked against the CPU at start and every minute, and the first and every 256th distinguished point is
  re-derived from scratch; any mismatch stops the search.
- The Kangaroo panel shows the expected work, the work done across sessions, the speed and the time left at that speed.
  It is honest: #140 on one laptop GPU is on the order of 70,000 years.
- `npm run kangaroo:proof` runs the same main-process code on solved puzzle #75 (~2^37.5 jumps on average; one run on
  an RTX 4050 found the key in 393 s, at 94% of the expected work) and checks that the key it finds gives #75's address.

## Why there is no shortcut

For the puzzles whose public key is not known (#71-#120 here), every key has to be tried. The usual shortcuts fail:

- **Matching the address's first characters.** An address is a hash of the public key; change one bit of the key and
  the whole address changes. A key whose address starts like the puzzle's is no nearer the real key than any other.
- **A lookup table.** #71 has 2^70 keys: at 20 bytes an entry that is about 24 zettabytes (a billion 24 TB drives), and
  filling it means checking every key once, more work than the search itself. Rainbow tables save space, not that
  work, and pay off only across many targets; each range here holds one key.
- **Patterns in solved keys.** The keys found so far look random inside their ranges. The app treats the key as
  uniform in the range.
- **The real shortcut** needs the public key: that is the kangaroo search above, for #135-#160.

## Each install is its own

Nothing about the person who built the app is inside it:

- **Payout:** there is no built-in payout address. Start needs a valid one; a found prize goes to it and nowhere else.
  The address used at Start is kept, so editing the field mid-search cannot leave a hit without a destination.
- **Claim key:** on first start each install makes its own claim key (`~/.config/BTC Puzzle Box/claim-key/claim-key.json`,
  0600; an existing one is kept). The encrypted backup copy of a claim (signed transactions, never the key) goes to that
  key and nobody else. The page gets only the public part (`/__install.json` on the app's local server). A note under
  the Payout notice asks the user to copy the key file offline; the backup copy can be switched off there. The tray menu
  shows the key and opens its folder. `npm run claim-key -- check | read` checks the key and decrypts copies sent to it.
- **Claim drill:** rehearses paying the install's payout address, with the relay copy addressed to the install's key.

## How it is built

An Electron app around the page in `app/`: it runs the search in a window, and closing or minimizing hides it to the
system tray while the search keeps running at full speed. Topic notes are in `docs/`:

- **Engines:** WebGPU (in Chromium) or a native CUDA worker. [docs/NATIVE.md](docs/NATIVE.md) covers the native
  engine: build, tuning, and exactly what has and has not been verified.
- **Claim watch:** after a claim is submitted the app watches the chain and notifies you of confirmation, a lost race,
  or a stall; see [docs/CLAIM-WATCH.md](docs/CLAIM-WATCH.md).
- **Dynamic claim fee:** the standard claim picks its fee rate from live network quotes (never below 69 sat/vB); see
  [docs/CLAIM-FEE.md](docs/CLAIM-FEE.md).
- **Vanity addresses:** the Vanity tab finds a Bitcoin address (`1…` or `bc1q…`) with your prefix or suffix on the
  GPU and saves each key to its own file; see [docs/VANITY.md](docs/VANITY.md).
- **Claim rehearsal:** `npm run rehearse` runs the real claim code on a throwaway key and verifies it independently,
  offline and free; `npm run rehearse:funded` does it for real with a small UTXO of your own; see
  [docs/CLAIM-REHEARSAL.md](docs/CLAIM-REHEARSAL.md).
- **Claim libraries:** run `npm run vendor:claim` once so no third-party code is fetched when a key is found; see
  [docs/CLAIM-LIBS.md](docs/CLAIM-LIBS.md).
- **Words:** [CONTEXT.md](CONTEXT.md) is the glossary (key found, payout address, claim, GPU load…), and
  [docs/adr/](docs/adr/) records the decisions that are hard to reverse.
- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go privately, as [SECURITY.md](SECURITY.md) says.

## Build from source (Ubuntu 26.04)

```bash
sudo apt install nodejs npm        # Node 20+ is fine
npm install
npm run dist:deb                   # -> dist/btc-puzzle-box_<version>_amd64.deb
sudo apt install ./dist/btc-puzzle-box_*.deb
```

Launch **BTC Puzzle Box** from the app menu. The .deb installer sets the `chrome-sandbox` helper
setuid root, which Ubuntu 24.04+/26.04 needs because AppArmor restricts unprivileged user
namespaces. `npm run dist` also builds an AppImage (needs `libfuse2`, and on 26.04 it
will only run with `--no-sandbox` for the same reason, so prefer the .deb).

Try from source without installing: `npm install && npm start` (starts with `--no-sandbox`;
development only).

### Windows build

A Windows build runs the WebGPU engine, plus the CUDA engine when its worker is included (see below); WebGPU alone
is much slower than the CUDA engine on an NVIDIA card. Chromium reaches the GPU through Direct3D 12, so
there are no GPU modes to pick. Start at login uses Windows' own login item. The build is not code-signed, so
Windows SmartScreen warns about an unknown publisher.

Build it on Ubuntu with `npm run dist:win`: `dist/btc-puzzle-box-<version>-win-x64.zip`, unzip it anywhere and run
`btc-puzzle-box.exe`. `npm run dist:win:installer` makes an installer (`…-setup.exe`) and needs Wine
(`sudo apt install wine64`).

**Native engines on Windows:** the GitHub Actions job *Windows CUDA worker* builds `puzzlebox-cuda.exe` (NVIDIA) and
`puzzlebox-vulkan.exe` (AMD and Intel GPUs) with MSVC, and the portable `puzzlebox-cpu.exe` (the CPU row of the GPU panel,
the only device on a computer with no GPU), and runs the worker's tests on an MSVC build. Put the files in
`native/build/` before building the Windows packages and they include the native engines (and vanity search, CUDA
only); without them the app shows only the GPU WebGPU picks, and an AMD GPU is missing from the GPU list. Windows uses a portable 128-bit type
in the worker (`native/src/u128.h`), about a quarter slower than Linux's; `make test U128=struct` runs the whole worker
test suite on it here.

**Claim key and found keys on Windows:** the claim key's private part, and a key the app finds (its FOUND-KEY file and
its claim record), are sealed with DPAPI (Electron's safeStorage, `electron/key-sealer.js`), so only the user's Windows
account on that computer can open them.

**Code signing:** unsigned, Windows SmartScreen warns about an unknown publisher. With a code-signing certificate
(bought in the project's name), set `WIN_CSC_LINK` (path or base64 of the .pfx) and `WIN_CSC_KEY_PASSWORD` before
`npm run dist:win:installer`, and electron-builder signs the installer and the app. Never commit the certificate.

## GPU modes

Chromium on Linux needs the right Vulkan flags to reach the GPU. On start the app tries
`default`, then `vulkan`, `vulkan-x11`, `vulkan-nosurface`, `native`, relaunching itself
when a mode fails (WebGPU unavailable / software renderer) and remembering the first that
works. Pin one in the Options tab (GPU mode) or with `PUZZLEBOX_GPU_PROFILE=vulkan puzzlebox`. Extra flags:
`PUZZLEBOX_EXTRA_FLAGS="--flag1 --flag2"`. If nothing works:
`sudo apt install mesa-vulkan-drivers vulkan-tools && vulkaninfo --summary`.

## Notes

- Config lives in `~/.config/BTC Puzzle Box/config.json`.
- The desktop app loads no analytics and opens no outside page in its window; web links go to your browser.
- There is no built-in payout address anywhere in the code: the payout address is always yours.
- Tests: `npm test` runs all of them (the CPU build of the worker, the JS tests and the app smoke test); GitHub
  Actions runs the same on every push.

## License and disclaimer

BTC Puzzle Box is released under the [MIT License](LICENSE).

It comes with **no warranty**. The Bitcoin puzzles are a public challenge with tiny odds: most people who run
this will never find a key, and the electricity it uses costs real money. The app never holds your money or
anyone's private keys on a server. A key it finds stays on your computer, and the claim pays only the payout
address you enter. To claim a prize it talks to public block explorers (mempool.space, blockstream.info), two
private mining pools (Rebar Shield, MARA Slipstream) and Nostr relays (for the encrypted backup copy). Only when you
press **Check for updates** on the About tab does it ask GitHub for the latest release. Nothing else leaves your
computer. Use it at your own risk.

## Tips

If BTC Puzzle Box is useful to you, tips are welcome at this Bitcoin address:

```
bc1qwertyu2y7g965wa83k7frlttghauu8esjk8taa
```
