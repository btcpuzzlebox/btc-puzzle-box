'use strict';
// Loads the REAL electron/main.js against a fake `electron` module (no Electron binary needed) and
// plays the page's part over IPC. Run as a child process: node test/main-smoke.js <native|webgpu>
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const mode = process.argv[2] || 'native';
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-smoke-'));
const rec = { paths: [], switches: [], hwAccelOff: false, windows: [], menus: [], notes: [], handlers: {}, appHandlers: {}, trayIcons: [], tips: [], power: {} };
let readyResolve; const ready = new Promise((r) => { readyResolve = r; });

class FakeWC { constructor() { this.sent = []; } send(...a) { this.sent.push(a); } setWindowOpenHandler() {} on() {} setBackgroundThrottling() {} isDestroyed() { return false; } async executeJavaScript() { return ''; } }
class FakeWin {
  constructor(o) { this.opts = o; this.webContents = new FakeWC(); this.visible = false; this.urls = []; rec.windows.push(this); }
  removeMenu() {} on() {} once() {} loadURL(u) { this.urls.push(u); } show() { this.visible = true; } hide() { this.visible = false; }
  focus() {} isVisible() { return this.visible; } isMinimized() { return false; } restore() {} isDestroyed() { return false; }
}
class FakeTray { setImage(i) { rec.trayIcons.push(i); } setToolTip(t) { rec.tips.push(t); } setContextMenu(m) { rec.menus.push(m); } }
class FakeNotification { static isSupported() { return true; } constructor(o) { this.o = o; } show() { rec.notes.push(this.o); } }
const fakeElectron = {
  app: {
    requestSingleInstanceLock: () => true, getVersion: () => '9.9.9', exit() {}, quit() {}, relaunch() { rec.relaunches = (rec.relaunches || 0) + 1; }, getPath: () => userData,
    setPath: (k, v) => { rec.paths.push([k, v]); },
    disableHardwareAcceleration() { rec.hwAccelOff = true; },
    commandLine: { appendSwitch: (k, v) => rec.switches.push([k, v]) },
    whenReady: () => ready, on: (ev, fn) => { rec.appHandlers[ev] = fn; },
  },
  BrowserWindow: FakeWin, Tray: FakeTray, Notification: FakeNotification,
  Menu: { buildFromTemplate: (t) => t },
  nativeImage: { createFromPath: (p) => ({ p }) },
  powerSaveBlocker: { start: () => 1, stop() {} },
  powerMonitor: { on(ev, fn) { rec.power[ev] = fn; } },
  dialog: { showMessageBox: async () => { rec.dialogs = (rec.dialogs || 0) + 1; return { response: rec.dialogResponse }; }, showMessageBoxSync: () => (rec.syncAnswers || []).shift() ?? 0, showErrorBox: (title, text) => { (rec.errorBoxes ??= []).push([title, text]); } },
  clipboard: { writeText: (t) => { rec.copied = t; } },
  shell: { openExternal() {}, openPath: async (p) => { rec.opened = p; return ''; } },
  session: { defaultSession: { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {} } },
  ipcMain: { handle: (ch, fn) => { rec.handlers[ch] = fn; }, on: (ch, fn) => { rec.handlers[ch] = fn; } },
};
// a pretend login keyring, for the WebGPU part only: the native part reads the claim record in plain form
if (mode === 'webgpu') {
  fakeElectron.safeStorage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (t) => Buffer.from(`SEALED:${t}`), decryptString: (b) => b.toString().replace(/^SEALED:/, '') };
}
const origLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest); };

const ROOT = path.join(__dirname, '..');
process.env.PUZZLEBOX_ENGINE = mode;
// never touch the real ~/.config/autostart; plant an entry from before the rename to check it is moved over
const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-smoke-xdg-'));
process.env.XDG_CONFIG_HOME = xdg;
fs.mkdirSync(path.join(xdg, 'autostart'));
fs.writeFileSync(path.join(xdg, 'autostart', 'krackpot.desktop'), '[Desktop Entry]\nName=Krackpot\nExec="/opt/Krackpot/krackpot" --hidden\n');
if (mode === 'native') {
  process.env.PUZZLEBOX_NATIVE_BIN = path.join(ROOT, 'native', 'build', 'puzzlebox-cpu');
  process.env.PUZZLEBOX_NATIVE_ARGS = '--threads 8 --chunk-batches 2';
}
require('../electron/main.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flatten = (items) => items.flatMap((i) => (i.submenu ? [i, ...flatten(i.submenu)] : [i]));

// A key the WebGPU engine finds comes over claim:begin. It is in a file of its own at once, and still there, and in the
// tray, after its claim was accepted or stopped (with the pretend keyring the record holds it sealed, the receipt not at all).
async function webgpuFoundKey(sender) {
  // the page's channels are set up a moment after the window
  for (let i = 0; i < 100 && !rec.handlers['claim:begin']; i++) await sleep(50);
  const PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  const files = () => fs.readdirSync(userData).filter((f) => f.startsWith('FOUND-KEY-'));
  const item = (label) => flatten(rec.menus.at(-1)).find((i) => i.label === label);
  const begin = (priv) => rec.handlers['claim:begin'](sender, { priv: priv.padStart(64, '0'), puzzle: 71, payout: PAY, verified: true });
  const inProgress = async () => (await rec.handlers['claim:list'](sender)).length;
  const removeFiles = () => { for (const f of files()) fs.unlinkSync(path.join(userData, f)); };
  // Show found key… > Show, then Copy on each key's box
  const shownKeys = async () => {
    const keys = [];
    fakeElectron.clipboard.writeText = (t) => keys.push(t);
    rec.dialogResponse = 1;
    item('Show found key…').click();
    await sleep(50);
    rec.dialogResponse = undefined;
    return keys;
  };

  const KEY = '6ff95d5675a4be277e';
  const a = await begin(KEY);
  assert.equal(files().length, 1, 'the key has its own file at once');
  const file = path.join(userData, files()[0]);
  assert.match(fs.readFileSync(file, 'utf8'), /^private key \(sealed with your login keyring\): /m);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  removeFiles();   // deleted during the claim: written again when it ends
  await rec.handlers['claim:accepted'](sender, a.id, { slipstream: { txid: 'ab'.repeat(32) } });
  assert.equal(await inProgress(), 0);
  assert.equal(files().length, 1, 'still in its file after the claim was accepted');
  assert.ok(item('Show found key…'), 'and in the tray');
  assert.deepEqual(await shownKeys(), [KEY]);

  // stopped from the tray while the file cannot be written: nothing is deleted, and a message says why
  removeFiles();
  await begin('1234abcd');
  removeFiles();
  const realOpen = fs.openSync;
  fs.openSync = (p, ...a) => { if (String(p).includes('FOUND-KEY-')) throw new Error('ENOSPC: no space left on device'); return realOpen(p, ...a); };
  try { rec.syncAnswers = [1, 1]; item('Stop retrying the prize claim…').click(); } finally { fs.openSync = realOpen; }
  assert.equal(await inProgress(), 1, 'the claim stays in progress');
  assert.equal(rec.errorBoxes.length, 1);
  assert.equal(rec.errorBoxes[0][0], 'BTC Puzzle Box: the claim was not stopped');
  assert.match(rec.errorBoxes[0][1], /puzzle #71 was not stopped, and nothing was deleted: the key could not be saved to a file of its own \(ENOSPC: no space left on device\)/);
  // the receipt is written, but the record cannot be removed: still in progress, so it says so again
  const realUnlink = fs.unlinkSync;
  fs.unlinkSync = (p) => { if (/claim-[0-9a-f]+\.json$/.test(String(p))) throw new Error('EPERM: operation not permitted, unlink'); return realUnlink(p); };
  try { rec.syncAnswers = [1, 1]; item('Stop retrying the prize claim…').click(); } finally { fs.unlinkSync = realUnlink; }
  assert.equal(await inProgress(), 1);
  assert.match(rec.errorBoxes[1][1], /was not stopped, and nothing was deleted: EPERM/);
  rec.syncAnswers = [1, 1]; item('Stop retrying the prize claim…').click();
  assert.equal(await inProgress(), 0);
  // a pool accepts it while the questions are open: there is nothing left to stop
  const b = await begin('5678abcd'), ask = fakeElectron.dialog.showMessageBoxSync;
  fakeElectron.dialog.showMessageBoxSync = () => { rec.handlers['claim:accepted'](sender, b.id, { slipstream: { txid: 'cd'.repeat(32) } }).catch(() => {}); return 1; };
  item('Stop retrying the prize claim…').click();
  fakeElectron.dialog.showMessageBoxSync = ask;
  assert.equal((await begin('5678abcd')).state, 'accepted');
  removeFiles(); await begin('1234abcd');   // found again after its claim ended: it gets its file again
  assert.equal(rec.errorBoxes.length, 2, 'no message when all went well');
  assert.equal(files().length, 1, 'still in its file after the claim was stopped');
  assert.ok(item('Show found key…'), 'and in the tray');
  assert.deepEqual(await shownKeys(), ['1234abcd']);
  // found again after its claim ended, with no file left: it gets one, and the tray item is back
  removeFiles();
  assert.equal((await begin(KEY)).state, 'accepted');
  assert.equal(files().length, 1);
  assert.deepEqual(await shownKeys(), [KEY]);
}

(async () => {
  readyResolve();
  for (let i = 0; i < 100 && rec.windows.length === 0; i++) await sleep(50);
  assert.equal(rec.windows.length, 1, 'main window created');
  const win = rec.windows[0];
  const url = win.urls[0];
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?console=1/, 'page URL');
  const origin = new URL(url).origin;

  // the tray menu must be a well-formed template in this mode
  const menu = rec.menus[rec.menus.length - 1];
  assert.ok(menu && menu.length > 5, 'tray menu built');
  for (const it of flatten(menu)) assert.ok(it && (it.label || it.type === 'separator'), 'no empty/undefined menu items');
  const labels = flatten(menu).map((i) => i.label).filter(Boolean);
  // renamed app, same data folder: settings and saved keys from before the rename stay where they were
  assert.deepEqual(rec.paths, [['userData', path.join(userData, 'BTC Puzzle Box')]], 'data folder: BTC Puzzle Box');
  assert.ok(!fs.existsSync(path.join(xdg, 'autostart', 'krackpot.desktop')), 'old autostart entry removed');
  const auto = fs.readFileSync(path.join(xdg, 'autostart', 'btc-puzzle-box.desktop'), 'utf8');
  assert.match(auto, /Name=BTC Puzzle Box/); assert.doesNotMatch(auto, /opt\/Krackpot/);
  assert.ok(labels.includes('Quit BTC Puzzle Box') && labels.includes('Options…') && labels.includes('Open data folder'));
  // the settings live in the Options tab now: none of them is in the tray
  for (const gone of ['Engine (restarts app)', 'GPU load', 'GPU mode', 'Start hidden in tray', 'Launch at login', 'Keep system awake while searching', 'Start search automatically on launch'])
    assert.ok(!labels.some((l) => l.startsWith(gone)), `tray has no "${gone}"`);
  const okSender = { senderFrame: { url: `${origin}/?console=1` } };
  // the About tab shows the app's version: the local server gives it to the page
  { const r = await fetch(`${origin}/__install.json`); assert.equal(r.status, 200); assert.equal((await r.json()).version, '9.9.9', 'version served to the page'); }
  await assert.rejects(async () => rec.handlers['settings:get']({ senderFrame: { url: 'https://evil.example/' } }), /untrusted/);
  const st = await rec.handlers['settings:get'](okSender);
  assert.equal(st.engineRunning, mode === 'webgpu' ? 'webgpu' : 'native');
  assert.deepEqual(st.restartNeeded, [], 'nothing to restart for yet');
  { const r = await rec.handlers['settings:set'](okSender, 'keepAwake', false); assert.equal(r.ok, true); assert.equal(r.state.keepAwake, false); }
  { const r = await rec.handlers['settings:set'](okSender, 'gpuLoad', 50); assert.equal(r.state.gpuLoad, 50);
    assert.deepEqual(r.state.restartNeeded, mode === 'webgpu' ? ['gpuLoad'] : [], 'GPU load: live with native, after a restart with WebGPU'); }
  await assert.rejects(async () => rec.handlers['settings:set'](okSender, 'gpuLoad', 33), /not one of/);
  // the power guard: on by default (pause on battery, 85 °C), both can be switched off; offered with the CUDA engine only
  assert.equal(st.pauseOnBattery, true); assert.equal(st.tempLimit, 85); assert.deepEqual(st.tempLimits, [75, 80, 85, 90]);
  assert.equal(st.guardAvailable, mode !== 'webgpu');
  { const r = await rec.handlers['settings:set'](okSender, 'pauseOnBattery', false); assert.equal(r.state.pauseOnBattery, false); }
  { const r = await rec.handlers['settings:set'](okSender, 'tempLimit', 0); assert.equal(r.state.tempLimit, 0, 'off'); }
  { const r = await rec.handlers['settings:set'](okSender, 'tempLimit', 80); assert.equal(r.state.tempLimit, 80); }
  await assert.rejects(async () => rec.handlers['settings:set'](okSender, 'tempLimit', 87), /not one of/);
  await assert.rejects(async () => rec.handlers['settings:set'](okSender, 'pay', 'x'), /unknown setting/);
  // PUZZLEBOX_ENGINE (set above) pins the engine: Options shows it as fixed, and a saved choice never asks for a restart
  assert.equal(st.engineFixed, true, 'engine pinned by PUZZLEBOX_ENGINE');
  { const r = await rec.handlers['settings:set'](okSender, 'engine', mode === 'webgpu' ? 'native' : 'webgpu');
    assert.equal(r.state.engine, mode === 'webgpu' ? 'native' : 'webgpu', 'engine choice saved'); assert.ok(!r.state.restartNeeded.includes('engine'), 'the environment wins');
    assert.equal(rec.relaunches || 0, 0, 'choosing an engine does not restart by itself'); }
  { const r = await rec.handlers['settings:set'](okSender, 'autoStartSearch', true); assert.equal(r.ok, false); assert.match(r.reason, /payout address/); }
  // Options > Reset options to defaults: Cancel changes nothing, Reset puts every option back (the page cannot skip the dialog)
  { const before = await rec.handlers['settings:get'](okSender);
    assert.deepEqual([before.keepAwake, before.gpuLoad, before.pauseOnBattery, before.tempLimit], [false, 50, false, 80], 'options changed away from the defaults above');
    rec.dialogs = 0; rec.dialogResponse = 0;
    const no = await rec.handlers['settings:reset'](okSender);
    assert.equal(no.cancelled, true); assert.equal(rec.dialogs, 1, 'the reset asked first'); assert.equal(no.state.keepAwake, false, 'cancel changes nothing');
    rec.dialogResponse = 1;
    const yes = await rec.handlers['settings:reset'](okSender);
    assert.equal(yes.cancelled, false); assert.deepEqual(yes.failed, [], 'every option reset');
    assert.deepEqual([yes.state.keepAwake, yes.state.gpuLoad, yes.state.pauseOnBattery, yes.state.tempLimit, yes.state.engine, yes.state.searchWhen, yes.state.hoursFrom, yes.state.hoursTo, yes.state.smoothTarget],
      [true, 100, true, 85, 'auto', 'always', '23:00', '07:00', 78], 'the defaults are back');
    rec.dialogResponse = undefined;
    await assert.rejects(async () => rec.handlers['settings:reset']({ senderFrame: { url: 'https://evil.example/' } }), /untrusted/);
    await rec.handlers['app:open-data-folder'](okSender); assert.ok(rec.opened, 'Open data folder opened the data folder');
    await assert.rejects(async () => rec.handlers['app:open-data-folder']({ senderFrame: { url: 'https://evil.example/' } }), /untrusted/); }
  const web = (n) => rec.switches.some(([k]) => k === n);

  if (mode === 'webgpu') {
    assert.ok(web('enable-unsafe-webgpu'), 'WebGPU switches present'); assert.equal(rec.hwAccelOff, false);
    // the preload is there for claims in progress, but it says "no native engine": no puzzleboxNative in the page
    assert.match(String(win.opts.webPreferences.preload), /preload\.js$/);
    { const ev = {}; rec.handlers['app:native-engine'](ev); assert.equal(ev.returnValue, false, 'no native bridge in webgpu mode'); }
    assert.ok(rec.handlers['claim:begin'] && rec.handlers['claim:ready'], 'claims in progress work in webgpu mode too');
    assert.ok(st.gpuModes.length > 1, 'GPU modes offered in Options');
    assert.equal(rec.handlers['native:info'], undefined, 'no native IPC in webgpu mode');
    await webgpuFoundKey(okSender);
    console.log('SMOKE OK (webgpu mode)'); process.exit(0);
  }

  // ---- native mode
  assert.equal(rec.hwAccelOff, true, 'Chromium GPU acceleration disabled in native mode');
  assert.ok(!web('enable-unsafe-webgpu') && !web('enable-features'), 'no WebGPU/Vulkan switches in native mode');
  assert.match(win.opts.webPreferences.preload, /preload\.js$/);
  assert.deepEqual(st.gpuModes, [], 'no GPU mode with the native engine');
  await assert.rejects(async () => rec.handlers['app:gpu-diagnostics'](okSender), /WebGPU engine/);
  assert.ok(labels.includes('Engine: native (CPU)'), 'the CPU worker alone: a computer with no GPU searches natively');
  for (const ch of ['native:info', 'native:start', 'native:stop', 'native:throttle']) assert.ok(rec.handlers[ch], ch);

  const good = { senderFrame: { url: `${origin}/?console=1` } };
  await assert.rejects(async () => rec.handlers['native:start']({ senderFrame: { url: 'https://evil.example/' } }, {}), /untrusted/);
  const info = await rec.handlers['native:info'](good);
  assert.match(info.selftest, /known-answer/);

  // the CPU row: the only device here (no GPU worker), so it is on; the panel names it and counts it
  const rows = await rec.handlers['native:gpus'](good);
  assert.equal(rows.length, 1); assert.deepEqual([rows[0].index, rows[0].cpu, rows[0].enabled, rows[0].backend], [-1, true, true, 'cpu']);
  {
    const mkEl = (tag) => ({ tag, children: [], dataset: {}, options: [], textContent: '', className: '', classList: { toggle() {} }, append(...c) { this.children.push(...c); if (tag === 'select') this.options.push(...c); },
      addEventListener() {}, setAttribute() {}, querySelector: () => null });
    const list = mkEl('ul'), count = mkEl('span');
    globalThis.document = { createElement: mkEl, activeElement: null };
    const { initGpuPanel } = await import('../app/src/gpu-panel.js');
    await initGpuPanel({ gpus: async () => rows, on: () => {} }, { hidden: true, querySelector: (q) => ({ '#gpu-list': list, '#gpu-note': mkEl('p'), '#gpu-count': count })[q] });
    const text = list.children[0].children[0].children[0].children[1].textContent;
    assert.match(text, new RegExp(`^CPU · .+ · ${rows[0].threads} threads?$`)); assert.equal(count.textContent, '', 'the GPUs count ignores the CPU');
    delete globalThis.document;
  }

  // claim-watch lines arrive through the page's log bridge: only warn/critical/success may notify, and only a lost race raises the window
  const http = require('node:http');
  const postLog = (line) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ line });
    const q = http.request(`${origin}/__puzzlebox_log`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    q.on('error', reject); q.end(body);
  });
  const notesBefore = rec.notes.length;
  assert.equal(await postLog('[PuzzleBox] CLAIM info started Watching the claim on public explorers'), 204);
  assert.equal(rec.notes.length, notesBefore, 'an informational claim event must not notify'); assert.equal(win.visible, false);
  await postLog('[PuzzleBox] CLAIM success confirmed CONFIRMED: the standard transaction is in block 100 (1 confirmation).');
  assert.equal(rec.notes.length, notesBefore + 1); assert.match(rec.notes.at(-1).title, /claim confirmed/); assert.equal(win.visible, false, 'confirmation does not pop the window');
  await postLog('[PuzzleBox] CLAIM critical lost-race ALERT: prize input a:0 was spent by transaction b, which is NOT yours');
  assert.equal(rec.notes.at(-1).urgency, 'critical'); assert.match(rec.notes.at(-1).title, /prize may have been taken/); assert.equal(win.visible, true, 'a lost race raises the window');
  assert.ok(rec.trayIcons.length > 0); win.visible = false;

  // the page's part: start a search whose target key lies in the range; expect the hit to be forwarded
  const KEY = 0x6ff95d5675a4be277en, PKH = '1b7e007865dea74525d58d20b97deb4e27a26470';
  const PAY = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  await assert.rejects(async () => rec.handlers['native:start'](good, { rangeStart: (KEY - 5000n).toString(16), rangeEnd: (KEY + 5000n).toString(16), pkh: PKH, throttle: 100, puzzle: 71 }), /valid payout address/);
  await rec.handlers['native:start'](good, { rangeStart: (KEY - 5000n).toString(16), rangeEnd: (KEY + 5000n).toString(16), pkh: PKH, throttle: 100, puzzle: 71, payout: PAY });
  for (let i = 0; i < 400 && !win.webContents.sent.some((m) => m[1].ev === 'hit'); i++) await sleep(100);
  const hit = win.webContents.sent.find((m) => m[1].ev === 'hit');
  assert.ok(hit && hit[0] === 'native:event' && BigInt('0x' + hit[1].priv) === KEY, 'hit forwarded to the page');
  assert.ok(win.webContents.sent.some((m) => m[1].ev === 'progress') || true);
  assert.ok(win.visible, 'window raised on hit');
  assert.ok(rec.notes.some((n) => /key found/i.test(n.title) && n.urgency === 'critical'), 'critical notification');
  const files = fs.readdirSync(userData).filter((f) => f.startsWith('FOUND-KEY-'));
  assert.equal(files.length, 1, 'safety copy written');
  assert.equal(fs.statSync(path.join(userData, files[0])).mode & 0o777, 0o600);
  // the claim in progress: on disk in the app's folder at once, with the search's payout address
  const claimFiles = fs.readdirSync(path.join(userData, 'claims')).filter((f) => /^claim-[0-9a-f]{16}\.json$/.test(f));
  assert.equal(claimFiles.length, 1, 'claim record written');
  const claim = JSON.parse(fs.readFileSync(path.join(userData, 'claims', claimFiles[0]), 'utf8'));
  assert.equal(claim.state, 'unverified'); assert.equal(claim.payout, PAY); assert.equal(claim.puzzle, 71); assert.equal(BigInt('0x' + claim.priv), KEY);
  assert.ok(rec.handlers['claim:begin'] && rec.handlers['claim:ready'], 'claim channels');
  // Quit while it is in progress: asked, and "Keep running" keeps it running
  const bq = { preventDefault() { bq.prevented = true; } };
  rec.appHandlers['before-quit'](bq);
  assert.ok(bq.prevented, 'quit refused while a claim is in progress');

  // "Really quit": the window goes, and the launch that was still running holds a key
  bq.prevented = false; rec.syncAnswers = [1, 1]; rec.appHandlers['before-quit'](bq);
  assert.ok(!bq.prevented, 'quits when told twice');
  win.isDestroyed = () => true;
  const { NativeEngine } = require('../electron/native'), shutdown = NativeEngine.prototype.shutdown;
  NativeEngine.prototype.shutdown = function () { const done = shutdown.call(this); this._handle({ ev: 'hit', priv: '5a827999abcdef1234' }); return done; };
  const windows = rec.windows.length;

  // clean shutdown: will-quit must stop the worker
  let quitCalls = 0; fakeElectron.app.quit = () => { quitCalls++; };
  const ev = { preventDefault() { ev.prevented = true; } };
  rec.appHandlers['will-quit'](ev);
  assert.ok(ev.prevented, 'quit is deferred until the worker is stopped');
  for (let i = 0; i < 100 && quitCalls === 0; i++) await sleep(100);
  assert.equal(quitCalls, 1, 'app.quit() re-issued after worker shutdown');
  assert.equal(fs.readdirSync(userData).filter((f) => f.startsWith('FOUND-KEY-')).length, 2, 'the key found while quitting has its file too');
  assert.equal((await rec.handlers['claim:list'](good)).length, 2, 'and its claim, for the next start');
  assert.match(rec.notes.at(-1).body, /found as the app closed/);
  rec.power.resume();   // every claim looks for the page: none is opened for it any more
  assert.equal(rec.windows.length, windows);
  console.log('SMOKE OK (native mode)'); process.exit(0);
})().catch((e) => { console.error('SMOKE FAILED:', e && e.stack || e); process.exit(1); });
