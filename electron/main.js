'use strict';
const {
  app, BrowserWindow, Tray, Menu, nativeImage, Notification, powerSaveBlocker, dialog, shell, session, ipcMain, powerMonitor, safeStorage, utilityProcess, clipboard,
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('./config');
const { startServer } = require('./server');
const { initialStatus, reduceStatus, redact, formatRate, GPU_FAILURE_RE, parseClaimLine, claimNotification } = require('./status');
const { isValidBitcoinAddress } = require('./address');
const { EnginePool, discoverDevices, readGpuSensors, readHwmonSensors, readAdlSensors, mergeSensors } = require('./engine-pool');
const { createPowerGuard, TEMP_LIMITS, SEARCH_WHEN, AWAY_MINUTES } = require('./power-guard');
const { readIdleSeconds } = require('./idle');
const { readOnBatteryLinux } = require('./power-source');
const { createSmoother, TARGETS: SMOOTH_TARGETS } = require('./smooth');
const { createBenchControl } = require('./benchmark');
const { KangarooRunner } = require('./kangaroo-runner');
const { runClaimDrill } = require('./claim-drill');
const { createClaimStore } = require('./claim-store');
const { createClaimSupervisor } = require('./claim-supervisor');
const { createClaimFiles } = require('./claim-file');
const { createExplorerNet, EXPLORER_HOSTS } = require('./explorer-net');
const { saveKeyCopy, backupState, restoreKey, backupNagDue } = require('./claim-key-backup');
const { pathToFileURL } = require('node:url');
const { setupNative, stopOnPageGone, keepFoundKey, gatherFoundKeys, formatFoundKeys } = require('./native-glue');
const { makeSealer, sealerLabel } = require('./key-sealer');
const { setupVanity, unpackedDir } = require('./vanity');
const { resolveDataFolder } = require('./data-folder');
const { createLogFile, tee } = require('./logfile');
const { nativeFallbackActive, resetPlan } = require('./config');

// `btc-puzzle-box --show-found-key` shows the found keys and quits (Linux: printed; Windows, where a GUI app has no console:
// the tray's dialogs): no window, no search, and it must not hand over to a
// running instance, so it does not take the single-instance lock. It may run beside the app, so it never moves the data folder.
const SHOW_FOUND_KEY = process.argv.includes('--show-found-key');

// The data folder: ~/.config/BTC Puzzle Box. A folder from before the rename is moved there once (electron/data-folder.js),
// so the claim key, claims in progress and saved keys come along; if it cannot be moved, it keeps being used.
app.setPath('userData', resolveDataFolder(app.getPath('appData'), { move: !SHOW_FOUND_KEY, log: (l) => console.log(`[PuzzleBox] ${l}`) }));

if (!SHOW_FOUND_KEY && !app.requestSingleInstanceLock()) { app.exit(0); return; }

const ROOT = path.join(__dirname, '..');
const WEB_ROOT = path.join(ROOT, 'app');
const asset = (n) => path.join(ROOT, 'build', n);
const { cfg, save } = loadConfig(app.getPath('userData'));

// A rotating log file in the data folder (logs/puzzlebox.log, 3 x 512 KB): a Windows GUI app has no console, so without it
// an error is gone. Redacted again on the way in. Not for --show-found-key, which must leave nothing behind.
const logFile = SHOW_FOUND_KEY ? null : createLogFile({
  dir: path.join(app.getPath('userData'), 'logs'),
  redact: (t) => redact(t).replace(/\b(nsec1|xprv|[LK][1-5])[0-9A-Za-z]{20,}\b/g, '<hidden>'),
});
if (logFile) tee(logFile);

// ---------------------------------------------------------------- engine selection
// "native": a worker process per GPU does the search (native/: CUDA or Vulkan); "webgpu": the page does it in Chromium.
// auto = native when the worker binary exists, and WebGPU for one launch after a native failure.
// Two workers: puzzlebox-cuda (NVIDIA) and puzzlebox-vulkan (AMD and Intel GPUs; puzzle searches, no vanity yet). Each is
// looked for in the packaged resources, then in native/build. PUZZLEBOX_NATIVE_BIN names one worker to use alone.
// Windows: both workers are built by CI (.github/workflows/windows-worker.yml).
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
const findWorker = (name) => [path.join(process.resourcesPath || '', 'native', exe(name)), path.join(ROOT, 'native', 'build', exe(name))]
  .find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
const onlyBin = process.env.PUZZLEBOX_NATIVE_BIN && (() => { try { return fs.statSync(process.env.PUZZLEBOX_NATIVE_BIN).isFile(); } catch { return false; } })()
  ? process.env.PUZZLEBOX_NATIVE_BIN : null;
const cudaBin = onlyBin ? (/vulkan|cpu/i.test(path.basename(onlyBin)) ? null : onlyBin) : findWorker('puzzlebox-cuda');
const vulkanBin = onlyBin ? (/vulkan/i.test(path.basename(onlyBin)) ? onlyBin : null) : findWorker('puzzlebox-vulkan');
// puzzlebox-cpu is the processor as a search device (CPU row of the GPU panel); a computer with no GPU worker searches with it alone
const cpuBin = onlyBin ? (/cpu/i.test(path.basename(onlyBin)) ? onlyBin : null) : findWorker('puzzlebox-cpu');
const nativeBin = cudaBin || vulkanBin || cpuBin;
const ENGINES = ['auto', 'native', 'webgpu'];
const engineCfg = ENGINES.includes(process.env.PUZZLEBOX_ENGINE) ? process.env.PUZZLEBOX_ENGINE
  : (ENGINES.includes(cfg.engine) ? cfg.engine : 'auto');
// The native engine failed on an earlier launch: stay on WebGPU (no failure dialog at every start) until the user asks for
// the native engine again (tray, or Engine in Options) or the app is updated, which may have fixed it.
const fallbackNow = nativeFallbackActive(cfg, app.getVersion(), engineCfg);
if (cfg.nativeFallback && !fallbackNow) { cfg.nativeFallback = false; cfg.nativeFallbackVersion = null; save(); }
const useNative = !!nativeBin && engineCfg !== 'webgpu' && !fallbackNow;
const native = { engine: null, down: false };

// ---------------------------------------------------------------- GPU profiles
// Same idea as run-ubuntu.sh: Chromium on Linux needs the right Vulkan/ANGLE flags to
// reach a real GPU, and which set works depends on driver + session. Flags can only be
// set before startup, so a failed profile is recorded and the app relaunches with the next.
const PROFILES = {
  default: { features: ['Vulkan'], switches: [] },
  vulkan: { features: ['Vulkan'], switches: [['use-angle', 'vulkan']] },
  'vulkan-x11': {
    features: ['Vulkan', 'VulkanFromANGLE', 'DefaultANGLEVulkan'],
    switches: [['use-vulkan', 'native'], ['use-angle', 'vulkan'], ['ozone-platform', 'x11']],
  },
  'vulkan-nosurface': { features: ['Vulkan'], switches: [['use-angle', 'vulkan'], ['disable-vulkan-surface']] },
  native: { features: [], switches: [] },
};
const ORDER = Object.keys(PROFILES);
// The modes are Linux's way to reach the GPU (Vulkan, X11/Wayland). On Windows, Chromium's own default (D3D12) is used:
// no modes, no switching, nothing to pin.
const GPU_MODES = process.platform === 'linux';

const envProfile = process.env.PUZZLEBOX_GPU_PROFILE;
const profileLocked = !!envProfile || cfg.gpu.locked;
let profile = envProfile && PROFILES[envProfile] ? envProfile : (PROFILES[cfg.gpu.profile] ? cfg.gpu.profile : 'default');

const sw = (k, v) => (v === undefined ? app.commandLine.appendSwitch(k) : app.commandLine.appendSwitch(k, v));
sw('ozone-platform-hint', 'auto');
// A hidden/tray window must keep running at full speed.
sw('disable-background-timer-throttling');
sw('disable-renderer-backgrounding');
sw('disable-backgrounding-occluded-windows');
sw('disable-features', 'IntensiveWakeUpThrottling,CalculateNativeWinOcclusion');
if (useNative) {
  // The page does no GPU work in native mode: keep Chromium off the NVIDIA GPU entirely (no VRAM, no wake-ups).
  app.disableHardwareAcceleration();
} else {
  sw('enable-unsafe-webgpu');
  sw('ignore-gpu-blocklist');
  if (GPU_MODES && PROFILES[profile].features.length) sw('enable-features', PROFILES[profile].features.join(','));
  if (GPU_MODES) for (const [k, v] of PROFILES[profile].switches) sw(k, v);
}
if (process.env.PUZZLEBOX_EXTRA_FLAGS) {
  for (const f of process.env.PUZZLEBOX_EXTRA_FLAGS.split(/\s+/).filter(Boolean)) {
    const [k, v] = f.replace(/^--/, '').split('=');
    sw(k, v);
  }
}

// ---------------------------------------------------------------- state
let win = null, tray = null, web = null, quitting = false, blockerId = null;
let claims = null;   // claims in progress (electron/claim-supervisor.js), with the native engine
// Found keys and the claim key are sealed with it (electron/key-sealer.js): Linux with a login keyring, Windows with the
// Windows account (DPAPI). Built once the app is ready. sealWords: how a sealed key is said (sealerLabel).
let keySealer = null;
const sealWords = () => sealerLabel(keySealer ? keySealer.backend : (process.platform === 'win32' ? 'dpapi' : undefined));
let claimStore = null;
let claimFiles = null;   // the claim files (electron/claim-file.js)
const pageWc = () => (win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents : null);
let status = initialStatus();
let gpuFatalShown = false;
const startHidden = process.argv.includes('--hidden') || cfg.startHidden;

// A claim in progress (claims.busy()) is never cut short by a relaunch: the setting is saved now and applied once the
// claim has been accepted by a pool.
let relaunchPending = false;
const relaunch = () => {
  if (claims && claims.busy()) {
    if (!relaunchPending) notify('BTC Puzzle Box', 'The app restarts to apply this once the prize claim in progress has been accepted.');
    relaunchPending = true; refresh(); return;
  }
  quitting = true;
  try { native.engine?.killAll(); } catch { /* workers also exit when their stdin closes */ }
  bench.cancel('the app is restarting');   // its workers also exit when their stdin closes
  const opts = process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) } : {};
  app.relaunch(opts);
  app.exit(0);
};

function notify(title, body, urgency = 'normal') {
  try { if (Notification.isSupported()) new Notification({ title, body, urgency, icon: asset('icon.png') }).show(); }
  catch { /* notifications are best-effort */ }
}

// ---------------------------------------------------------------- page / log bridge
let pageGpuLoad = null;   // the GPU load the page was loaded with: the WebGPU engine reads it once, at load
const pageUrl = () => {
  const q = new URLSearchParams({ console: '1' });
  pageGpuLoad = cfg.throttle;
  if (cfg.autoStartSearch && isValidBitcoinAddress(cfg.pay) && !(claims && claims.busy())) { q.set('autostart', '1'); q.set('pay', cfg.pay); }
  if (cfg.throttle < 100) q.set('throttle', String(cfg.throttle));
  if (process.env.PUZZLEBOX_KERNEL) q.set('kernel', process.env.PUZZLEBOX_KERNEL);   // dev only: the WebGPU shader variant to measure (app/src/shaders/search.js)
  if (fallbackNow) q.set('native', 'failed');   // this launch runs the fallback engine because the NVIDIA one failed
  return `${web.origin}/?${q}`;
};

function onLogLine(raw) {
  console.log(redact(raw));
  status = reduceStatus(status, raw);
  if (GPU_FAILURE_RE.test(raw)) handleGpuFailure(raw);
  else if (/GPU adapter:/.test(raw)) handleGpuOk();
  const claimNote = claimNotification(parseClaimLine(raw));
  if (claimNote) {
    if (claimNote.raise) showWindow();
    notify(claimNote.title, claimNote.body, claimNote.urgency);
  }
  if (/HIT verified/.test(raw)) {
    showWindow();
    notify('BTC Puzzle Box: puzzle key found!',
      'Open the window now. The private key and signed transaction are on screen. Save the key before closing anything.',
      'critical');
  }
  refresh();
}

function handleGpuOk() {
  if (useNative || profileLocked || !GPU_MODES) return;
  if (cfg.gpu.profile !== profile || cfg.gpu.tried.length) {
    cfg.gpu = { profile, tried: [], locked: false };
    save();
  }
}

function handleGpuFailure(raw) {
  if (useNative || profileLocked || !GPU_MODES) return;
  const tried = [...new Set([...cfg.gpu.tried, profile])];
  const next = ORDER.find((p) => !tried.includes(p));
  if (next) {
    cfg.gpu = { profile: next, tried, locked: false };
    save();
    console.log(`[PuzzleBox] GPU profile '${profile}' failed; relaunching with '${next}'`);
    relaunch();
    return;
  }
  cfg.gpu = { profile: ORDER[0], tried: [], locked: false };
  save();
  if (gpuFatalShown) return;
  gpuFatalShown = true;
  showWindow();
  dialog.showMessageBox(win, {
    type: 'error', title: 'BTC Puzzle Box: no usable GPU',
    message: 'Chromium could not get a real WebGPU adapter with any GPU mode.',
    detail: `Tried: ${tried.join(', ')}.\nLast error: ${redact(raw).replace(/^\[PuzzleBox\]\s*/, '')}\n\n` +
      'Check that Vulkan works:  sudo apt install mesa-vulkan-drivers vulkan-tools && vulkaninfo --summary\n' +
      'NVIDIA users need the proprietary driver (its Vulkan ICD). Options tab > "GPU diagnostics" opens chrome://gpu.',
  }).catch(() => {});
}

// ---------------------------------------------------------------- payout sync
const readPayoutFromPage = async () => {
  try {
    const v = await win.webContents.executeJavaScript('localStorage.getItem("puzzlecrack.payout")');
    return typeof v === 'string' ? v.trim() : '';
  } catch { return ''; }
};

// Keep the stored payout address equal to what the user last typed in the app, so an
// auto-started search can never pay an outdated address.
async function syncPayout() {
  if (!win || win.isDestroyed()) return;
  const v = await readPayoutFromPage();
  if (isValidBitcoinAddress(v)) {
    if (v !== cfg.pay) { cfg.pay = v; save(); }
  } else if (cfg.autoStartSearch) {
    cfg.autoStartSearch = false; save();
    notify('BTC Puzzle Box: auto-start turned off', 'The payout address in the app is empty or invalid.');
    refresh();
  }
}

// Auto-start pays the payout address saved in the page, so it can only be turned on while that address is valid.
async function setAutoStartSearch(on) {
  if (!on) { cfg.autoStartSearch = false; save(); return { ok: true }; }
  const v = await readPayoutFromPage();
  if (!isValidBitcoinAddress(v)) return { ok: false, reason: 'Enter a valid payout address on the Search tab first.' };
  cfg.pay = v; cfg.autoStartSearch = true; save();
  return { ok: true };
}

// ---------------------------------------------------------------- window
// is this URL on the app's own local server (same scheme, host and port, no user@ part)?
const sameOrigin = (u) => { try { const x = new URL(u); return x.origin === web.origin && !x.username && !x.password; } catch { return false; } };
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 820, show: false, title: 'BTC Puzzle Box', icon: asset('icon.png'),
    backgroundColor: '#2a1b2e', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),   // always: claims in progress run in every engine mode
      backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false,
    },
  });
  win.removeMenu();
  win.webContents.setBackgroundThrottling(false);

  // The page retitles itself "Paused" when hidden; the search keeps running, so keep a fixed title.
  win.on('page-title-updated', (e) => e.preventDefault());

  // web links go to the system browser, mailto: to the mail app (the About tab's Contact); nothing else leaves
  const opensOutside = (url) => /^(https:\/\/|mailto:)/.test(url);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === `${web.origin}/vanity.html`) showVanityTab();   // an old link: the vanity page is a tab now
    else if (opensOutside(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // compare real origins: a prefix test lets "http://127.0.0.1:4001@evil.example/" or another port through
  win.webContents.on('will-navigate', (e, url) => { if (!sameOrigin(url)) { e.preventDefault(); if (opensOutside(url)) shell.openExternal(url); } });

  win.once('ready-to-show', () => { if (!startHidden) win.show(); refresh(); });
  win.on('minimize', () => { win.hide(); onHidden(); });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); onHidden(); } });
  win.on('show', refresh);
  win.on('hide', refresh);
  // the page is gone: its claims end, and so does any search it started (nobody could see or stop it)
  const pageGone = () => {
    if (claims) claims.pageGone();
    if (native.engine) { try { stopOnPageGone({ engine: native.engine, runner: native.runner }); } catch (e) { console.error('[PuzzleBox] stop on page gone:', e.message); } }
  };
  // the page runs claims only while it is loaded and has said so (claim:ready); a reload or crash ends that
  // (a real load of the page only: the vanity tab changes the hash, which keeps the page and its claims)
  win.webContents.on('did-start-navigation', (d) => { if (d && d.isMainFrame && !d.isSameDocument) pageGone(); });
  win.on('closed', () => pageGone());
  win.webContents.on('did-finish-load', () => { if (claims) claims.tick(); });   // a claim held back while it loaded runs now
  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('[PuzzleBox] renderer gone:', d.reason);
    pageGone();   // reloaded below: a claim in progress resumes from its record
    if (!quitting) { status = { ...initialStatus(), phase: 'error', error: `renderer ${d.reason}` }; win.loadURL(pageUrl()); }
  });
  win.loadURL(pageUrl());
}

// ---------------------------------------------------------------- vanity tab
// The vanity search is a tab of the main window (app/src/tabs.js), never a page of its own: the puzzle page must stay
// alive (it holds the claim pipeline), so this only sets the hash, which switches tabs without reloading. Like the
// puzzle search, a vanity search keeps running while the window is hidden in the tray.
function showVanityTab() {
  if (!useNative || !native.engine) {
    notify('BTC Puzzle Box', 'Vanity address search needs the native engine on an NVIDIA card. Choose "Native" under Engine in the Options tab.');
    return;
  }
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.executeJavaScript('location.hash = "#vanity"').catch(() => {});
}

function onHidden() {
  syncPayout();
  if (!cfg.trayHintShown) {
    cfg.trayHintShown = true; save();
    notify('BTC Puzzle Box is still running', 'It lives in the system tray. Use the tray icon to show the window or quit.');
  }
  refresh();
}

// The tray's "Options…": the settings live in the Options tab of the main window (app/src/options.js).
function showOptionsTab() {
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.executeJavaScript('location.hash = "#options"').catch(() => {});
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------------------------------------------------------------- login autostart
// Linux: a .desktop file in ~/.config/autostart. Windows: Electron's login item (the Run key), started with --hidden.
const LOGIN_ITEM = process.platform === 'win32';
const AUTOSTART_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
const AUTOSTART_FILE = path.join(AUTOSTART_DIR, 'btc-puzzle-box.desktop');
const OLD_AUTOSTART_FILE = path.join(AUTOSTART_DIR, 'krackpot.desktop');   // from before the rename
const loginAutostartOn = () => (LOGIN_ITEM ? app.getLoginItemSettings().openAtLogin : fs.existsSync(AUTOSTART_FILE));
function writeAutostart() {
  fs.mkdirSync(AUTOSTART_DIR, { recursive: true });
  const exe = process.env.APPIMAGE || process.execPath;
  fs.writeFileSync(AUTOSTART_FILE,
    `[Desktop Entry]\nType=Application\nName=BTC Puzzle Box\nComment=BTC Puzzle Box: Bitcoin puzzle and vanity search (tray)\n` +
    `Exec="${exe}" --hidden\nIcon=btc-puzzle-box\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`);
}
// An autostart entry made before the rename points at the old program path: replace it with one for this app.
function migrateAutostart() {
  if (LOGIN_ITEM) return;
  try { if (fs.existsSync(OLD_AUTOSTART_FILE)) { writeAutostart(); fs.rmSync(OLD_AUTOSTART_FILE, { force: true }); } }
  catch (e) { console.error('[PuzzleBox] could not move the login autostart entry:', e.message); }
}
function setLoginAutostart(on) {
  try {
    if (LOGIN_ITEM) { app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] }); return { ok: true }; }
    if (on) writeAutostart();
    else { fs.rmSync(AUTOSTART_FILE, { force: true }); fs.rmSync(OLD_AUTOSTART_FILE, { force: true }); }
    return { ok: true };
  } catch (e) { return { ok: false, reason: `Could not change launch at login: ${e.message}` }; }
}

// ---------------------------------------------------------------- native engine
function onNativeFatal(msg) {
  console.error('[PuzzleBox] native engine unavailable:', msg);
  if (engineCfg === 'auto') {
    cfg.nativeFallback = true; cfg.nativeFallbackVersion = app.getVersion(); save();
    notify('BTC Puzzle Box: native GPU engine unavailable', `${msg}. Using the WebGPU engine until you try the native engine again (tray menu).`);
    relaunch();
    return;
  }
  showWindow();
  dialog.showMessageBox(win, {
    type: 'error', title: 'BTC Puzzle Box: native GPU engine failed', message: msg,
    detail: 'Choose Engine > WebGPU in the Options tab to use the browser engine, or fix the problem and restart.',
  }).catch(() => {});
}

async function startNativeEngine() {
  const extra = (process.env.PUZZLEBOX_NATIVE_ARGS || '').split(/\s+/).filter(Boolean);
  // one worker per enabled GPU; with one GPU this is exactly the single engine it always was
  const devices = await discoverDevices({ cudaBin, vulkanBin, cpuBin, placeholder: engineCfg === 'auto' });   // auto: no GPU found -> the WebGPU fallback; Engine > Native: the CPU alone
  console.log(`[PuzzleBox] Devices: ${devices.map((d) => `${d.index} ${d.name} (${d.backend}${d.cpu ? `, ${d.threads} threads` : ''}${d.defaultEnabled === false ? ', off by default' : ''})`).join(', ')}`);
  native.engine = new EnginePool({
    bin: nativeBin, args: extra, devices, settings: cfg.gpus || {},
    onSettings: (s) => { cfg.gpus = s; save(); },
    log: (l) => console.log(redact(l)),
  });
  native.engine.setThrottle(cfg.throttle);
  // the power guard (electron/power-guard.js) reads the power source and, every 3 s, the temperatures: nvidia-smi for
  // NVIDIA GPUs, Linux's amdgpu files (readHwmonSensors) and Windows's ADL helper (readAdlSensors) for the GPUs the Vulkan worker runs
  try { onBattery = !!powerMonitor.isOnBatteryPower(); } catch { onBattery = false; }
  powerMonitor.on('on-battery', () => { onBattery = true; applyGuard(); });
  powerMonitor.on('on-ac', () => { onBattery = false; applyGuard(); });
  // the event does not arrive on every Linux desktop: the kernel's power-supply files are read at every sensor poll too
  const readPowerSource = () => {
    const sys = process.platform === 'linux' ? readOnBatteryLinux() : null;
    if (typeof sys === 'boolean') onBattery = sys;
    else { try { onBattery = !!powerMonitor.isOnBatteryPower(); } catch { /* keep the last reading */ } }
  };
  // Windows: AMD's ADL library, through a small helper (native/src/amd_sensors.c); nvidia-smi still wins for the same GPU
  const adlBin = process.platform === 'win32' ? findWorker('puzzlebox-amdsensors') : null;
  let polling = false;   // a poll never starts while the previous one is still running
  const pollSensors = async () => {
    if (polling) return;
    polling = true;
    try {
      readPowerSource();
      const s = await readGpuSensors({ ownPids: native.engine ? native.engine.ownPids() : [] });
      if (!native.engine) return;
      const vk = native.engine.gpuList().filter((g) => g.backend === 'vulkan' && g.pci);
      const adl = adlBin && vk.length ? await readAdlSensors({ bin: adlBin }) : {};
      if (!native.engine) return;
      native.engine.setSensors(mergeSensors(adl, process.platform === 'linux' ? readHwmonSensors({ devices: vk }) : {}, s));
      applyGuard();
      applySmooth();
    } finally { polling = false; }
  };
  // Smooth mode starts each GPU at the load of the benchmark the user applied (same GPU key and name); an unapplied run seeds nothing
  bench.seedFromSaved();
  applyGuard();   // at once, before the window can start a search: battery, set hours, and "away" holding until it has a reading
  pollSensors(); setInterval(pollSensors, 3000).unref();
  pollSchedule(); setInterval(pollSchedule, 5000).unref();
  native.runner = new KangarooRunner({ pool: native.engine, dir: path.join(app.getPath('userData'), 'kangaroo'), log: (l) => console.log(redact(l)) });
  // public-key puzzles: the main process's own copy of the on-chain data (app/src/puzzle-table.js), never the page's
  const kangarooTarget = async (n) => {
    const [{ PUZZLES }, { puzzleRange }] = await Promise.all([
      import(pathToFileURL(path.join(unpackedDir(WEB_ROOT), 'src', 'puzzle-table.js')).href), import(pathToFileURL(path.join(unpackedDir(WEB_ROOT), 'src', 'puzzles.js')).href)]);
    const p = PUZZLES.get(n);
    if (!p || p.method !== 'kangaroo') return null;
    const [start, end] = puzzleRange(n);
    return { puzzle: n, pubkey: p.pubkey, start, end };
  };
  setupNative({
    ipcMain, engine: native.engine, runner: native.runner, kangarooTarget,
    getWebContents: () => (win && !win.isDestroyed() ? win.webContents : null),
    isTrustedUrl: (u) => u.startsWith(`${web.origin}/`),
    userDataDir: app.getPath('userData'),
    claims, sealer: keySealer, puzzleAddress, practiceTarget, isValidAddress: isValidBitcoinAddress,
    onHit: ({ saved }) => {
      foundKeysChanged();
      showWindow();
      notify('BTC Puzzle Box: puzzle key found!', saved
        ? (quitting ? 'It was found as the app closed. The key is saved: start the app again.'
          : 'Open the window now. A private copy of the key was also saved in the app data folder.')
        : (quitting ? 'It was found as the app closed, and it could not be saved to disk.'
          : 'Open the window now and copy the key: it could not be saved to disk.'), 'critical');
    },
    log: (l) => console.log(redact(l)),
  });
  setupVanity({
    ipcMain, engine: native.engine, appDir: ROOT,
    getVanityWebContents: () => (win && !win.isDestroyed() ? win.webContents : null),   // the Vanity tab of the main window
    isTrustedUrl: (u) => u.startsWith(`${web.origin}/`),
    userDataDir: app.getPath('userData'),
    openFolder: (dir) => shell.openPath(dir),
    trashItem: (f) => shell.trashItem(f),
    confirmDelete: async (addr) => (await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
      type: 'warning', buttons: ['Cancel', 'Move to trash'], defaultId: 0, cancelId: 0,
      title: 'BTC Puzzle Box: delete a found key', message: `Delete the key for ${addr}?`,
      detail: 'The key file goes to the trash, so you can still restore it from there for now. Without this key nobody, you included, ' +
        'can spend coins sent to this address: delete it only if it holds no coins, or you have a copy of the key elsewhere.',
    })).response === 1,
    getThrottle: () => cfg.throttle,
    log: (l) => console.log(redact(l)),
  });
  native.engine.on('event', (m) => { if (m.ev === 'fatal' && m.permanent) onNativeFatal(m.msg); });
  native.engine.start().catch(() => { /* reported through the permanent fatal event */ });
}

// ---------------------------------------------------------------- claim drill (offline check of the claim path)
let drillRunning = null;
let claimKey = null;   // { npub, file, created } of this install (scripts/claim-key.mjs ensureKey)
let claimKeyMod = null;   // scripts/claim-key.mjs (selfTest, readCopies, copiesReport)
// how the key file is read and written: on Windows its private part is sealed (DPAPI), see scripts/claim-key.mjs
const keyIo = () => (claimKeyMod ? { parse: claimKeyMod.parseKey, text: claimKeyMod.keyText } : {});
function startClaimDrill(source = 'tray') {
  if (drillRunning) return drillRunning;
  // a utility process: the app never starts its own binary as plain Node (RunAsNode fuse off, package.json)
  drillRunning = runClaimDrill({ fork: utilityProcess ? (m, a, o) => utilityProcess.fork(m, a, o) : null, root: unpackedDir(ROOT), dest: isValidBitcoinAddress(cfg.pay) ? cfg.pay : '', npub: claimKey ? claimKey.npub : '', reportDir: path.join(app.getPath('userData'), 'claim-drills') })
    .then((r) => {
      cfg.lastDrill = { at: r.at, ok: r.ok, summary: r.summary, dest: r.dest, version: app.getVersion() }; save();
      console.log(`[PuzzleBox] claim drill: ${r.ok ? 'PASSED' : 'FAILED'} ${r.summary}${r.reportFile ? ` (${r.reportFile})` : ''}`);
      if (source === 'tray') {
        dialog.showMessageBox({
          type: r.ok ? 'info' : 'error', title: 'BTC Puzzle Box: claim drill',
          message: r.ok ? `Claim drill passed: ${r.summary}.` : `Claim drill FAILED: ${r.summary}.`,
          detail: `${r.ok ? 'The claim code signed every rehearsal transaction correctly and an independent check accepted them.' : (r.failed || []).slice(0, 6).join('\n') || r.error || ''}` +
            `\n\nDestination: ${r.dest || 'test addresses (set a payout address in the app to rehearse yours)'}. No money was involved and the drill could not reach the network.`,
          buttons: r.reportFile ? ['OK', 'Open full report'] : ['OK'], defaultId: 0,
        }).then(({ response }) => { if (response === 1 && r.reportFile) shell.openPath(r.reportFile); }).catch(() => {});
      } else notify('BTC Puzzle Box: claim drill', r.ok ? `Passed: ${r.summary}.` : `FAILED: ${r.summary}. Open the report from the app.`, r.ok ? 'normal' : 'critical');
      return r;
    })
    .finally(() => { drillRunning = null; refresh(); });
  refresh();
  return drillRunning;
}

// The log as one file to send along (already redacted when it was written).
async function saveLogCopy() {
  const { canceled, filePath } = await dialog.showSaveDialog(win && !win.isDestroyed() ? win : undefined, {
    title: 'Save a copy of the log', defaultPath: path.join(app.getPath('home'), 'btc-puzzle-box-log.txt'),
    buttonLabel: 'Save log', properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (canceled || !filePath) return;
  fs.writeFileSync(filePath, `BTC Puzzle Box ${app.getVersion()} on ${process.platform} ${process.arch}\n\n${logFile.readAll()}`);
}

// A copy of the claim key somewhere else (electron/claim-key-backup.js): without it a lost key file means no copy of a
// claim can ever be opened. Asks where, then copies, reads back and records it. Returns the record, or null if cancelled.
async function saveClaimKeyCopy() {
  if (!claimKey) throw new Error('this install has no claim key');
  const { canceled, filePath } = await dialog.showSaveDialog(win && !win.isDestroyed() ? win : undefined, {
    title: 'Save a copy of the claim key',
    defaultPath: path.join(app.getPath('home'), `btc-puzzle-box-claim-key-${claimKey.npub.slice(5, 13)}.json`),
    buttonLabel: 'Save copy', properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (canceled || !filePath) return null;
  const rec = saveKeyCopy({ keyFile: claimKey.file, dest: filePath, ...keyIo() });
  console.log(`[PuzzleBox] claim key copy saved to ${rec.savedTo}`);
  refresh();
  return rec;
}

// The claim file of an active signed claim, saved where the user asks (electron/claim-file.js): the same text the app keeps
// in claim-files/. No key is needed, so it works for a sealed record that cannot be opened too. Returns { savedTo } or null.
async function saveClaimFile(id) {
  const rec = claims && claimFiles ? claims.active().find((r) => r.id === id && r.signed) : null;
  if (!rec) throw new Error('there is no signed claim to save (a pool may have accepted it already)');
  const { canceled, filePath } = await dialog.showSaveDialog(win && !win.isDestroyed() ? win : undefined, {
    title: 'Save the claim file',
    defaultPath: path.join(app.getPath('home'), `btc-puzzle-box-claim-puzzle-${rec.puzzle}-${String(rec.signed.txid).slice(0, 8)}.txt`),
    buttonLabel: 'Save claim file', properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (canceled || !filePath) return null;
  const r = claimFiles.saveCopy(rec, filePath);
  console.log(`[PuzzleBox] claim file for puzzle #${rec.puzzle} saved to ${r.savedTo}`);
  return r;
}

// Put a saved copy of a claim key back (electron/claim-key-backup.js restoreKey): after a reinstall or on a new computer.
// Not while searching (the claim's backup copy goes to the key the page was started with). The current key is kept.
async function restoreClaimKey() {
  if (!claimKeyMod || !claimKey) throw new Error('this install has no claim key to replace');
  if (claims && claims.busy()) throw new Error('A prize claim is in progress: the claim key can be changed once it has been accepted.');
  if (status.phase === 'searching') throw new Error('Stop the search first: a running search sends its backup copy to the current key.');
  const parent = win && !win.isDestroyed() ? win : undefined;
  const { canceled, filePaths } = await dialog.showOpenDialog(parent, { title: 'Restore a saved claim key', properties: ['openFile'], filters: [{ name: 'Claim key', extensions: ['json'] }] });
  if (canceled || !filePaths || !filePaths[0]) return null;
  let npub = '';
  try { npub = String(JSON.parse(fs.readFileSync(filePaths[0], 'utf8')).npub || ''); } catch { /* restoreKey says why */ }
  if (npub && npub !== claimKey.npub) {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question', title: 'BTC Puzzle Box: restore claim key', buttons: ['Cancel', 'Use the saved key'], defaultId: 0, cancelId: 0,
      message: 'Use the saved claim key from now on?',
      detail: `Saved key: ${npub}\nCurrent key: ${claimKey.npub}\n\nThe current key is not deleted: it stays in the claim key folder as claim-key.json.replaced-<date>, so copies sent to it can still be read.`,
    });
    if (response !== 1) return null;
  }
  // the dialogs may have been open for minutes: a key may have been found, or a search started, meanwhile
  if (claims && claims.busy()) throw new Error('A prize claim is in progress: the claim key can be changed once it has been accepted.');
  if (status.phase === 'searching') throw new Error('Stop the search first: a running search sends its backup copy to the current key.');
  const r = await restoreKey({ keyFile: claimKey.file, source: filePaths[0], verify: claimKeyMod.selfTest, ...keyIo() });
  claimKey = { npub: r.npub, file: claimKey.file, created: false };
  console.log(`[PuzzleBox] claim key restored: ${r.npub}${r.replaced ? ` (previous key kept as ${r.replaced})` : ' (it was already this key)'}`);
  if (!r.same && win && !win.isDestroyed()) win.webContents.reload();   // the page picks up the new recipient
  refresh();
  const c = backupState(claimKey.file, keyIo());
  return { npub: r.npub, replaced: r.replaced, same: r.same, copy: c ? { at: c.at, savedTo: c.savedTo } : null };
}

// The backup copies sent to this install's claim key: fetched from the claim relays, opened here with the private key
// (it never leaves the main process), saved as a private report. -> summary for the page / tray.
const copiesDir = () => path.join(app.getPath('userData'), 'claim-copies');
let copiesRunning = null;
function readClaimCopies() {
  if (copiesRunning) return copiesRunning;
  if (!claimKeyMod || !claimKey) return Promise.reject(new Error('this install has no claim key'));
  const relays = {};
  copiesRunning = claimKeyMod.readCopies({ file: claimKey.file, onRelay: (url, st) => { relays[url] = st; } }).then((copies) => {
    fs.mkdirSync(copiesDir(), { recursive: true, mode: 0o700 });
    const at = new Date().toISOString(), reportFile = path.join(copiesDir(), `claim-copies-${at.replace(/[:.]/g, '-')}.txt`);
    fs.writeFileSync(reportFile, claimKeyMod.copiesReport(copies, { npub: claimKey.npub, relays: Object.keys(relays) }) + '\n', { mode: 0o600 });
    const claims = copies.filter((c) => c.readable && !c.rehearsal);
    return { at, total: copies.length, claims: claims.length, rehearsals: copies.filter((c) => c.readable && c.rehearsal).length,
             unreadable: copies.filter((c) => !c.readable).length, relaysOk: Object.values(relays).filter((v) => v === 'ok').length, relays: Object.keys(relays).length,
             puzzles: [...new Set(claims.map((c) => c.puzzle))], reportFile };
  }).finally(() => { copiesRunning = null; });
  return copiesRunning;
}
const copiesSummary = (r) => r.total === 0
  ? `No backup copies on the claim relays (${r.relaysOk} of ${r.relays} answered).`
  : `${r.claims} backup cop${r.claims === 1 ? 'y' : 'ies'} of a prize claim${r.claims ? ` (puzzle ${r.puzzles.join(', ')})` : ''}, ${r.rehearsals} from claim drill${r.rehearsals === 1 ? '' : 's'}` +
    `${r.unreadable ? `, ${r.unreadable} not readable with this key` : ''} (${r.relaysOk} of ${r.relays} relays answered).`;
function readClaimCopiesFromTray() {
  readClaimCopies().then((r) => dialog.showMessageBox({
    type: r.claims ? 'warning' : 'info', title: 'BTC Puzzle Box: backup copies', message: copiesSummary(r),
    detail: r.claims ? 'A backup copy of a prize claim holds signed transactions that pay your address. Open the report; submit one only PRIVATELY (Slipstream, Shield, a miner), never to a public explorer.' : 'The full list is in the report.',
    buttons: ['OK', 'Open report'], defaultId: 0,
  }).then(({ response }) => { if (response === 1) shell.openPath(r.reportFile); }))
    .catch((e) => dialog.showErrorBox('BTC Puzzle Box: backup copies', e.message));
}

// ---------------------------------------------------------------- found keys (sealed with the keyring on Linux, the Windows account on Windows)
const foundKeysOf = (store) => gatherFoundKeys({ dir: app.getPath('userData'), sealer: keySealer, store });
// the tray item shows only while a FOUND-KEY file or a claim in progress exists. Worked out again only when the claims
// change or a key is found (foundKeysChanged), not on every tray refresh: it reads and opens every claim record.
let foundKeysKnown = null;
const foundKeysChanged = () => { foundKeysKnown = null; };
function hasFoundKeys() {
  if (foundKeysKnown !== null) return foundKeysKnown;
  let any = false;
  try { any = fs.readdirSync(app.getPath('userData')).some((n) => /^FOUND-KEY-.*\.txt$/.test(n)); } catch { /* none */ }
  if (!any) try { any = !!(claims && claims.summary().length); } catch { any = false; }
  return (foundKeysKnown = any);
}
// Show found key…: asks first, then each key in its own dialog with puzzle, address and file, and a Copy button. A key that
// will not open says so and shows its file. Nothing is changed.
async function showFoundKeys(store = claimStore) {
  const parent = win && !win.isDestroyed() ? win : undefined;
  let list;
  try { list = foundKeysOf(store); } catch (e) { dialog.showErrorBox('BTC Puzzle Box: found key', e.message); return; }
  if (!list.length) { await dialog.showMessageBox(parent, { type: 'info', message: 'No found key on this computer.' }); return; }
  const ask = await dialog.showMessageBox(parent, { type: 'warning', buttons: ['Cancel', 'Show'], defaultId: 0, cancelId: 0,
    message: 'Show the private key on screen?', detail: 'Anyone who sees it can spend the coins. Make sure nobody is looking and nothing is recording your screen.' });
  if (ask.response !== 1) return;
  for (const e of list) {
    const about = `${e.puzzle ? `Puzzle #${e.puzzle}\n` : ''}${e.address ? `Address: ${e.address}\n` : ''}File: ${e.file}`;
    if (!e.ok) { const t = notOpenedText(e); await dialog.showMessageBox(parent, { type: 'warning', message: t.message, detail: `${about}\n\n${t.detail} Nothing was changed.` }); continue; }
    const r = await dialog.showMessageBox(parent, { type: 'info', buttons: ['Close', 'Copy'], defaultId: 0, cancelId: 0, message: 'Found key', detail: `${about}\nPrivate key (hex): ${e.key}` });
    if (r.response === 1) clipboard.writeText(e.key);
  }
}
// What to say about a found key that did not open: a file that could not be read at all, a sealed key with no way to
// open sealed keys here (encryption unavailable), or a seal this account or keyring could not open.
function notOpenedText(e) {
  if (!e.sealed) return { message: "Couldn't read this found-key file", detail: 'It could not be read, or has no key line. Another program (such as antivirus) may be holding it: try again in a moment. If it stays unreadable, open the file in a text editor.' };
  if (!keySealer) return { message: 'This key is sealed, and sealed keys cannot be opened on this computer right now', detail: `The key is in that file. The system's encryption (${process.platform === 'win32' ? 'Windows data protection' : 'the login keyring'}) is not available to the app at the moment. Restart the app, or the computer, and try again.` };
  const w = sealWords();
  return { message: `${w.opener[0].toUpperCase()}${w.opener.slice(1)} couldn't open this key`, detail: `The key is in that file. ${w.fix}` };
}
// `--show-found-key`: no window and no search. Linux prints the same to stdout and quits. Windows opens the same dialogs as
// the tray's Show found key… (a GUI app has no console to print to) and quits once they are closed.
function showFoundKeyCli() {
  let store;
  try { store = createClaimStore({ dir: path.join(app.getPath('userData'), 'claims'), sealer: keySealer, isValidAddress: isValidBitcoinAddress }); }
  catch (e) {
    if (process.platform === 'win32') dialog.showErrorBox('BTC Puzzle Box: found key', `Could not list the found keys: ${e.message}`);   // no console there
    else process.stderr.write(`could not list the found keys: ${e.message}\n`);
    app.exit(1); return;
  }
  if (process.platform === 'win32') {
    showFoundKeys(store).catch((e) => dialog.showErrorBox('BTC Puzzle Box: found key', e.message)).finally(() => app.exit(0));
    return;
  }
  try {
    process.stdout.write(formatFoundKeys(foundKeysOf(store), sealWords()));
    app.exit(0);
  } catch (e) { process.stderr.write(`could not list the found keys: ${e.message}\n`); app.exit(1); }
}

// ---------------------------------------------------------------- claims in progress
// The only way a claim in progress ends without a pool accepting it: the user says so, twice. The key stays in its
// FOUND-KEY file and the receipt says why. The page is told what was stopped, never the key.
function giveUpClaims() {
  if (!claims) return;
  // a sealed key that cannot be opened here is never given up, and a claim a pool accepted has nothing to stop
  const list = claims.summary().filter((c) => !c.sealedUnopened && !c.accepted);
  if (!list.length) return;
  const answer = (c) => (c.lastError ? `; last answer: ${c.lastError}` : '');
  const after = "If you stop, nothing is submitted any more; the private key stays in the FOUND-KEY file in the app's folder.";
  const a = dialog.showMessageBoxSync({ type: 'warning', buttons: ['Keep trying', 'Stop retrying'], defaultId: 0, cancelId: 0,
    message: list.length === 1 ? 'Stop retrying the prize claim?' : `Stop retrying ${list.length} prize claims?`,
    detail: list.length === 1
      ? `The claim for puzzle #${list[0].puzzle} (to ${list[0].payout}) has not been accepted by a private pool after ${list[0].attempts} attempt(s)` +
        `${answer(list[0])}. ${after}`
      : `${list.map((c) => `Puzzle #${c.puzzle}, to ${c.payout}: not accepted after ${c.attempts} attempt(s)${answer(c)}`).join('\n')}\n\n${after}` });
  if (a !== 1) return;
  const b = dialog.showMessageBoxSync({ type: 'warning', buttons: ['Go back', 'Stop retrying'], defaultId: 0, cancelId: 0,
    message: 'Really stop? Only do this if you will submit the claim yourself, privately.' });
  if (b !== 1) return;
  const failed = [];
  for (const c of list) {
    try {
      const { signed } = claims.giveUp(c.id);
      pageWc()?.send('claim:stopped', { id: c.id, puzzle: c.puzzle, payout: c.payout,
        signed: signed ? { standardHex: signed.standardHex, txid: signed.txid, userAmount: signed.userAmount } : null });
    } catch (e) {
      console.error('[PuzzleBox] give up:', e.message);
      // no record any more: it ended while the questions were open (a pool accepted it), so there is nothing left to stop
      if (fs.existsSync(claimStore.fileOf(c.id))) failed.push({ puzzle: c.puzzle, why: e.message });
    }
  }
  refresh();
  if (failed.length) dialog.showErrorBox('BTC Puzzle Box: the claim was not stopped',
    failed.map((f) => `The claim for puzzle #${f.puzzle} was not stopped, and nothing was deleted: ${f.why}.`).join('\n\n'));
}
// The puzzle's target address from the main process's own copy of the on-chain table, never from the page.
const pageModule = (...file) => import(pathToFileURL(path.join(unpackedDir(WEB_ROOT), 'src', ...file)).href);
let puzzleTable = null;
async function puzzleEntry(n) {
  puzzleTable ??= pageModule('puzzle-table.js');
  return (await puzzleTable).PUZZLES.get(n) || null;
}
async function puzzleAddress(n) {
  const p = await puzzleEntry(n);
  return p ? p.address : null;
}
// The practice puzzle's target and range (null for every other puzzle): a key found there is never claimed.
async function practiceTarget(n) {
  const p = await puzzleEntry(n);
  if (!p || !p.practice) return null;
  const [{ puzzleRange }, { decodeP2PKH }] = await Promise.all([pageModule('puzzles.js'), pageModule('reference', 'base58.js')]);
  const [start, end] = puzzleRange(n);
  return { pkh: Buffer.from(await decodeP2PKH(p.address)).toString('hex'), start, end };
}
function startClaims() {
  // the preload asks which bridges to expose (the window only ever loads the app's own page: will-navigate checks it)
  ipcMain.on('app:native-engine', (e) => { e.returnValue = !!useNative; });
  // the page's "Restart the app and try again" (the GPU engine did not start): a restart that waits for a claim in progress
  ipcMain.handle('app:restart', (e) => {
    if (!e || !e.senderFrame || !sameOrigin(String(e.senderFrame.url || ''))) throw new Error('untrusted sender');
    const deferred = !!(claims && claims.busy());
    relaunch();
    return deferred ? 'deferred' : 'restarting';
  });
  const store = claimStore = createClaimStore({ dir: path.join(app.getPath('userData'), 'claims'), sealer: keySealer, isValidAddress: isValidBitcoinAddress, log: (l) => console.log(`[PuzzleBox] ${l}`),
    // no tray or window work here: an error in it would stop a claim from ending (the tray follows the supervisor's changes)
    keepKey: (priv) => keepFoundKey(app.getPath('userData'), priv, new Date(), keySealer, (l) => console.log(redact(`[PuzzleBox] ${l}`))) });
  claimFiles = createClaimFiles({ dir: path.join(app.getPath('userData'), 'claim-files'), log: (l) => console.log(`[PuzzleBox] ${l}`) });
  claims = createClaimSupervisor({
    onSigned: (r) => claimFiles.writeAuto(r), onAccepted: (rec) => claimFiles.retire(rec.id),
    store, log: (l) => console.log(`[PuzzleBox] ${l}`), notify: (t, b) => notify(t, b, 'critical'), sealLabel: sealWords(),
    sendToPage: (r) => { const wc = pageWc(); if (!wc || wc.isLoading()) return false; wc.send('claim:run', r); return true; },
    // the first window is made by the app's own start (after the engine): before that there is nothing to bring back, and
    // while the app quits nothing is
    ensurePage: () => { if (!win || quitting) return; if (win.isDestroyed()) createWindow(); else if (win.webContents.isCrashed()) win.loadURL(pageUrl()); },
    onChange: () => {
      foundKeysChanged();
      if (relaunchPending && !claims.busy()) { relaunchPending = false; relaunch(); return; }
      refresh();
    },
  });
  powerMonitor.on('resume', () => claims.tick());   // after sleep: every overdue claim runs at once
  const n = claims.active().filter((r) => !r.accepted && !r.sealedUnopened).length;   // the others are not submitted again
  if (n) { console.log(`[PuzzleBox] ${n} claim(s) in progress: resuming`); notify('BTC Puzzle Box: resuming a prize claim', 'A key was found earlier and its claim was not accepted yet. The app is submitting it again.', 'critical'); }
  claims.start();

  const trusted = (e) => !!(e && e.senderFrame && String(e.senderFrame.url || '').startsWith(`${web.origin}/`));
  const handle = (ch, fn) => ipcMain.handle(ch, async (e, ...a) => { if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a); });
  handle('claim:ready', () => { claims.ready(); return true; });
  handle('claim:ours', () => claims.ours());
  handle('claim:list', () => claims.active().map((r) => (r.sealedUnopened ? { ...r, file: store.fileOf(r.id), storage: sealWords().storage } : r)));
  handle('claim:begin', async (o) => {
    if (!o || !/^[0-9a-f]{1,64}$/i.test(String(o.priv).replace(/^0x/i, ''))) throw new Error('claim: bad private key');
    if (!Number.isInteger(o.puzzle)) throw new Error('claim: bad puzzle');
    if (await practiceTarget(o.puzzle)) throw new Error('claim: a practice puzzle is never claimed');
    const payout = String(o.payout || '').trim();
    if (!isValidBitcoinAddress(payout)) throw new Error('a valid payout address is required');
    const address = await puzzleAddress(o.puzzle);
    if (!address) throw new Error(`puzzle #${o.puzzle} is not known`);
    return claims.begin({ priv: String(o.priv).replace(/^0x/i, ''), verified: o.verified === true }, { puzzle: o.puzzle, address, payout, source: 'page' });
  });
  handle('claim:save-file', (id) => saveClaimFile(String(id)));
  handle('claim:update', (id, o) => claims.update(String(id), o));
  handle('claim:accepted', (id, pools) => { const r = claims.accepted(String(id), pools); if (!r.accepted) notify('BTC Puzzle Box: claim accepted', `A private pool accepted the claim for puzzle #${r.puzzle}. It pays ${r.payout}.`); return r; });   // r.accepted: the supervisor said it
  handle('claim:failed', (id, o) => claims.failed(String(id), { error: o && o.error, offline: !!(o && o.offline) }));
  handle('claim:dismiss', (id, reason) => claims.dismiss(String(id), reason));
}

// Block explorer GETs for the page, one network session per explorer (electron/explorer-net.js): a stalled connection
// to an explorer is dropped instead of hanging every later lookup until a restart. In every engine mode.
function startExplorerNet() {
  const sessions = new Map();   // host -> its session, made on first use, in memory only
  const sessionFor = (h) => {
    if (!EXPLORER_HOSTS.includes(h)) throw new Error('not an explorer');
    if (!sessions.has(h)) sessions.set(h, session.fromPartition(`explorer-${h}`));
    return sessions.get(h);
  };
  const explorers = createExplorerNet({ sessionFor, log: (l) => console.log(`[PuzzleBox] ${l}`) });
  const trusted = (e) => !!(e && e.senderFrame && String(e.senderFrame.url || '').startsWith(`${web.origin}/`));
  const key = (e, id) => { if (!/^\d{1,12}$/.test(String(id))) throw new Error('bad request id'); return `${e.sender.id}:${id}`; };
  // a failed request is an answer ({ error }), not a thrown error: a stalled explorer is expected, not worth a stack trace
  ipcMain.handle('net:explorer-get', (e, id, url) => { if (!trusted(e)) throw new Error('untrusted sender'); return explorers.get(key(e, id), String(url)).catch((err) => ({ error: err.message })); });
  ipcMain.on('net:explorer-abort', (e, id) => { if (trusted(e)) try { explorers.abort(key(e, id)); } catch { /* bad id: nothing to end */ } });
}

// ---------------------------------------------------------------- power guard (battery, when to search, heat)
// Which GPUs hold off searching right now: all of them on battery, outside the search hours or while someone uses the
// computer (When to search), a hot one until it is 10 °C cooler. The engine pool stops a held GPU's work and starts it
// again when the hold lifts; the search goes on. Native engine only (CUDA and Vulkan GPUs).
const guard = createPowerGuard({ pauseOnBattery: cfg.pauseOnBattery, tempLimit: cfg.tempLimit, searchWhen: cfg.searchWhen,
  awayMinutes: cfg.awayMinutes, hoursFrom: cfg.hoursFrom, hoursTo: cfg.hoursTo });
let onBattery = false;
let idleSeconds = null;   // seconds without keyboard or mouse input (electron/idle.js), read only for "away"
let idlePending = true;   // no idle reading since "away" was chosen (or the app started): "away" holds until one comes
let idleGen = 0;          // bumped on a change of When to search, so a reading asked for before it does not count
const minuteOfDay = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const batteryPause = () => useNative && cfg.pauseOnBattery && onBattery;
// When to search: the idle time and the clock, every 5 s and on a change of the setting, only while it needs them
function pollSchedule() {
  const when = guard.settings().searchWhen;
  if (when === 'hours') applyGuard();
  else if (when === 'away') {
    const gen = idleGen;
    readIdleSeconds({ electronIdle: () => powerMonitor.getSystemIdleTime() }).then((s) => {
      if (gen !== idleGen) return;
      idleSeconds = s; idlePending = false; applyGuard();
    });
  }
}
// Smooth mode (electron/smooth.js): every sensor reading (3 s), ease each searching GPU's load to hold the target
// temperature. Not during a benchmark: that runs its own workers and its own smoother (its loads reach this one through Apply).
const smoother = createSmoother({ target: cfg.smoothTarget });
function applySmooth() {
  if (!native.engine || bench.running()) return;
  const gpus = Object.fromEntries(native.engine.gpuList().map((g) => [g.index, { tempC: g.sensors && typeof g.sensors.tempC === 'number' ? g.sensors.tempC : null, running: g.running }]));
  if (native.engine.setSmooth(smoother.step(gpus))) refresh();
}

// ---------------------------------------------------------------- benchmark (Options > Benchmark): electron/benchmark.js
const bench = createBenchControl({ useNative, engine: () => native.engine, claimsBusy: () => !!(claims && claims.busy()), smoother,
  getCfg: () => cfg, save: () => save(), refresh: () => refresh(), log: (l) => console.log(l) });

function applyGuard() {
  if (!native.engine) return;
  const temps = Object.fromEntries(native.engine.gpuList().map((g) => [g.index, g.sensors && typeof g.sensors.tempC === 'number' ? g.sensors.tempC : null]));
  if (native.engine.setHolds(guard.decide({ onBattery, temps, idleSeconds, idlePending, minuteOfDay: minuteOfDay() }))) refresh();
}
// what the tray says while the guard holds GPUs back (null: nothing held)
function guardText() {
  if (batteryPause()) return 'Paused: on battery (carries on when the charger is back)';
  const held = native.engine ? native.engine.gpuList().map((g) => g.hold) : [];
  const w = guard.settings();
  if (held.includes('hours')) return `Waiting: searches from ${hhmm(w.hoursFrom)} to ${hhmm(w.hoursTo)}`;
  if (held.includes('active')) return `Waiting: searches after ${w.awayMinutes} minutes with no keyboard or mouse use`;
  const hot = native.engine ? native.engine.gpuList().filter((g) => g.hold === 'heat') : [];
  if (!hot.length) return null;
  return `Cooling down: ${hot.map((g) => `${g.cpu ? 'CPU' : `GPU ${g.index}`}${g.sensors && g.sensors.tempC != null ? ` at ${g.sensors.tempC} °C` : ''}`).join(', ')}`;
}

// ---------------------------------------------------------------- settings (the Options tab)
// The page reads and changes the app's settings through these calls; the tray only opens the tab. Engine and GPU mode
// are used from the next start, and so is GPU load with the WebGPU engine (it reads it when the page loads): they are
// saved at once and the page offers "Restart to apply" (app:restart, which waits for a claim in progress).
const GPU_LOADS = [100, 75, 50, 25, 10];
const savedEngine = () => (ENGINES.includes(cfg.engine) ? cfg.engine : 'auto');
const gpuModeOf = (locked, name) => (locked ? name : 'auto');
function settingsState() {
  const restartNeeded = [];
  if (!process.env.PUZZLEBOX_ENGINE && savedEngine() !== engineCfg) restartNeeded.push('engine');
  if (!useNative && GPU_MODES && !envProfile && gpuModeOf(cfg.gpu.locked, cfg.gpu.profile) !== gpuModeOf(profileLocked, profile)) restartNeeded.push('gpuMode');
  if (!useNative && pageGpuLoad !== null && cfg.throttle !== pageGpuLoad) restartNeeded.push('gpuLoad');
  return {
    autoStartSearch: !!cfg.autoStartSearch, startHidden: !!cfg.startHidden, launchAtLogin: loginAutostartOn(), keepAwake: !!cfg.keepAwake,
    pauseOnBattery: guard.settings().pauseOnBattery, tempLimit: guard.settings().tempLimit, tempLimits: TEMP_LIMITS,
    searchWhen: guard.settings().searchWhen, awayMinutes: guard.settings().awayMinutes, awayChoices: AWAY_MINUTES,
    hoursFrom: hhmm(guard.settings().hoursFrom), hoursTo: hhmm(guard.settings().hoursTo),
    smoothTarget: smoother.target(), smoothTargets: SMOOTH_TARGETS, bench: useNative ? bench.state() : null,
    guardAvailable: useNative, onBattery, guardNote: useNative ? guardText() : null,
    gpuLoad: cfg.throttle, gpuLoads: GPU_LOADS, gpuLoadLive: useNative,
    engine: savedEngine(), engineRunning: useNative ? 'native' : 'webgpu', engineFixed: !!process.env.PUZZLEBOX_ENGINE,
    nativeAvailable: !!nativeBin, nativeFailed: fallbackNow,
    gpuMode: gpuModeOf(cfg.gpu.locked, cfg.gpu.profile), gpuModes: useNative || !GPU_MODES ? [] : ORDER, gpuModeFixed: !!envProfile,
    restartNeeded, searching: status.phase === 'searching', claimBusy: !!(claims && claims.busy()),
    platform: process.platform, gpuName: status.gpu || null,
  };
}
async function changeSetting(key, value) {
  const bool = () => { if (typeof value !== 'boolean') throw new Error(`${key}: expected true or false`); return value; };
  let r = { ok: true };
  switch (key) {
    case 'autoStartSearch': r = await setAutoStartSearch(bool()); break;
    case 'startHidden': cfg.startHidden = bool(); save(); break;
    case 'launchAtLogin': r = setLoginAutostart(bool()); break;
    case 'keepAwake': cfg.keepAwake = bool(); save(); break;
    case 'pauseOnBattery': cfg.pauseOnBattery = guard.configure({ pauseOnBattery: bool() }).pauseOnBattery; save(); applyGuard(); break;
    case 'tempLimit':
      if (!(value === 0 || TEMP_LIMITS.includes(value))) throw new Error('tempLimit: not one of the offered values');
      cfg.tempLimit = guard.configure({ tempLimit: value }).tempLimit; save(); applyGuard();
      break;
    case 'searchWhen':
      if (!SEARCH_WHEN.includes(value)) throw new Error('searchWhen: not one of the offered values');
      cfg.searchWhen = guard.configure({ searchWhen: value }).searchWhen; save();
      idleSeconds = null; idlePending = true; idleGen++;
      applyGuard();   // "away" holds until a fresh idle reading comes back, then judges on it
      if (cfg.searchWhen === 'away') pollSchedule();
      break;
    case 'awayMinutes':
      if (!AWAY_MINUTES.includes(value)) throw new Error('awayMinutes: not one of the offered values');
      cfg.awayMinutes = guard.configure({ awayMinutes: value }).awayMinutes; save(); applyGuard();
      break;
    case 'hoursFrom': case 'hoursTo': {
      const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value));
      if (!m) throw new Error(`${key}: expected a time like 23:00`);
      const minute = Number(m[1]) * 60 + Number(m[2]);
      const other = guard.settings()[key === 'hoursFrom' ? 'hoursTo' : 'hoursFrom'];
      if (minute === other) throw new Error('The search hours need a start and an end that differ.');
      const g = guard.configure({ [key]: minute });
      cfg.hoursFrom = g.hoursFrom; cfg.hoursTo = g.hoursTo; save(); applyGuard();
      break;
    }
    case 'smoothTarget':
      if (!(value === 0 || SMOOTH_TARGETS.includes(value))) throw new Error('smoothTarget: not one of the offered values');
      cfg.smoothTarget = smoother.setTarget(value); save();
      if (!cfg.smoothTarget && native.engine) native.engine.setSmooth(Object.fromEntries(native.engine.gpuList().map((g) => [g.index, null])));
      break;
    case 'gpuLoad':
      if (!GPU_LOADS.includes(value)) throw new Error('gpuLoad: not one of the offered values');
      cfg.throttle = value; save();
      if (useNative) native.engine?.setThrottle(value);   // live, no restart
      break;
    case 'engine':
      if (!ENGINES.includes(value)) throw new Error('engine: unknown engine');
      cfg.engine = value; cfg.nativeFallback = false; cfg.nativeFallbackVersion = null; save();
      break;
    case 'gpuMode':
      if (value !== 'auto' && !ORDER.includes(value)) throw new Error('gpuMode: unknown GPU mode');
      cfg.gpu = value === 'auto' ? { profile: ORDER[0], tried: [], locked: false } : { profile: value, tried: [], locked: true };
      save();
      break;
    default: throw new Error(`unknown setting: ${key}`);
  }
  refresh();
  return { ...r, state: settingsState() };
}
// "Reset options to defaults" (Options tab): asks in a native dialog the page cannot fake, then sets every option in
// config.js resetPlan through changeSetting, so each one is validated and applied the way a click would. It keeps the
// payout address, claim key, benchmark and everything the page stores.
async function resetSettings() {
  const parent = win && !win.isDestroyed() ? win : undefined;
  const { response } = await dialog.showMessageBox(parent, {
    type: 'question', buttons: ['Cancel', 'Reset options'], defaultId: 0, cancelId: 0, title: 'BTC Puzzle Box: reset options',
    message: 'Reset the options to their defaults?',
    detail: 'Changed: start and login behaviour, keep awake, battery, temperature limit, search hours, Smooth mode, GPU load, engine and GPU mode.\n\n' +
      'Kept: your payout address, the claim key and its copies, found keys, claims in progress, the benchmark, the search record and achievements.',
  });
  if (response !== 1) return { cancelled: true, failed: [], state: settingsState() };
  const failed = [];
  for (const [key, value] of resetPlan()) {
    try { const r = await changeSetting(key, value); if (r && r.ok === false) failed.push(`${key}: ${r.reason || 'not changed'}`); }
    catch (e) { failed.push(`${key}: ${e.message}`); }
  }
  console.log(`[PuzzleBox] options reset to defaults${failed.length ? ` (${failed.length} not changed: ${failed.join('; ')})` : ''}`);
  return { cancelled: false, failed, state: settingsState() };
}
function openGpuDiagnostics() {
  new BrowserWindow({ width: 1000, height: 800, title: 'chrome://gpu',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } }).loadURL('chrome://gpu');
}
function startSettings() {
  const trusted = (e) => !!(e && e.senderFrame && String(e.senderFrame.url || '').startsWith(`${web.origin}/`));
  const handle = (ch, fn) => ipcMain.handle(ch, async (e, ...a) => { if (!trusted(e)) throw new Error('untrusted sender'); return fn(...a); });
  handle('settings:get', () => settingsState());
  handle('settings:set', (key, value) => changeSetting(String(key), value));
  handle('settings:reset', () => resetSettings());
  handle('app:open-data-folder', async () => { const err = await shell.openPath(app.getPath('userData')); if (err) throw new Error(err); return true; });
  handle('settings:bench-start', () => { bench.start(); return settingsState(); });
  handle('settings:bench-apply', () => { bench.apply(); return settingsState(); });
  handle('settings:bench-cancel', () => { bench.cancel(); return settingsState(); });
  handle('app:gpu-diagnostics', () => { if (useNative) throw new Error('GPU diagnostics is for the WebGPU engine'); openGpuDiagnostics(); return true; });
}

// ---------------------------------------------------------------- tray
const trayIcons = {};
const icon = (n) => (trayIcons[n] ??= nativeImage.createFromPath(asset(`tray-${n}.png`)));

function claimText() {
  if (!claims) return null;
  let list = [];
  try { list = claims.summary(); } catch { return null; }
  if (!list.length) return null;
  const c = list.find((x) => !x.sealedUnopened && !x.accepted);
  if (!c && list.some((x) => !x.sealedUnopened)) return "KEY FOUND: claim accepted, saving the key's file (retrying)";
  if (!c) return `KEY FOUND: sealed, ${sealWords().opener} could not open it (see the tray)`;
  return c.running ? 'KEY FOUND: claim being submitted…' : c.attempts ? `KEY FOUND: claim not accepted yet, retrying (${c.attempts})` : 'KEY FOUND: claim in progress';
}
function statusText() {
  const ct = claimText();
  if (ct) return ct;
  if (status.hit) return 'KEY FOUND: open the window';
  switch (status.phase) {
    case 'searching': return guardText() || `Searching${status.rate ? ` · ${formatRate(status.rate)}` : ''}`;
    case 'checking': return 'Checking GPU…';
    case 'ready': return 'Ready: press Start in the window';
    case 'stopped': return 'Stopped';
    case 'error': return `Error: ${status.error || 'see window'}`;
    default: return 'Starting…';
  }
}

function refresh() {
  if (!tray) return;
  const searching = status.phase === 'searching';
  let claimsNow = [];   // read once per refresh: reading a record can open a sealed key
  try { claimsNow = claims ? claims.active() : []; } catch { claimsNow = []; }
  const claimOpen = claimsNow.some((r) => !r.sealedUnopened);
  const claimBusy = claimsNow.some((r) => !r.sealedUnopened && !r.accepted);   // an accepted one only waits for its key's file
  const signedClaims = claimsNow.filter((r) => r.state === 'signed' && r.signed);
  tray.setImage(icon(claimOpen || status.hit || (status.claim && status.claim.level === 'critical') ? 'alert' : searching ? 'running' : status.phase === 'error' ? 'alert' : status.phase === 'ready' ? 'ready' : 'idle'));
  tray.setToolTip(`BTC Puzzle Box: ${statusText()}`);
  const visible = !!win && win.isVisible();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: visible ? 'Hide to tray' : 'Show BTC Puzzle Box', click: () => (visible ? win.hide() : showWindow()) },
    { type: 'separator' },
    { label: statusText(), enabled: false },
    ...(claimBusy ? [{ label: 'Stop retrying the prize claim…', click: giveUpClaims }] : []),
    ...(claimFiles ? signedClaims : []).map((r) => ({ label: `Save claim file (puzzle #${r.puzzle})…`, click: () => saveClaimFile(r.id).catch((e) => dialog.showErrorBox('BTC Puzzle Box: claim file', e.message)) })),
    ...(status.claim && status.claim.level !== 'info' ? [{ label: `Claim: ${status.claim.msg.slice(0, 70)}`, enabled: false }] : []),
    ...(status.gpu ? [{ label: `GPU: ${status.gpu.slice(0, 60)}`, enabled: false }] : []),
    ...(fallbackNow && nativeBin ? [{ label: 'Native engine failed earlier: try it again', click: () => { cfg.nativeFallback = false; cfg.nativeFallbackVersion = null; save(); relaunch(); } }] : []),
    { label: `Engine: ${useNative ? `native (${[cudaBin && 'CUDA', vulkanBin && 'Vulkan', cpuBin && 'CPU'].filter(Boolean).join(' + ')})` : 'WebGPU (browser)'}`, enabled: false },
    ...(hasFoundKeys() ? [{ label: 'Show found key…', click: () => showFoundKeys().catch((e) => dialog.showErrorBox('BTC Puzzle Box: found key', e.message)) }] : []),
    ...(logFile ? [{ label: 'Open log folder', click: () => shell.openPath(logFile.dir) },
                   { label: 'Save a copy of the log…', click: () => saveLogCopy().catch((e) => dialog.showErrorBox('BTC Puzzle Box: log copy', e.message)) }] : []),
    { label: 'Open data folder', click: () => shell.openPath(app.getPath('userData')) },
    { label: 'Vanity address search…', click: () => showVanityTab() },
    { label: drillRunning ? 'Claim drill: running…' : 'Run claim drill (offline check of the claim)', enabled: !drillRunning, click: () => startClaimDrill('tray') },
    { label: claimKey ? `Claim key: ${claimKey.npub.slice(0, 12)}…${claimKey.npub.slice(-6)}${backupState(claimKey.file, keyIo()) ? ' (copy saved)' : ' (NO COPY SAVED YET)'}` : 'Claim key: none (no backup copy)', enabled: false },
    ...(claimKey ? [{ label: 'Save a copy of the claim key…', click: () => saveClaimKeyCopy().catch((e) => dialog.showErrorBox('BTC Puzzle Box: claim key copy', e.message)) },
                    { label: 'Restore a saved claim key…', click: () => restoreClaimKey().catch((e) => dialog.showErrorBox('BTC Puzzle Box: restore claim key', e.message)) },
                    { label: 'Check for backup copies (asks the claim relays)…', click: readClaimCopiesFromTray }] : []),
    ...(claimKey ? [{ label: 'Open claim key folder (back it up offline)', click: () => shell.openPath(path.dirname(claimKey.file)) }] : []),
    ...(cfg.lastDrill ? [{ label: `Last claim drill: ${cfg.lastDrill.ok ? 'passed' : 'FAILED'} ${String(cfg.lastDrill.summary).split(' ')[0]}, ${String(cfg.lastDrill.at).slice(0, 10)}`, enabled: false }] : []),
    { type: 'separator' },
    { label: 'Options…', click: () => showOptionsTab() },
    { type: 'separator' },
    { label: 'Quit BTC Puzzle Box', click: () => app.quit() },
  ]));

  // a claim in progress always keeps the computer awake, whatever the keep-awake setting
  const wantBlock = (searching && cfg.keepAwake && !batteryPause()) || claimBusy;   // paused on battery: the laptop may sleep
  if (wantBlock && blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
  else if (!wantBlock && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
}

// ---------------------------------------------------------------- lifecycle
app.on('second-instance', () => showWindow());
app.on('before-quit', (e) => {
  if (quitting) return;
  if (claims && claims.busy()) {
    const first = dialog.showMessageBoxSync({
      type: 'warning', buttons: ['Keep running', 'Quit anyway'], defaultId: 0, cancelId: 0,
      message: 'A prize claim is in progress.',
      detail: 'A key was found and its claim has not been accepted by a private pool yet. The app keeps trying while it runs.',
    });
    const second = first === 1 && dialog.showMessageBoxSync({
      type: 'warning', buttons: ['Go back', 'Really quit'], defaultId: 0, cancelId: 0,
      message: 'Really quit while the claim is not accepted?',
      detail: 'Nothing is submitted while the app is closed. The claim is saved and resumes the next time BTC Puzzle Box starts.',
    });
    if (second !== 1) { e.preventDefault(); showWindow(); return; }
    quitting = true; return;
  }
  if (status.hit && !dialog.showMessageBoxSync({
    type: 'warning', buttons: ['Keep running', 'Quit anyway'], defaultId: 0, cancelId: 0,
    message: 'A puzzle key was found in this session.',
    detail: 'Make sure you have saved the private key and the signed transaction before quitting.',
  })) { e.preventDefault(); showWindow(); return; }
  quitting = true;
});
app.on('window-all-closed', () => { /* keep running in the tray */ });
// Never leave the CUDA worker running (and the GPU busy) after the app is gone.
app.on('will-quit', (e) => {
  if (native.engine && !native.down) {
    e.preventDefault(); native.down = true;
    Promise.all([native.engine.shutdown(), bench.cancel('the app is quitting')]).finally(() => app.quit());
  }
});

app.whenReady().then(async () => {
  // safeStorage works only once the app is ready. Linux: a sealer only with a real login keyring; Windows: DPAPI.
  keySealer = makeSealer({ safeStorage, platform: process.platform });
  if (SHOW_FOUND_KEY) { showFoundKeyCli(); return; }
  migrateAutostart();
  // Desktop app: no analytics beacon, no permission prompts, no external navigation.
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['https://static.cloudflareinsights.com/*', 'https://cloudflareinsights.com/*'] },
    (_d, cb) => cb({ cancel: true }));
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));

  // this install's claim key (made on first start, never overwritten; yours is kept): the page gets its PUBLIC part only
  try {
    claimKeyMod = await import(pathToFileURL(path.join(unpackedDir(ROOT), 'scripts', 'claim-key.mjs')).href);
    // Its private part is sealed with the same sealer as found keys, checked by opening it again. Windows: file permissions
    // do not keep other programs out of the key file, so DPAPI seals it: only this Windows user on this computer can open
    // it (the same format as before, so a key sealed by an older version still opens). Linux with a login keyring seals
    // it too; without one it keeps the 0600 file.
    if (keySealer) claimKeyMod.setKeySealer(keySealer);
    claimKey = await claimKeyMod.ensureKey(path.join(app.getPath('userData'), 'claim-key'));
    console.log(`[PuzzleBox] claim key: ${claimKey.npub}${claimKey.created ? ' (new)' : ''}`);
    if (claimKey.damaged) notify('BTC Puzzle Box: the claim key file was damaged', `It was set aside as ${path.basename(claimKey.damaged)} and a new claim key was made. Save a copy of the new one.`, 'critical');
  } catch (e) { claimKey = null; console.error('[PuzzleBox] no claim key (the backup copy of a claim is off):', e.message); }
  // No saved copy of the claim key yet: remind once a day (the tray menu also says NO COPY SAVED YET)
  if (claimKey && !backupState(claimKey.file, keyIo()) && backupNagDue(cfg.backupNagAt)) {
    cfg.backupNagAt = new Date().toISOString(); save();
    notify('BTC Puzzle Box: save a copy of your claim key', 'Without it a prize claim cannot be recovered if this computer is lost. Tray menu > Save a copy of the claim key…');
  }
  const keySealed = () => { try { return !!(claimKey && claimKeyMod && claimKeyMod.isSealed(fs.readFileSync(claimKey.file, 'utf8'))); } catch { return false; } };
  const install = () => ({ version: app.getVersion(), claimNpub: claimKey ? claimKey.npub : null, claimKeyFile: claimKey ? claimKey.file : null, claimKeySealed: keySealed(), claimKeyStorage: keySealed() ? (process.platform === 'win32' ? 'windows' : 'keyring') : 'file', claimKeyCopy: claimKey ? backupState(claimKey.file, keyIo()) : null,
    appVersion: app.getVersion(), lastDrill: cfg.lastDrill ? { at: cfg.lastDrill.at, ok: !!cfg.lastDrill.ok, version: cfg.lastDrill.version || null } : null });
  try {
    web = await startServer({ root: WEB_ROOT, port: cfg.port, onLog: onLogLine, install });
  } catch {
    web = await startServer({ root: WEB_ROOT, port: 0, onLog: onLogLine, install });
  }
  if (cfg.port !== web.port) { cfg.port = web.port; save(); }
  console.log(`[PuzzleBox] app served at ${web.origin} (GPU profile: ${profile}${profileLocked ? ', locked' : ''})`);

  // does a sealed claim record hold this key? The page then keeps only its fingerprint, not the key (recoveredKeys)
  ipcMain.handle('app:claim-sealed', (e, priv) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    const hex = String(priv).replace(/^0x/i, '');
    if (!/^[0-9a-f]{1,64}$/i.test(hex) || !claimStore) return { sealed: false };
    const fp = claimStore.fingerprint(hex);
    const r = claimStore.active().find((x) => (x.privFp || (x.priv && claimStore.fingerprint(x.priv))) === fp);
    return r && (r.sealed || r.sealedUnopened) ? { sealed: true, privFp: fp, storage: sealWords().storage } : { sealed: false };
  });
  ipcMain.handle('app:claim-drill', (e) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    return startClaimDrill('page').then((r) => ({ ok: r.ok, summary: r.summary, failed: r.failed || [], dest: r.dest, at: r.at, error: r.error || null, reportFile: r.reportFile || null }));
  });
  ipcMain.handle('app:save-claim-key', async (e) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    const rec = await saveClaimKeyCopy();
    return rec ? { at: rec.at, savedTo: rec.savedTo } : null;
  });
  ipcMain.handle('app:restore-claim-key', async (e) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    return restoreClaimKey();
  });
  ipcMain.handle('app:read-claim-copies', async (e) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    const r = await readClaimCopies();
    return { ...r, summary: copiesSummary(r) };
  });
  ipcMain.handle('app:open-copies-report', (e, file) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    if (typeof file !== 'string' || path.dirname(path.resolve(file)) !== copiesDir()) throw new Error('not a backup copies report');
    return shell.openPath(file);
  });
  ipcMain.handle('app:open-drill-report', (e, file) => {
    if (!e || !e.senderFrame || !String(e.senderFrame.url || '').startsWith(`${web.origin}/`)) throw new Error('untrusted sender');
    const dir = path.join(app.getPath('userData'), 'claim-drills');
    if (typeof file !== 'string' || path.dirname(path.resolve(file)) !== dir) throw new Error('not a drill report');
    return shell.openPath(file);
  });
  startSettings(); // the Options tab, in every engine mode
  startExplorerNet();   // in every engine mode, before the page asks an explorer
  startClaims();   // in every engine mode, before the engine: a key found must have somewhere to go
  if (useNative) await startNativeEngine();   // before the window: the page asks the engine for its info at once
  if (engineCfg === 'native' && !nativeBin) notify('BTC Puzzle Box', 'Native engine binary not found (build it with: make -C native). Using WebGPU.');
  tray = new Tray(icon('idle'));
  createWindow();
  refresh();
  setInterval(syncPayout, 60000).unref();
});

app.on('child-process-gone', (_e, d) => {
  if (d.type === 'GPU') console.error('[PuzzleBox] GPU process gone:', d.reason);
});
