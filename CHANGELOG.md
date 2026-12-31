# Changelog

What changed in each release, for people who use the app. The release script (`npm run release -- x.y.z`) takes the
section for the version it releases as the GitHub release notes, so write it before releasing: rename *Unreleased* to
the version number.

## 5.3.0

A security fix for vanity addresses (read the first entry if one search ever gave you more than one), more kinds of
vanity address, and a found key that is never lost with its claim.

- **Vanity keys found close together** (security fix): addresses that one search found within about a minute of each
  other could have private keys close to each other, so anyone holding one of those keys and knowing another of the
  addresses could work out its key in seconds. Now every address found gets its own fresh random starting key. This
  affects every version up to 5.2.0. If one search gave you more than one address and you gave away or exposed one of
  their keys, move the coins off the others. A search that found one address, and keys nobody else has seen, are not at
  risk.
- **Your own claim is no longer called someone else's**: after a restart, or when the app sent the claim again, it could
  say the puzzle was solved by someone else, or stay silent about a puzzle it had no claim of.
- **"No claim was built yet"**: when the app will try again, the found key's box now says so.
- **Claim news stays in sight** when the GPU cannot search: claim progress and claim messages are no longer hidden
  under the GPU notice.
- **A claim you stopped** is shown as stopped, and with several claims **Stop retrying** lists each one.
- **Show found key…** lists every found key, also one that only its claim in progress holds.
- **A key that cannot be saved to a file** is said so, in the box and in the "key found" notification, so you can copy it.
- **A claim a pool accepted while the key's file cannot be written** (a full disk) is no longer sent again and again:
  the app tells you, keeps the claim and finishes it once the file can be written.
- **Rarer cases**: saving a claim is tried again when another program holds the file for a moment (Windows); a failed
  save no longer leaves an extra unencrypted copy of the key behind; and a kangaroo key found just before a crash is
  found again at the next start.
- **A found key is never deleted with its claim**: every key found for a prize puzzle now gets its own FOUND-KEY file,
  also with the WebGPU engine. A claim that a pool accepted, or that you stopped, ends only once that file is written.
  And a disk that is nearly full no longer damages a claim in progress.
- **A key found as you quit** is no longer lost: it is saved like any other, and its claim goes on at the next start.
- **A found key has its own box**: the Search tab opens and shows the key, where the claim stands, **Copy key** and,
  folded, the signed transaction with **Copy transaction**. Later messages no longer cover it.
- **Tabs open at the top**: opening a tab from the tray menu or an achievement pop-up while the page was scrolled down no
  longer lands you partway down the new tab.
- **Narrow windows and phones**: the tabs sit on their own row under the name, which now stays visible.
- **Easier to read**: a device that is switched off is no longer faded, and links are saffron instead of lavender.
- **The search says what it is doing**: a line under the payout address says why a search is paused, or that it stopped.
  The speed shows "—" meanwhile, and the Search tab's dot turns saffron while paused.
- **Kangaroo puzzles**: expected work, percent done and time left now count the 1.4 × √range jumps a search needs on
  average, so the time left is longer than before. The panel no longer overlaps the devices. Starting #160 no longer
  freezes the page for several seconds.
- **Odds**: very long times are written as a power of ten, the same way on every row. The jump count for kangaroo
  puzzles was twice too high there and now agrees with the Kangaroo panel (2⁷⁰ for #140, not 2⁷¹).
- **Payout address**: an address typed while the engine is still starting is now kept.
- **Vanity**: one Start or Stop button right under the pattern, with the live figures in place of the estimate while it
  runs.
- **Devices** in a narrow window show the whole name on its own line.
- **Claim key note**: shorter, with the details behind "What it is and where it is kept".
- **One left edge**: all tabs and, in wide windows, the header line up.
- **More kinds of vanity address**: besides "starts / ends with", the Vanity tab can now look for an address **made only
  of** digits, letters, capitals or small letters, with as many other characters allowed as you choose; one with a
  character **repeated** a number of times in a row (any character, or the one you choose); and one matching a
  **regular expression**. As for a prefix, the tab shows the odds per key and the time to expect, the app checks
  every address found again before it is saved, and the key file says what was searched for. These searches run at about
  half to nine tenths of the speed of a prefix search, which the estimate takes into account. See `docs/VANITY.md`.
- **Vanity time estimate**: it now counts the speed of the kind of search, so the time shown for a `1…` suffix alone,
  which runs at about half the speed of a prefix, is no longer up to two times too short.

## 5.2.0

A claim that stalls now sends a higher-fee version of itself, and a Ready check shows what a win depends on.
Restoring a saved claim key works on Windows again when the app already has a claim key.

- **Higher-fee versions of a claim**: when a claim is signed, the app also signs versions paying 2× and 4× the fee. If the
  claim has not confirmed after 6 blocks, the app sends the 2× one privately to MARA Slipstream, and after 12 blocks the
  4× one; a button in the claim status sends the next one sooner. They are never sent anywhere else, and the claim file
  holds them too.
- **Ready check** (desktop app): under "Where the prize goes", one line each for the payout address, the claim key copy,
  the backup copy, the claim libraries, the claim drill, the pools and the prize, folded under "Ready to claim" or "N
  things to check": click it to see them. It only informs.
- **Restoring a claim key on Windows**: "Restore a saved claim key…" no longer fails with "operation not permitted" when
  the app already has a claim key. The current key is still kept next to it as before.

## 5.1.0

A claim now leaves a file you can submit by hand, the app keeps a log, and the web page gets a browser version to try.

- **Claim file**: as soon as a claim is signed, the app writes a plain-text file with both signed transactions (standard
  and Shield) into `claim-files/` in the data folder, with what they spend and pay and how to submit them privately. It
  moves to `claim-files/done/` once a pool accepts the claim. **Save claim file…** (claim panel and tray) saves a copy,
  and **Show QR** shows the standard transaction as a QR code. The file never holds the key.
- **Try it in your browser**: the web page now has a "Try it in your browser" button that opens the real WebGPU scan
  at `/app/`. It is much slower than the desktop app and finds keys but does not claim them: a found key is shown once
  on the page, nothing is saved, signed or sent. Kangaroo puzzles, vanity search and the native-only panels need the
  desktop app. The desktop app is unchanged.
- **Log file**: the app now keeps a log (three files of up to 512 KB in the data folder, `logs/`), with keys hidden. The
  tray has "Open log folder" and "Save a copy of the log…", so an error on Windows, where there is no console, can be sent along.
- **A failed native engine is remembered**: in Automatic mode the app stays on WebGPU after the native engine fails,
  instead of trying it and showing the failure at every start. It tries again after an update, or from the tray ("Native
  engine failed earlier: try it again") or when you pick an engine in Options.
- **Claim key reminder**: until a copy of the claim key is saved, a notification reminds you once a day.
- **Reset options and open the data folder**: Options has a new "Data and reset" section. **Reset options to defaults…** asks
  first, then puts the options back (your payout address, claim key, found keys, benchmark, search record and achievements are
  kept). **Open data folder** (also in the tray) opens the folder with your settings, claim key, copies and logs; the README now
  says what is in it.
- **Content Security Policy**: the app page and the web page now say which scripts and servers they may use (only this app's own
  files and the explorers, pools and relays it already talks to), and the app's local server refuses to be framed. A script
  injected into the page can no longer load code or send data anywhere else.
- **Pause on battery works on more Linux PCs**: the app now reads the power supply from the system itself every few
  seconds, so unplugging the charger pauses the search within about 2 seconds and plugging it in resumes it. Before,
  on some Linux desktops the search kept running on battery.
- **Start and Stop fixes**: reloading the page (or a crash or a closed window) now stops the running search instead of
  leaving it running where nobody could see or stop it; nothing found is lost. Stop now works while a GPU's worker is
  restarting, and a Stop pressed just as a search starts is no longer missed.
- **Search record counts in trillions**: "Checked, all sessions" now shows trillions with three decimals (85.966
  trillion instead of 85,966.2 billion), so it still moves with every billion keys.

## 5.0.0

The processor joins the search, the Search tab is redone around what is happening now, and the CUDA scan is faster.

- **Faster CUDA scan** (puzzle #71 and other scan puzzles): about 2.6% faster, from one batch inversion shared across
  the keys and an early reject in the RIPEMD-160 step. Every result is the same as before. Measured in
  docs/NATIVE.md. (Closest call, below, costs the CUDA scan about 0.7%.)
- **Search tab, redone**: one Start/Stop button (Stop in saffron), the payout address on one line and locked while
  searching, the search record above a single strip of live figures, and Closest call and Devices as two matching cards
  in an even split. The search record now shows your chance in the next hour instead of the next second.
- **Closest call keeps the top five**: not only the nearest key but the five nearest, each with its own Copy button.
  The engine reports a true top five, and the page re-checks each key before keeping it. Its notes wrap instead of
  being cut off.
- **Earned achievements first**: the Achievements tab lists the ones you have earned at the top, the rest below.
- **APT repository** (Linux): the web page serves a signed APT repository at `/apt`, built from the latest release's
  `.deb`, so Debian and Ubuntu can install and update the app with `apt`.
- **Faster CPU search**: the processor search is about 50% faster on a recent PC (a Ryzen 9 7940HS: 13.3 to 19.9 million
  keys/s on 15 threads). The worker uses the processor's SHA-256 instructions and MULX where it has them, picked when it
  starts, so it is still one build that runs on any 64-bit PC; the work is split into equal slices over threads that are
  now made once instead of on every launch. Every result is the same as before, on any thread count and with or without
  the fast paths (`--no-accel` or `PUZZLEBOX_CPU_PORTABLE=1` turns them off). The number of threads it uses is unchanged:
  the logical cores less one, which measured as good as any other choice. Measured in docs/NATIVE.md.
- **CPU as a search device**: the GPU panel gets a CPU row above the GPUs. Switch it on and the processor searches the
  puzzle too, alongside any GPUs (scan and kangaroo puzzles; the vanity search stays CUDA only). It is off while a GPU is
  there, and on when there is none: with Engine set to Native, a computer with no usable GPU searches on the processor
  (Automatic still falls back to the browser's WebGPU). It runs
  the logical cores less one, takes the same GPU load, Smooth mode and battery and hours holds as a GPU, and has no
  temperature reading. A hit it finds gets the same independent re-check as a GPU's. It is slow next to a
  GPU; saved GPU settings are unchanged. The release includes the new portable `puzzlebox-cpu` worker (plain x86-64, no
  AVX2 tuning).
- **Closest call, live key stream, more achievements** (native engine, scan puzzles): under the search record the app
  shows the checked key whose address came nearest the puzzle's, in matching leading bits out of 160, with its key
  (Copy), its address and when it was found. The worker and then the page each check it before it is kept, and it is
  kept per puzzle across sessions and GPUs. It does not change the search or its odds: that address is empty, and after
  K keys about log2(K) bits is expected anyway. The Live panel gets a ticker of real keys the GPU just checked, two a
  second, with the characters each address shares with the target highlighted. The Achievements tab gives every
  achievement a tier (Common to Mythic) with its odds or effort, adds closest-call milestones at 36, 42, 46, 50 and 54
  bits, and five hidden ones. Everything you had earned stays. The CUDA scan now hashes every key fully for this, which
  costs about 0.7% of its speed (measured, docs/NATIVE.md); the Vulkan engine loses nothing.
- **Found keys sealed on Windows**: a key the app finds is now sealed to your Windows account, in its FOUND-KEY file
  and in the claim record, as the claim key already was; only you, on this computer, can open it. As on Linux, a key
  is written plain first and sealed only after checking that the sealed copy opens again, so it can never be lost.
  The page keeps only a fingerprint of it. *Show found key...* in the tray menu shows it, and so does
  `--show-found-key`, which on Windows opens the same dialog. Keys found by older versions stay as they were (see
  SECURITY.md to delete them by hand). **Untested on real Windows**; tell us if a key does not open.
- The backup copy of a claim no longer suggests Braiins as a private route: only Shield RPC and Slipstream are known to
  take a raw transaction privately.

## 4.35.0

- **Smooth mode** (Options, native engine), **on by default at 78 °C**: a GPU no longer heats up to the temperature
  limit, pauses, cools and starts again. The app eases each GPU's load to hold it near the target, so it can search
  for hours or days at a steady temperature. Choose 70, 75, 78, 80 or 85 °C, or Off. The GPU list shows the load it
  holds, such as "Searching · smooth 82%". **If you are updating:** a GPU that ran above 78 °C before now searches at a
  lower load, and so a little slower, but without the pauses. Set Smooth mode to Off in Options to keep the old
  behaviour. The temperature limit stays as the safety stop. Smooth mode needs a temperature reading (NVIDIA, or AMD);
  a GPU without one is not eased.
- **AMD temperatures on Windows**: Smooth mode, the temperature limit and the GPU list now get readings from AMD GPUs
  on Windows. Untested on real hardware; tell us if a reading looks wrong.
- **Benchmark** (Options, native engine): about five minutes on all your GPUs at once. It shows each GPU's speed cold
  and once warm, the load Smooth mode settled on and its temperatures, and warns if a GPU cannot hold the target.
  An **Apply** button puts the loads it found into Smooth mode (and, if a GPU could not hold the target, moves Smooth
  mode to the next higher temperature); nothing changes until you press it. It never counts toward your search record and cannot find a key.
- **Achievements** tab, between Vanity and Options: 15 milestones, from your first search to a hundred quadrillion
  keys checked, a 24-hour session or a passed claim drill. A short note says when you earn one. They are kept on this
  computer only, and never slow the search. Kangaroo jumps count like keys checked toward the Billion, Trillion,
  Quadrillion and Deep space milestones.
- **Found keys sealed on Linux**: with a login keyring (GNOME Keyring or KWallet), a key the app finds and the claim
  key are now sealed with it, and only after checking that the sealed copy opens again. A key is always written plain
  first, so it can never be lost. *Show found key...* in the tray menu (or `--show-found-key`) shows a sealed key.
  Without a keyring, and on Windows, a found key is still kept unencrypted; the page says where it is.
- **Practice puzzle #39**, first in *Puzzle to search*: already solved, and the page says so for as long as it is
  chosen. It is searched like any other puzzle (payout address, search record, odds, key found and saved), but
  **claiming is disabled**: nothing is signed or sent. A search takes minutes to find the key (about 13 on a laptop
  RTX 4050 that was also running another search; it varies a lot).

## 4.34.0

- **When to search** (Options, native engine): search always, only when you're away from the computer (after 2, 5, 15
  or 30 minutes with no keyboard or mouse use), or only between set hours, like 23:00 to 07:00. Outside those times
  the search pauses the way it does on battery: a kangaroo search keeps its kangaroos and nothing is lost.
- The web page and README explain why address-prefix matching and lookup tables can't shortcut a puzzle search.
- **Fewer words on every tab**, with the same layout:
  - **Search:** the note on how to read the bars opens from *How to read this*. The three steps and the story behind
    the puzzles fold into *How it works*. The puzzle picker and the payout address now sit level on one line.
  - **Where the prize goes:** the backup copy and the claim drill are two check lines (green when all is well, with
    the date of the last drill that passed). Their buttons are under *Manage backup and drill*. The note asking you to
    save a copy of your claim key still shows on its own until you do.
  - **GPU list:** each GPU shows its speed and keys checked. Temperature, load and power no longer get a line of their
    own; a GPU cooling down still says how hot it is.
  - **Vanity:** the character rules open from *Which characters can I use?*, and the estimate's figures sit in one row.
  - **Options and About:** one short line of help for each setting, and a shorter introduction.

## 4.33.1

A security and bug-fix release.

- **Security:** the build tools were updated to patched versions of tar, minimatch and cross-spawn, which had
  published security advisories. These are only used to build the installers: none of them ship inside the app, and
  `npm audit` now reports no known vulnerabilities.
- A block explorer that stops answering no longer stays stuck until the app is restarted. A connection to
  mempool.space could stall, and every later lookup on it (balances, a puzzle switch, the solved watch, a claim's
  live outputs and fee) then hung until it timed out. Now the app drops a stalled connection to that explorer and the
  next lookup opens a fresh one, without cutting off the other explorer or a claim on its way to a pool.

## 4.33.0

- **AMD and Intel GPUs on Windows.** The Windows build now ships the Vulkan engine too, so AMD and Intel GPUs show up
  in the GPU list as they do on Linux. Before, the Windows build had only the CUDA engine and an AMD GPU was missing.
  GPU temperature, load and power for AMD GPUs are still Linux only, so the heat guard can't pause an AMD GPU on
  Windows yet.
- A kangaroo search now finds a match it used to miss after a crash. If the app stopped in the middle of saving a
  distinguished point, every point saved after that was stored a few bytes off, so a collision with one of them
  was never noticed. The broken last record is now cut off when the search starts again.
- A kangaroo search that couldn't start (a vanity search running, or no GPU) no longer blocks every later start
  until the app is restarted.
- In the browser version, a key claimed while offline with the backup copy switched off is now kept and sent to the
  pools once you are back online. Before, nothing sent it.
- The claim copies report shows the real date each copy was sent, not a date in 1970.
- The CUDA engine frees all its GPU memory when it exits.
- The app's help text and error messages no longer say an NVIDIA card is required: AMD and Intel GPUs search too,
  through the Vulkan engine.

## 4.32.0

- **AMD and Intel GPUs** (Linux): a new native engine built on Vulkan runs the puzzle search and the kangaroo search
  on GPUs that CUDA can't use. It sits beside the CUDA engine: NVIDIA cards stay on CUDA, and other GPUs show up in
  the GPU list marked "Vulkan". An integrated GPU starts switched off when the computer also has a discrete one,
  because it shares the CPU's power and drives the screen. Switch it on in the GPU list if you want it. A Radeon 780M
  (in a Ryzen 9 7940HS) walks about 175 million kangaroo jumps a second on #140. Vanity search still needs an NVIDIA
  card: during one, a Vulkan GPU waits ("Idle: vanity is CUDA only"). There is no Vulkan engine on Windows yet.
- **Kangaroo needs about 1.7x fewer jumps.** The walk now counts a point and its mirror as one, so the range is
  searched folded in half: about 1.4 x sqrt(range) jumps on average instead of 2.4. On an RTX 4050 that makes a
  kangaroo search about 1.5x faster to solve; the #75 test found its key in 6.5 minutes instead of about 20.
  **A kangaroo search saved by an earlier version starts again from the beginning**, because its distinguished
  points can't meet the new walk's. The old files are set aside, not deleted.
- Faster maths on the GPU: a much cheaper field inversion and a dedicated squaring. On an RTX 4050 the kangaroo walk
  went from 485 to about 620 million jumps a second and the puzzle search about 9% faster.
- The heat and battery guard no longer throws away a kangaroo search's progress. Pausing used to stop the GPU's
  kangaroos and start new ones on resume, which loses every walk since its last distinguished point: on a big
  puzzle, nearly all of the work. A paused GPU now keeps its kangaroos in memory and carries on where it stopped.
  This matters most on GPUs that heat up fast: a Radeon 780M reaches 85 °C within seconds and is paused often, so
  the speed shown is now its real average, pauses included.
- AMD GPUs show their temperature, load and power in the GPU list (on Linux, from the amdgpu driver), and the
  **Temperature limit** now pauses them too. An integrated GPU shows no power, because the driver only reports the
  whole processor's. Intel GPUs have no temperature reading yet.
- Kangaroo searches start in a fraction of a second. On some processors (a Ryzen 9 7940HS here), setting up a
  large herd used to take about 5 minutes, because every random start point asked the processor's hardware random
  source again.

## 4.31.0

- The search record's bars are all the same size. During a search, the Live panel no longer repeats the time to an even
  chance (the odds section has it); the odds note says once that the search picks keys at random.
- Hardening: the claim drill runs as an Electron utility process, so the app can no longer be started as plain Node
  (the RunAsNode fuse is off). The drill still cannot reach the network: its entry script loads the guard first.
- Screenshots of the real app in the README and on the web page.
- **Check for updates** on the About tab, next to the version: it asks GitHub for the latest published release, only
  when you press it, and offers the download if there is a newer one.
- **Battery and heat guard** (CUDA engine), in Options under *While searching*, both on by default and both can be
  switched off: **Pause on battery** pauses every GPU while the charger is unplugged and carries on when it is back,
  and the computer may then sleep; **Temperature limit** (75, 80, 85 or 90 °C, or Off; 85 by default) pauses a GPU
  that gets that hot until it is 10 °C cooler. The search itself goes on, so nothing is lost. The GPU list and the
  tray say "Paused: on battery" or "Cooling down".
- Stop answers at once when every GPU is paused.
- Switching to another puzzle no longer hangs for 20-40 seconds when a block explorer stops answering: an explorer that
  failed is asked last for 5 minutes, a switch waits at most a few seconds before asking the other one, and the
  picker says which one it is waiting for. Balances are kept for an hour and saved as they arrive.

## 4.30.0

The first public release.

- The first tab is called **Search**; the puzzle you chose is named inside it.
- Search tab: **Start search** sits right under the payout address, with a found key or claim progress shown just
  below it; where the prize goes, and saving your claim key, follow after. The claim key notice is shorter, with the
  file's location behind "Where is the key file?".
- Live figures and the GPU list sit side by side under both columns: keys per second, checked this session and time to
  an even chance, with the engine's working figures under **Details**.
- Vanity tab: the example prefix and suffix read as hints, not as entries.
- Before your first search, the search record shows one line instead of an empty bar and five empty figures. Its
  figures, once there are some, sit in one table row.
- The odds are said once, plainly: the race says which GPU and engine each bar is, and the FAQ agrees with it.
  "Good to know" is a list of questions that open on click.
- About tab: shows the app's version, with a link to its release notes.
- Hardening: the app ignores `NODE_OPTIONS` and debugger flags, and loads its code only from its own archive.
- The font licence (SIL OFL 1.1) ships with the app.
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
