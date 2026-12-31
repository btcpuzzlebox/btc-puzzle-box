# BTC Puzzle Box

[![Repo visits](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fvisits.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/graphs/traffic) [![Repo clones](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fclones.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/graphs/traffic) [![Downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fbtcpuzzlebox%2Fbtc-puzzle-box%2Fmain%2Ftraffic%2Fbadges%2Fdownloads.json&logo=github&labelColor=343b42)](https://github.com/btcpuzzlebox/btc-puzzle-box/releases) [![Tests](https://github.com/btcpuzzlebox/btc-puzzle-box/actions/workflows/test.yml/badge.svg)](https://github.com/btcpuzzlebox/btc-puzzle-box/actions/workflows/test.yml)

A free desktop app for Windows and Ubuntu that searches the 2015 Bitcoin puzzles on your graphics card (NVIDIA, AMD or
Intel), and on the processor if you like. If it ever finds a key, it builds the claim on your computer and sends the whole
prize, minus the network fee, privately, to your own address.

- **Web page:** <https://btcpuzzlebox.github.io/btc-puzzle-box/> ([Puzzle 71](https://btcpuzzlebox.github.io/btc-puzzle-box/puzzle-71/), [kangaroo mode](https://btcpuzzlebox.github.io/btc-puzzle-box/kangaroo/), [FAQ](https://btcpuzzlebox.github.io/btc-puzzle-box/faq/))
- **Live demo:** <https://btcpuzzlebox.github.io/btc-puzzle-box/app/> (see [Try in browser](#try-in-browser))
- **Download:** the [latest release](https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest) (Windows installer and zip,
  `.deb` and AppImage, with signed checksums)
- **What changed:** [CHANGELOG.md](CHANGELOG.md)

The odds are tiny: most people who run it will never find a key, and the electricity is real. Read
[License and disclaimer](#license-and-disclaimer) first.

**Bitcoin Puzzle 71** is one of the puzzles the app searches: 7.1 BTC waits for the key that opens it, hidden among 2^70 keys
(1,180,591,620,717,411,303,424). A fast gaming GPU checks hundreds of millions of keys a second and would still need tens
of thousands of years for an even chance. More on the [Puzzle 71 page](https://btcpuzzlebox.github.io/btc-puzzle-box/puzzle-71/).

![The Search tab during a search: the payout address and Stop button, the search record drawn to scale, and the live figures](docs/screenshots/search.png)

More of the app: [Closest call, the devices (CPU and GPUs) and the odds](docs/screenshots/live.png),
[Options](docs/screenshots/options.png), [About](docs/screenshots/about.png). These are from an RTX 4050 laptop GPU
after a short search.

## For users

The [Bitcoin puzzles](https://privatekeys.pw/puzzles/bitcoin-puzzle-tx) are addresses funded in 2015 whose private keys
lie in known, ever larger ranges. BTC Puzzle Box searches for one of those keys.

**What you need**
- Windows 10 or 11, or Ubuntu 24.04 or newer (64-bit).
- A graphics card with its driver installed: NVIDIA RTX 20 series or newer for the CUDA engine, or an AMD or Intel
  GPU for the Vulkan engine (vanity search needs NVIDIA). Without either the app can still search, much more slowly:
  through WebGPU, or on the processor with Engine set to Native.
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

## Install on Ubuntu

1. On an NVIDIA card, check that `nvidia-smi` lists it; on AMD or Intel, that `vulkaninfo --summary` does.
2. Download `btc-puzzle-box_<version>_amd64.deb`, `SHA256SUMS` and `SHA256SUMS.asc` from the
   [latest release](https://github.com/btcpuzzlebox/btc-puzzle-box/releases/latest).
3. Check the download is intact and signed by the project key (the key is in [SECURITY.md](SECURITY.md)):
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

## Try in browser

The project's web page also runs the scan in a browser, at `/app/` ("Try it in your browser"), with no install. It is the
real WebGPU search on puzzles up to #120, and it is much slower than the desktop app. It needs a recent Chrome or Edge
(WebGPU). It stores and signs nothing and never claims: if it finds a key it shows it once on the page, and you claim it
by hand or with the desktop app. Kangaroo puzzles, vanity search, the key stream, the claim drill and backup copies, and
the native engine settings need the desktop app. Only the public block explorer lookups leave your browser.

## First start and daily use

1. Enter **Your payout address** on the Search tab. It is saved and checksum-validated; Start refuses to run without a
   valid one and says why, right under the field.
2. Save a copy of your claim key (**Save a copy…** in **Where the prize goes**) to a USB stick or a password manager.
   It is the only way to open the encrypted backup copy of a claim if this computer dies.
3. Optionally, run the claim drill to check the claim code on your computer, offline and with no money involved:
   **Run claim drill** under **Manage backup and drill** in **Where the prize goes**, or from the tray menu.
4. Press **Start search**. Closing or minimizing the window hides it to the tray; the search keeps going.

**The tray.** The icon shows the state (grey idle, coloured ready, green dot searching, yellow dot error or key found)
and the tooltip shows the status and the current rate. The menu has show/hide, the status, **Show found key…** (once
there is one), **Stop retrying the prize claim…** (during a claim), **Vanity address search…**, the claim drill, **Save a copy of the claim key…**, **Restore a saved claim
key…**, **Check for backup copies (asks the claim relays)…**, **Open claim key folder**, **Options…** and quit. No tray
icon? Ubuntu's AppIndicator extension must be enabled; launching BTC Puzzle Box again always raises the existing window.

**Devices.** With the native engine, the **Devices** card lists the CPU and every GPU. Each can be switched on or off
and given its own load, also mid-search; at least one stays on. An integrated GPU starts switched off when there is a
discrete one. The CPU is off by default beside a GPU. With Engine set to Native and no GPU, it searches alone; with
Automatic and no GPU, the app falls back to WebGPU. The CPU runs scan and kangaroo searches and keeps a closest call,
but does no vanity search and is not benchmarked. It has no temperature reading, and pauses on battery as a GPU does.

**If a key is found** the window is raised and a critical notification is shown, the claim pays your payout address, and
quitting asks for confirmation. The private key is never written to logs (redacted). The tray's **Show found key…**
shows it, and so does `btc-puzzle-box --show-found-key` (printed on Ubuntu; a dialog on Windows).

**If someone else solves your puzzle.** The app watches the address of the chosen puzzle. When its prize is being spent
by someone else, it stops the search, tells you and offers the next open puzzle.

**Vanity** tab: finds a Bitcoin address (`1…` or `bc1q…`) with your prefix or suffix, made only of digits or letters,
with a character repeated, or matching a regular expression, on an NVIDIA GPU, and saves each key to its own file; see
[docs/VANITY.md](docs/VANITY.md).

**Achievements** tab: 25 in all, 5 of them hidden, in tiers from Common to Mythic, with the earned ones listed first.
They cover keys checked, time spent searching, closest calls, the claim drill, the benchmark and more. Kangaroo jumps
count toward the key milestones. They are kept on this computer only.

## Options

The **Options** tab (the tray's **Options…** opens it). Changes are saved at once; engine and GPU mode (and, with the
WebGPU engine, GPU load) apply after **Restart to apply**.

**When the app starts**
- **Start the search automatically:** searches the puzzle you last picked. It needs a saved valid payout address; the
  app re-syncs it from the page, so an outdated one is never used, and clearing it turns this off.
- **Start hidden in the tray.**
- **Start BTC Puzzle Box when you log in:** Windows' own login item; on Ubuntu,
  `~/.config/autostart/btc-puzzle-box.desktop`. It starts hidden.

**While searching**
- **Keep the computer awake.**
- **Pause on battery** (native engine, on by default): every device pauses and carries on when the charger is back, and
  the computer may then sleep.
- **When to search** (native engine): **Always** (the default), **When I'm away** (after 2, 5, 15 or 30 minutes with no
  keyboard or mouse use; on Ubuntu the idle time comes from GNOME's idle monitor when it answers) or **Set hours** (one
  daily window, such as 23:00 to 07:00).
- **Default GPU load:** 100, 75, 50, 25 or 10 %.
- **Temperature limit** (native engine): 75, 80, 85 or 90 °C (85 by default), or Off. A GPU that reaches it pauses until
  it is 10 °C cooler.
- **Smooth mode** (native engine, on by default at 78 °C): each GPU's load is eased down when it runs hotter than the
  target and crept back up when it cools, so it can search for days at a steady temperature. Pick 70, 75, 78, 80 or
  85 °C, or Off. The temperature limit stays as the safety stop.

A pause loses nothing: a kangaroo search is held in place, its kangaroos waiting in memory, and carries on from where it
was. The device list and the tray say why it is waiting.

The temperature limit and Smooth mode need a reading: NVIDIA GPUs, and AMD GPUs on Linux and Windows (the Windows
reading is not yet tested on real hardware). Intel GPUs and the CPU have none, so they are never eased or paused for
heat.

**Benchmark** (native engine): about five minutes on every enabled GPU at once, on a search that cannot find a key and
is not counted in the search record. Per GPU it shows the speed cold, the sustained speed once warm under Smooth mode,
the load it settled on and the temperature, and warns about a GPU that cannot hold the target. **Apply to Smooth mode**
makes the next search start at those loads; if a GPU did not settle, it also moves Smooth mode to the next higher
temperature. Nothing changes until you press it. It does not run during a search or a prize claim, and a search started
meanwhile ends it.

**Data and reset**
- **Open data folder** opens the folder described under [Your keys and data](#your-keys-and-data).
- **Reset options to defaults…** asks first, then puts the options on this tab back to their defaults (start and login
  behaviour, keep awake, battery, temperature limit, search hours, Smooth mode, GPU load, engine, GPU mode). It keeps your payout
  address, claim key and its copies, found keys, claims in progress, the benchmark, the search record and achievements.

**Engine**
- **Automatic**, **Native** (the CUDA, Vulkan and CPU workers; needed for vanity search) or **WebGPU** (more graphics
  cards, much slower). If the native engine fails, Automatic stays on WebGPU until you choose an engine, press **Native engine failed earlier: try it again** in the tray, or update the app.
- While the WebGPU engine runs: **GPU mode** (Linux only, see [GPU modes](#gpu-modes)) and **Open GPU diagnostics**.

## Choosing the puzzle

**Puzzle to search** offers #71 to #120 and the public-key puzzles #140, #145, #150, #155 and #160 (marked "kangaroo"), each with its
live balance; a puzzle with no balance left (solved or emptied) cannot be picked. The key of puzzle N lies in
[2^(N-1), 2^N - 1].

Practice puzzle #39 is there too. It is already solved: it is searched like any other, but claiming is disabled, so
nothing is signed or sent.

Stop the search before switching. Choosing a puzzle other than #71 first fetches its prize outputs from a public
explorer, verifies them and keeps them on this computer, so a claim can be built even if the explorer is unreachable at
the moment of a hit. Without a connection the switch is refused. #71's outputs ship with the app.

## Search record

For a puzzle searched key by key, **Where you have searched** keeps the keys checked across every session on this
computer and gives your chance of finding the key in the next hour, day and year at your speed. The range is drawn to
scale as bars that each zoom into a slice of the one above, until the keys checked fill a good part of one. It is a
record only: the search still picks its chunks at random across the whole range.

## Closest call

A scan search on the native engine (CUDA, Vulkan or CPU) keeps your **closest call**: the checked key whose address came
nearest the puzzle's, measured in matching leading bits of the 20-byte hash160 (0 to 160). The best five are listed,
each with a **Copy** button for its private key (the key itself is never drawn); a key is listed only from 30 bits up.
Anyone can check it. It is a curiosity, not progress: that address is empty and worth nothing, and after K keys about
log2(K) bits is expected by luck alone.

## Kangaroo mode (public-key puzzles)

Puzzles #140, #145, #150, #155 and #160 had their public key revealed on chain (a small spend from each address shows it) and are unsolved; #135 was solved in July 2026. With the public key,
Pollard's kangaroo needs about 1.4*sqrt(range) jumps instead of trying every key: for #140 that is ~2^70 jumps instead
of 2^139 keys. It needs the native engine (CUDA, Vulkan or CPU).

- Every enabled device walks its own kangaroos (about 600 million jumps a second on a laptop RTX 4050). Their
  distinguished points go into one store per puzzle, so the work adds up across sessions, restarts and devices.
- A collision that gives the key is verified and then handled exactly like a scan hit.
- The **Kangaroo search** panel shows the expected work, the work done, the speed and the time left at that speed. It is
  honest: #140 on one laptop GPU takes tens of thousands of years.

More on the [kangaroo mode page](https://btcpuzzlebox.github.io/btc-puzzle-box/kangaroo/).

## Why there is no shortcut

For the puzzles whose public key is not known (#71-#120 here), every key has to be tried. The usual shortcuts fail:

- **Matching the address's first characters.** An address is a hash of the public key; change one bit of the key and
  the whole address changes. A key whose address starts like the puzzle's is no nearer the real key than any other.
- **A lookup table.** #71 has 2^70 keys: at 20 bytes an entry that is about 24 zettabytes (a billion 24 TB drives), and
  filling it means checking every key once, more work than the search itself. Rainbow tables save space, not that
  work, and pay off only across many targets; each range here holds one key.
- **Patterns in solved keys.** The keys found so far look random inside their ranges. The app treats the key as
  uniform in the range.
- **The real shortcut** needs the public key: that is the kangaroo search above, for #140-#160.

The same, with the numbers for #71, on the [Puzzle 71 page](https://btcpuzzlebox.github.io/btc-puzzle-box/puzzle-71/#shortcuts).

## Your keys and data

Everything (settings, claim key, search records, kangaroo points, any key found) stays on your computer, in the data
folder: `%APPDATA%\BTC Puzzle Box\` on Windows, `~/.config/BTC Puzzle Box/` on Ubuntu.

- **Payout:** there is no built-in payout address. A found prize goes to the one you entered and nowhere else. The
  address used at Start is kept, so a hit always has a destination.
- **Claim key:** on first start each install makes its own. The encrypted backup copy of a claim (the signed
  transactions, never the puzzle's key) goes to it and nobody else. The backup copy can be switched off, and a saved key
  restored, under **Manage backup and drill**.
- **Claim file:** as soon as a claim is signed, the app writes a plain-text claim file into `claim-files/` in the data
  folder: both signed transactions (the standard one for MARA Slipstream, the Shield one for Rebar Shield), what they
  spend and pay, and how to submit them. It never holds the key. When a pool accepts the claim the file moves to
  `claim-files/done/`; it is never deleted. **Save claim file…** (under **Manage backup and drill**, or in the tray) saves a
  copy where you choose, and **Show QR** shows the standard transaction as a QR code for a minute. Submit it privately
  only, at slipstream.mara.com: a public explorer or node reveals the public key and the prize is taken before it confirms.
- **Higher-fee versions:** the claim is also signed at 2× and 4× the fee. If it has not confirmed after 6 and 12 blocks,
  the app sends these privately to MARA Slipstream, nowhere else; a button in the claim status sends the next one sooner.
- **Ready check:** under **Where the prize goes**, one line for each thing a win depends on, and "Ready to claim" or
  "N things to check" on top. It only informs.
- **Sealing:** the claim key and any puzzle key the app finds are sealed with your Windows account (DPAPI) on Windows, and with your login
  keyring on Linux when one exists. Otherwise they are plain files (mode 0600). A copy of a sealed file opens nowhere
  else, so back the claim key up with **Save a copy…**, which writes one you can restore on any computer. Sealing on
  Windows is not yet tested on a real Windows PC; [SECURITY.md](SECURITY.md) lists the known limitations. Vanity key
  files are not sealed: they are readable text (mode 0600) in `vanity-keys/` in the data folder.
- **What is in the data folder:** `config.json` (the options), `claim-key/` (your claim key), `claim-files/` (the claim file of a signed claim), `claim-copies/` and `claim-drills/`
  (saved copies and drill reports), `logs/` (the app's log, with keys hidden, up to three files of 512 KB), the files of any
  found key (`FOUND-KEY-…`), and the claim records and kangaroo points while they are in use. **Open data folder** (Options, or the tray) opens it. To move to a
  new computer, copy a **Save a copy…** of the claim key and, if you want them, `config.json` and your search record; a sealed key
  file opens only on the computer and account that sealed it. Do not delete `claim-key/`, found-key files or claim records unless
  you are sure a copy of the key is saved somewhere else.
- **Checking a claim key** (from a source checkout): `npm run claim-key -- check` tests it, and
  `npm run claim-key -- read` decrypts the copies sent to it. For a sealed key, add the path of your saved copy.

## How it is built

An Electron app around the page in `app/`; closing or minimizing the window hides it to the system tray while the search
keeps running at full speed. Topic notes are in `docs/`:

- **Engines:** WebGPU (in Chromium), or the native workers: CUDA (NVIDIA), Vulkan (AMD and Intel) and CPU. On Windows a
  small helper reads the AMD sensors. [docs/NATIVE.md](docs/NATIVE.md) covers the native engine: build, tuning, and what
  has and has not been verified (`make CLOSEST=0` builds without the closest call).
- **Puzzles:** the addresses in `app/src/puzzles.js` come from the 2015 transaction that created them, and the public
  keys in `app/src/puzzle-pubkeys.js` from the chain; `npm run check:puzzles` and `npm run check:pubkeys` re-check them
  (`capture:` in place of `check:` regenerates them). #120 is the largest range the native worker scans.
- **Kangaroo:** the walk (with the negation map) is described in `app/src/kangaroo.js`. Each puzzle's store is
  `kangaroo/puzzle-<N>.json` (parameters and totals) and `puzzle-<N>.dpb` (points) in the data folder.
  `npm run kangaroo:proof` runs the same main-process code on solved puzzle #75.
- **Claim watch:** after a claim is submitted the app watches the chain and notifies you of confirmation, a lost race,
  or a stall; see [docs/CLAIM-WATCH.md](docs/CLAIM-WATCH.md).
- **Dynamic claim fee:** the standard claim picks its fee rate from live network quotes (never below 69 sat/vB); see
  [docs/CLAIM-FEE.md](docs/CLAIM-FEE.md).
- **Claim rehearsal:** `npm run rehearse` runs the real claim code on a throwaway key and verifies it independently,
  offline and free; `npm run rehearse:funded` does it for real with a small UTXO of your own; see
  [docs/CLAIM-REHEARSAL.md](docs/CLAIM-REHEARSAL.md).
- **Claim libraries:** bundled in `app/vendor/`, so no third-party code is fetched when a key is found;
  `npm run vendor:check` proves they match their pinned packages. See [docs/CLAIM-LIBS.md](docs/CLAIM-LIBS.md).
- **Words:** [CONTEXT.md](CONTEXT.md) is the glossary (key found, payout address, claim, GPU load…), and
  [docs/adr/](docs/adr/) records the decisions that are hard to reverse.
- **Tests:** `npm test` runs the CPU build of the worker, the JS tests, the app smoke test and the worker's tests; GitHub
  Actions runs the same on every push.
- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go privately, as [SECURITY.md](SECURITY.md) says.

## Build from source (Ubuntu 26.04)

```bash
sudo apt install nodejs npm        # Node 22.12 or newer
sudo apt install build-essential nvidia-cuda-toolkit glslang-tools spirv-tools libvulkan-dev xxd   # CUDA and Vulkan workers
npm install
npm run dist:deb                   # -> dist/btc-puzzle-box_<version>_amd64.deb
sudo apt install ./dist/btc-puzzle-box_*.deb
```

Launch **BTC Puzzle Box** from the app menu. The .deb installer sets the `chrome-sandbox` helper
setuid root, which Ubuntu 24.04+/26.04 needs because AppArmor restricts unprivileged user
namespaces. `npm run dist` also builds an AppImage (needs `libfuse2`, and on 26.04 it
will only run with `--no-sandbox` for the same reason, so prefer the .deb).

Try from source without installing: `npm install && npm run build:native && npm start` (starts with `--no-sandbox`;
development only).

### Windows build

Build it on Ubuntu with `npm run dist:win`: `dist/btc-puzzle-box-<version>-win-x64.zip`, unzip it anywhere and run
`btc-puzzle-box.exe`. `npm run dist:win:installer` makes an installer (`…-setup.exe`) and needs Wine
(`sudo apt install wine64`).

**Native engines on Windows:** the GitHub Actions job *Windows CUDA worker* builds `puzzlebox-cuda.exe` (NVIDIA),
`puzzlebox-vulkan.exe` (AMD and Intel GPUs), the portable `puzzlebox-cpu.exe` and the AMD sensor helper
`puzzlebox-amdsensors.exe` with MSVC, and runs the worker's tests on an MSVC build. Put the files in `native/build/`
before building the Windows packages and they include them; without the workers the app runs the WebGPU engine only,
which is much slower. Windows uses a portable 128-bit type in the worker (`native/src/u128.h`), about a quarter slower
than Linux's; `make -C native test U128=struct` runs the whole worker test suite on it here.

**Code signing:** with a code-signing certificate (bought in the project's name), set `WIN_CSC_LINK` (path or base64 of
the .pfx) and `WIN_CSC_KEY_PASSWORD` before `npm run dist:win:installer`, and electron-builder signs the installer and
the app. Never commit the certificate.

## GPU modes

This is for the WebGPU engine on Linux; Windows has no GPU modes. Chromium needs the right Vulkan flags to reach the
GPU. On start the app tries `default`, then `vulkan`, `vulkan-x11`, `vulkan-nosurface`, `native`, relaunching itself
when a mode fails (WebGPU unavailable / software renderer) and remembering the first that works. Pin one in the Options
tab (**GPU mode**) or with `PUZZLEBOX_GPU_PROFILE=vulkan btc-puzzle-box`. Extra flags:
`PUZZLEBOX_EXTRA_FLAGS="--flag1 --flag2"`. If nothing works:
`sudo apt install mesa-vulkan-drivers vulkan-tools && vulkaninfo --summary`.

## License and disclaimer

BTC Puzzle Box is released under the [MIT License](LICENSE).

It comes with **no warranty**. The Bitcoin puzzles are a public challenge with tiny odds: most people who run
this will never find a key, and the electricity it uses costs real money. The app never holds your money or
anyone's private keys on a server. A key it finds stays on your computer, and the claim pays only the payout
address you enter.

It asks public block explorers (mempool.space, blockstream.info) about puzzle addresses (the balances in the puzzle
picker, the watch for someone else solving your puzzle, and a chosen puzzle's prize outputs) and, while a search runs,
for network fee rates. To claim a prize it talks to those explorers, two private mining pools (Rebar Shield, MARA Slipstream) and Nostr relays (for the encrypted
backup copy); **Check for backup copies** asks those relays too. Only when you press **Check for updates** on the About
tab does it ask GitHub for the latest release. Nothing else leaves your computer. The desktop app loads no analytics and
opens no outside page in its window; web links go to your browser. Use it at your own risk.

## Tips

If BTC Puzzle Box is useful to you, tips are welcome at this Bitcoin address:

```
bc1qwertyu2y7g965wa83k7frlttghauu8esjk8taa
```
