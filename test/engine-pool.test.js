'use strict';
// electron/engine-pool.js: several GPUs behind one engine interface. Fake engines stand in for the CUDA workers here;
// the last test runs the pool against two REAL CPU workers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ENGINE_TOO_OLD } = require('../electron/native');
const { EnginePool, listDevices, discoverDevices, readGpuSensors, readHwmonSensors, parseAdlOutput, readAdlSensors, mergeSensors, pciKey } = require('../electron/engine-pool');

class FakeEngine extends EventEmitter {
  // old: a worker built before pattern searches; late: ready only when the test calls becomeReady()
  constructor(dev, { fail = false, old = false, late = false } = {}) { super(); this.dev = dev; this.calls = []; this.fail = fail; this.old = old; this.late = late; this.duty = null; }
  start() {
    const info = { ev: 'ready', gpu: this.dev.name, selftest: 'ok', engine: 'cuda', closest: true, ...(this.old ? {} : { patterns: true }) };
    if (this.fail) return new Promise(() => {});
    return this.late ? new Promise((res) => { this.becomeReady = () => res(info); }) : Promise.resolve(info);
  }
  startSearch(p) { this.calls.push(['start', p]); this.duty = p.throttle; }
  startVanity(plan, duty) { this.calls.push(['vanity', plan.want]); this.duty = duty; }
  startKangaroo(k, duty) { this.calls.push(['kangaroo']); this.kind = 'kangaroo'; this.duty = duty; }
  pause() { if (this.kind !== 'kangaroo') return false; this.calls.push(['pause']); return true; }
  resume() { this.calls.push(['resume']); }
  stopSearch() { this.calls.push(['stop']); }
  setThrottle(n) { this.calls.push(['throttle', n]); this.duty = n; }
  shutdown() { return Promise.resolve(); }
  say(m, kind) { this.emit('event', m, kind); }
}
const DEVS = [{ index: 0, name: 'GPU A', pci: '00000000:01:00.0' }, { index: 1, name: 'GPU B', pci: '00000000:02:00.0' }, { index: 2, name: 'GPU C', pci: '00000000:03:00.0' }];
const P = { rangeStart: '400000000000000000', rangeEnd: '7fffffffffffffffff', pkh: 'f6f5431d25bbf7b12e8add9af5e3475c44a0a5b8' };
const VAN = { mode: 1, windows: [{ lo: '0'.repeat(40), hi: 'f'.repeat(40) }], residues: [], sufMod: '0', want: 1 };
const tick = () => new Promise((r) => setImmediate(r));
const mk = (opts = {}) => {
  const engines = [];
  const pool = new EnginePool({ devices: opts.devices || DEVS, settings: opts.settings || {}, statsEveryMs: 0, log: () => {},
    onSettings: opts.onSettings, makeEngine: (d) => { const e = new FakeEngine(d, (opts.fail || {})[d.index]); engines[d.index] = e; return e; } });
  const events = []; pool.on('event', (m, k) => events.push({ m, k }));
  return { pool, engines, events, last: (ev) => [...events].reverse().find((e) => e.m.ev === ev) };
};
const starts = (e) => e.calls.filter((c) => c[0] === 'start').length;

test('every enabled GPU searches; progress is summed, and a worker restart is neither lost nor double counted', async () => {
  const { pool, engines, events } = mk();
  const first = await pool.start(); await tick();
  assert.ok(first.gpu, 'ready as soon as the first GPU is (the page is not held up by a slow one)');
  assert.match((await pool.whenReady()).gpu, /3 GPUs: GPU A, GPU B, GPU C/, 'and describes every GPU once they are up');
  pool.startSearch(P);
  assert.deepEqual(engines.map(starts), [1, 1, 1]);
  engines[0].say({ ev: 'progress', total: '1000', rate: 100 });
  engines[1].say({ ev: 'progress', total: '500', rate: 50 });
  engines[1].say({ ev: 'progress', total: '800', rate: 60 });
  engines[1].say({ ev: 'progress', total: '200', rate: 60 });      // worker 1 restarted: counts from 0 again
  const p = events.filter((e) => e.m.ev === 'progress').map((e) => e.m);
  assert.deepEqual(p.map((m) => m.total), ['1000', '1500', '1800', '2000']);
  assert.equal(p.at(-1).rate, 160, 'speeds of the running GPUs add up');
  const g = pool.gpuList();
  assert.deepEqual(g.map((x) => x.total), ['1000', '1000', '0']);
});

test('quitting: a key from the launch that was still running is passed on, and nothing else', async () => {
  const { pool, engines, events } = mk(); await pool.start(); await tick(); pool.startSearch(P);
  engines[1].shutdown = async () => {
    engines[1].say({ ev: 'progress', total: '5', rate: 1 }, 'puzzle');
    engines[1].say({ ev: 'hit', priv: 'abc' }, 'puzzle'); engines[1].say({ ev: 'stopped', reason: 'hit' }, 'puzzle');
  };
  events.length = 0;
  await pool.shutdown();
  assert.deepEqual(events, [{ m: { ev: 'hit', priv: 'abc', gpu: 1 }, k: 'puzzle' }]);
});

test('a closest call and the chunk layout of every GPU reach the page; the pool says closest when a GPU does', async () => {
  const { pool, engines, events } = mk(); await pool.start(); pool.startSearch(P);
  engines[1].say({ ev: 'progress', total: '10', rate: 5, chunk: 'ab', span: '4112', threads: 16, cdone: '513' });
  engines[0].say({ ev: 'cc', priv: 'abc', bits: 41 });
  assert.equal(pool.info.closest, true);
  const prog = events.find((e) => e.m.ev === 'progress').m;
  assert.equal(prog.threads, 16); assert.equal(prog.cdone, '513'); assert.equal(prog.gpu, 1);
  const cc = events.find((e) => e.m.ev === 'cc').m;
  assert.deepEqual([cc.priv, cc.bits, cc.gpu], ['abc', 41, 0]);
});

test('the first hit stops every other GPU and is reported once', async () => {
  const { pool, engines, events } = mk();
  await pool.start(); await tick();
  pool.startSearch(P);
  engines[2].say({ ev: 'hit', priv: 'abc' });
  assert.equal(events.filter((e) => e.m.ev === 'hit').length, 1);
  assert.equal(events.find((e) => e.m.ev === 'hit').m.gpu, 2);
  assert.deepEqual(engines.map((e) => e.calls.filter((c) => c[0] === 'stop').length), [1, 1, 0]);
  assert.equal(pool.kind, null);
});

test('Stop waits for every GPU, then reports one stopped event', async () => {
  const { pool, engines, events } = mk();
  await pool.start(); await tick();
  pool.startSearch(P); pool.stopSearch();
  engines[0].say({ ev: 'stopped', reason: 'stop' });
  engines[1].say({ ev: 'stopped', reason: 'stop' });
  assert.equal(events.filter((e) => e.m.ev === 'stopped').length, 0, 'not before the last GPU');
  engines[2].say({ ev: 'stopped', reason: 'stop' });
  const st = events.filter((e) => e.m.ev === 'stopped');
  assert.equal(st.length, 1); assert.equal(st[0].m.reason, 'stop'); assert.equal(pool.kind, null);
});

test('one GPU failing for good is taken out; the others go on; all failing is permanent', async () => {
  const { pool, engines, events } = mk();
  await pool.start(); await tick();
  pool.startSearch(P);
  engines[1].say({ ev: 'fatal', msg: 'self-test failed', permanent: true });
  assert.match(events.at(-1).m.msg, /GPU 1 \(GPU B\) stopped working.*other GPUs carry on/);
  assert.equal(pool.gpuList()[1].state, 'failed');
  engines[0].say({ ev: 'fatal', msg: 'driver gone', permanent: true });
  engines[2].say({ ev: 'fatal', msg: 'driver gone', permanent: true });
  const f = events.filter((e) => e.m.ev === 'fatal' && e.m.permanent);
  assert.equal(f.length, 1); assert.match(f[0].m.msg, /every GPU failed/);
});

test('GPUs can be switched off and on mid-search; at least one always stays on; settings are saved', async () => {
  const saved = [];
  const { pool, engines } = mk({ onSettings: (s) => saved.push(s) });
  await pool.start(); await tick();
  pool.startSearch(P);
  pool.configure(1, { enabled: false });
  assert.equal(engines[1].calls.at(-1)[0], 'stop');
  assert.equal(pool.gpuList()[1].state, 'disabled');
  pool.configure(1, { enabled: true });
  assert.equal(starts(engines[1]), 2, 'rejoins the running search');
  pool.configure(0, { enabled: false }); pool.configure(1, { enabled: false });
  assert.throws(() => pool.configure(2, { enabled: false }), /at least one GPU/i);
  assert.deepEqual(saved.at(-1), { 0: { enabled: false }, 1: { enabled: false }, 2: { enabled: true } });
});

test('power guard holds: a held GPU stops and rejoins when the hold lifts; nothing is saved; the search goes on', async () => {
  const saved = [];
  const { pool, engines, last } = mk({ onSettings: (s) => saved.push(s) });
  await pool.start(); await tick();
  pool.startSearch(P);
  assert.equal(pool.setHolds({ 1: 'heat' }), true);
  assert.equal(engines[1].calls.at(-1)[0], 'stop', 'the hot GPU stops');
  assert.equal(pool.gpuList()[1].hold, 'heat'); assert.equal(pool.gpuList()[1].enabled, true, 'still on: a hold is not a setting');
  assert.deepEqual(saved, [], 'nothing saved');
  engines[0].say({ ev: 'progress', total: '100', rate: 10 });
  engines[1].say({ ev: 'progress', total: '999', rate: 99 });   // late progress from the held GPU does not count
  assert.equal(last('progress').m.total, '100');
  assert.equal(pool.setHolds({ 1: 'heat' }), false, 'the same hold again changes nothing');
  pool.setHolds({ 1: null });
  assert.equal(starts(engines[1]), 2, 'cooled down: rejoins the running search');
  assert.equal(pool.gpuList()[1].hold, null);
});

test('the When to search holds (outside hours, computer in use) stop a GPU like the others; an unknown reason is no hold', async () => {
  const { pool, engines } = mk();
  await pool.start(); await tick();
  pool.startSearch(P);
  assert.equal(pool.setHolds({ 0: 'hours', 1: 'active' }), true);
  assert.deepEqual(pool.gpuList().slice(0, 2).map((g) => g.hold), ['hours', 'active']);
  assert.equal(engines[0].calls.at(-1)[0], 'stop');
  pool.setHolds({ 0: 'nap' });
  assert.equal(pool.gpuList()[0].hold, null, 'not a known reason');
});

test('every GPU held (on battery): the search waits; Stop ends it at once; a new search starts nowhere until the hold lifts', async () => {
  const { pool, engines, last } = mk();
  await pool.start(); await tick();
  pool.startSearch(P);
  pool.setHolds({ 0: 'battery', 1: 'battery', 2: 'battery' });
  assert.ok(engines.every((e) => e.calls.at(-1)[0] === 'stop'));
  pool.stopSearch();
  assert.equal(last('stopped').m.reason, 'stop', 'Stop is answered at once, not after a timeout');
  pool.startSearch(P);
  assert.deepEqual(engines.map(starts), [1, 1, 1], 'held: not started');
  pool.setHolds({ 0: null, 1: null, 2: null });
  assert.deepEqual(engines.map(starts), [2, 2, 2], 'back on the charger: every GPU starts');
});

test('a held GPU that becomes ready or is switched on does not start until its hold lifts', async () => {
  const { pool, engines } = mk({ settings: { 1: { enabled: false } } });
  await pool.start(); await tick();
  pool.startSearch(P);
  pool.setHolds({ 1: 'heat' });
  pool.configure(1, { enabled: true }); await tick();
  assert.equal(starts(engines[1]), 0, 'ready, but held');
  pool.setHolds({ 1: null });
  assert.equal(starts(engines[1]), 1);
});

test('a GPU switched off in the settings is not started; switching it on starts its worker', async () => {
  const { pool, engines } = mk({ settings: { 1: { enabled: false } } });
  await pool.start(); await tick();
  assert.equal(engines[1], undefined, 'no worker for a disabled GPU');
  pool.startSearch(P);
  pool.configure(1, { enabled: true }); await tick();
  assert.equal(starts(engines[1]), 1, 'started and joined the search once ready');
});

test('duty: per GPU, or following the global throttle', async () => {
  const { pool, engines } = mk({ settings: { 2: { duty: 40 } } });
  await pool.start(); await tick();
  pool.setThrottle(70);
  pool.startSearch(P);
  assert.deepEqual(engines.map((e) => e.duty), [70, 70, 40]);
  pool.configure(0, { duty: 25 });
  pool.setThrottle(90);
  assert.deepEqual(engines.map((e) => e.duty), [25, 90, 40]);
  pool.configure(0, { duty: null });   // back to following the global throttle
  assert.equal(engines[0].duty, 90);
  // every row carries the default GPU load, so a GPU with its own load can still show it ("Default (90%)")
  assert.deepEqual(pool.gpuList().map((g) => [g.duty, g.dutyOwn, g.defaultDuty]), [[90, false, 90], [90, false, 90], [40, true, 90]]);
  assert.throws(() => pool.configure(0, { duty: 0 }), /1\.\.100/);
});

test('vanity: all GPUs search, exactly `want` keys are reported, then everything stops once', async () => {
  const { pool, engines, events } = mk();
  await pool.start(); await tick();
  const plan = { mode: 2, windows: [], residues: ['5'], sufMod: '3364', want: 2 };
  pool.startVanity(plan, 100);
  assert.deepEqual(engines.map((e) => e.calls.filter((c) => c[0] === 'vanity').length), [1, 1, 1]);
  engines[0].say({ ev: 'vhit', priv: 'a', addr: 'x' }, 'vanity');
  engines[1].say({ ev: 'vhit', priv: 'b', addr: 'y' }, 'vanity');
  engines[2].say({ ev: 'vhit', priv: 'c', addr: 'z' }, 'vanity');   // same instant on a third GPU: dropped
  assert.deepEqual(events.filter((e) => e.m.ev === 'vhit').map((e) => e.m.priv), ['a', 'b']);
  for (const e of engines) e.say({ ev: 'stopped', kind: 'vanity', reason: 'stop' }, 'vanity');
  const st = events.filter((e) => e.m.ev === 'stopped');
  assert.equal(st.length, 1); assert.equal(st[0].m.reason, 'done'); assert.equal(st[0].m.kind, 'vanity'); assert.equal(st[0].k, 'vanity');
  assert.throws(() => pool.startVanity({ mode: 9 }), /invalid vanity parameters/);
  assert.throws(() => pool.startSearch({ ...P, pkh: 'zz' }), /invalid/);
});

// a pattern search and a GPU engine older than the app
const DFA = { mode: 'dfa', want: 1, dfa: { atype: 0, cut: 0, rep: 1, nstate: 2, nsym: 2, start: 0, accept: '01', cls: '-', next: '01010101' } };
const vanityCalls = (e) => e.calls.filter((c) => c[0] === 'vanity').length;

test('a pattern search on old GPU engines is refused at Start, and the puzzle search is not blocked', async () => {
  const { pool, engines } = mk({ fail: { 0: { old: true }, 1: { old: true }, 2: { old: true } } });
  await pool.start(); await tick();
  assert.throws(() => pool.startVanity(DFA, 100), { message: ENGINE_TOO_OLD });
  assert.equal(pool.kind, null);
  assert.deepEqual(engines.map(vanityCalls), [0, 0, 0]);
  assert.doesNotThrow(() => pool.startSearch(P));
});

test('a starts / ends with search runs on old GPU engines as before', async () => {
  const { pool, engines } = mk({ fail: { 0: { old: true }, 1: { old: true }, 2: { old: true } } });
  await pool.start(); await tick();
  pool.startVanity(VAN, 100);
  assert.deepEqual(engines.map(vanityCalls), [1, 1, 1]);
});

test('a pattern search runs on the new GPU engines only', async () => {
  const { pool, engines, events } = mk({ devices: DEVS.slice(0, 2), fail: { 0: { old: true } } });
  await pool.start(); await tick();
  pool.startVanity(DFA, 100);
  assert.deepEqual(engines.map(vanityCalls), [0, 1]);
  assert.equal(pool.kind, 'vanity');
  assert.equal(events.filter((e) => e.m.ev === 'stopped').length, 0);
});

test('a GPU still starting may run the pattern search; when it turns out old too, the search ends as refused', async () => {
  const { pool, engines, events } = mk({ devices: DEVS.slice(0, 2), fail: { 0: { old: true }, 1: { old: true, late: true } } });
  await pool.start(); await tick();
  pool.startVanity(DFA, 100);
  assert.equal(pool.kind, 'vanity');
  engines[1].becomeReady(); await tick();
  assert.deepEqual(engines.map(vanityCalls), [0, 0]);
  const st = events.filter((e) => e.m.ev === 'stopped');
  assert.equal(st.length, 1); assert.equal(st[0].k, 'vanity');
  assert.deepEqual(st[0].m, { ev: 'stopped', kind: 'vanity', reason: 'refused', found: 0, msg: ENGINE_TOO_OLD });
  assert.equal(pool.kind, null);
});

test('a GPU whose engine refuses the search ends it with the reason and the message', async () => {
  const { pool, engines, events } = mk({ devices: DEVS.slice(0, 1) });
  await pool.start(); await tick();
  pool.startVanity(DFA, 100);
  engines[0].say({ ev: 'stopped', kind: 'vanity', reason: 'refused', found: 0, msg: ENGINE_TOO_OLD }, 'vanity');
  const st = events.filter((e) => e.m.ev === 'stopped');
  assert.equal(st.length, 1); assert.equal(st[0].k, 'vanity');
  assert.deepEqual([st[0].m.kind, st[0].m.reason, st[0].m.msg], ['vanity', 'refused', ENGINE_TOO_OLD]);
  assert.equal(pool.kind, null);
});

test('a puzzle search and a vanity search never run at the same time', async () => {
  const { pool } = mk();
  await pool.start(); await tick();
  pool.startSearch(P);
  assert.throws(() => pool.startVanity({ mode: 2, windows: [], residues: ['5'], sufMod: '3364', want: 1 }), /puzzle search is running/);
});

test('sensors from nvidia-smi are matched to GPUs by PCI bus id', async () => {
  const fake = (bin, args, o, cb) => (args[0].includes('power.draw') ? cb(null, '00000000:02:00.0, 71, 98, 54.20\n00000000:01:00.0, 40, 3, [N/A]\n') : cb(new Error('unsupported')));
  const s = await readGpuSensors({ execFileFn: fake });
  assert.deepEqual(s['00000000:02:00.0'], { tempC: 71, utilPct: 98, powerW: 54.2 });
  assert.equal(s['00000000:01:00.0'].powerW, null);
  const { pool } = mk(); await pool.start(); await tick();
  pool.setSensors(s);
  assert.equal(pool.gpuList()[1].sensors.tempC, 71);
  assert.deepEqual(await readGpuSensors({ execFileFn: (b, a, o, cb) => cb(new Error('no nvidia-smi')) }), {});
});

test('device listing: parses the worker, falls back to one GPU on any failure', async () => {
  const ok = (bin, args, o, cb) => cb(null, '{"ev":"devices","devices":[{"index":0,"name":"A","memMB":8000,"pci":"x"},{"index":1,"name":"B","memMB":8000,"pci":"y"}]}\n');
  assert.deepEqual((await listDevices('w', { execFileFn: ok })).map((d) => d.name), ['A', 'B']);
  for (const bad of [(b, a, o, cb) => cb(new Error('boom'), ''), (b, a, o, cb) => cb(null, 'garbage'), (b, a, o, cb) => cb(null, '{"ev":"devices","devices":[]}'), () => { throw new Error('spawn'); }]) {
    assert.deepEqual((await listDevices('w', { execFileFn: bad })).map((d) => d.index), [0]);
  }
});

test('device listing, strict: a worker that finds no GPU reports none', async () => {
  for (const bad of [(b, a, o, cb) => cb(new Error('boom'), ''), (b, a, o, cb) => cb(null, '{"ev":"devices","devices":[]}')]) {
    assert.deepEqual(await listDevices('w', { execFileFn: bad, strict: true }), []);
  }
});

// discoverDevices: CUDA first, Vulkan adds the GPUs CUDA does not have
const lists = (byBin) => async (bin) => byBin[bin] || [];
const RTX = { index: 0, name: 'RTX 4050', memMB: 6000, pci: '00000000:01:00.0', integrated: false, vendor: '' };
const VK = [{ index: 0, name: 'Radeon 780M', memMB: 2048, pci: '', integrated: true, vendor: '1002' },
  { index: 1, name: 'RTX 4050 (Vulkan)', memMB: 6000, pci: '', integrated: false, vendor: '10de' }];
test('discovery: NVIDIA stays on CUDA, an AMD iGPU joins through Vulkan, switched off beside a discrete GPU', async () => {
  const d = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({ cuda: [RTX], vk: VK }) });
  assert.deepEqual(d.map((x) => [x.index, x.name, x.backend, x.bin, x.device]), [[0, 'RTX 4050', 'cuda', 'cuda', 0], [1, 'Radeon 780M', 'vulkan', 'vk', 0]]);
  assert.equal(d[0].defaultEnabled, undefined);
  assert.equal(d[1].defaultEnabled, false);
  assert.equal(d[1].key, 'vulkan-0', 'its saved settings never land on a CUDA GPU');
});
test('discovery: an AMD-only machine runs everything through Vulkan, on by default', async () => {
  const amd = [{ index: 0, name: 'RX 7800 XT', memMB: 16000, pci: '', integrated: false, vendor: '1002' }];
  const d = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({ vk: amd }) });
  assert.deepEqual(d.map((x) => [x.index, x.backend, x.defaultEnabled]), [[0, 'vulkan', undefined]]);
  const igpu = await discoverDevices({ vulkanBin: 'vk', list: lists({ vk: [VK[0]] }) });
  assert.equal(igpu[0].defaultEnabled, undefined, 'an integrated GPU alone is used');
});
test('discovery: NVIDIA without a working CUDA driver still gets the Vulkan engine; no GPU at all keeps one placeholder', async () => {
  const d = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({ vk: VK }) });
  assert.deepEqual(d.map((x) => x.name), ['Radeon 780M', 'RTX 4050 (Vulkan)']);
  assert.deepEqual((await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({}) })).map((x) => [x.backend, x.bin]), [['cuda', 'cuda']]);
  assert.deepEqual((await discoverDevices({ vulkanBin: 'vk', list: lists({}) })).map((x) => [x.backend, x.bin]), [['vulkan', 'vk']]);
  assert.deepEqual(await discoverDevices({ list: lists({}) }), []);
});

test('a Vulkan GPU: its own worker and device number, its saved settings, and it sits out the vanity search', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({ cuda: [RTX], vk: VK }) });
  const made = [];
  const pool0 = new EnginePool({ bin: 'unused', devices: devs, statsEveryMs: 0, log: () => {} });
  assert.deepEqual(pool0.gpus.map((g) => g.enabled), [true, false], 'the iGPU starts off');
  const saved = [];
  const pool = new EnginePool({ devices: devs, settings: { 0: { enabled: true }, 'vulkan-0': { enabled: true, duty: 50 } }, statsEveryMs: 0, log: () => {},
    onSettings: (s) => saved.push(s), makeEngine: (d) => { const e = new FakeEngine(d); made[d.index] = e; return e; } });
  assert.deepEqual(pool.gpus.map((g) => [g.enabled, g.duty]), [[true, null], [true, 50]], 'switched on by the user earlier');
  await pool.start(); await tick();
  assert.deepEqual(made.map((e) => [e.dev.bin, e.dev.device]), [['cuda', 0], ['vk', 0]]);
  pool.configure(1, { duty: 75 });
  assert.deepEqual(saved.at(-1), { 0: { enabled: true }, 'vulkan-0': { enabled: true, duty: 75 } });
  pool.startSearch(P);
  assert.deepEqual(made.map(starts), [1, 1], 'both GPUs run the puzzle search');
  pool.stopSearch(); made[0].say({ ev: 'stopped', reason: 'stop' }); made[1].say({ ev: 'stopped', reason: 'stop' });
  pool.startVanity({ mode: 1, windows: [{ lo: '00'.repeat(20), hi: '00' + 'ff'.repeat(19) }], residues: [], sufMod: '0', want: 1 }, 100);
  assert.deepEqual(made.map((e) => e.calls.filter((c) => c[0] === 'vanity').length), [1, 0], 'only the CUDA GPU runs vanity');
  const g = pool.gpuList();
  assert.deepEqual(g.map((x) => [x.backend, x.vanity, x.sitsOut]), [['cuda', true, false], ['vulkan', false, true]]);
  made[0].say({ ev: 'vhit', priv: 'k' }, 'vanity');
  made[0].say({ ev: 'stopped', kind: 'vanity', reason: 'stop' }, 'vanity');
  assert.equal(pool.kind, null, 'the vanity search ended without waiting for the Vulkan GPU');
});
test('vanity with only Vulkan GPUs says it needs an NVIDIA GPU', async () => {
  const devs = await discoverDevices({ vulkanBin: 'vk', list: lists({ vk: [VK[0]] }) });
  const pool = new EnginePool({ devices: devs, statsEveryMs: 0, log: () => {}, makeEngine: (d) => new FakeEngine(d) });
  await pool.start(); await tick();
  assert.throws(() => pool.startVanity({ mode: 1, windows: [{ lo: '00'.repeat(20), hi: '00' + 'ff'.repeat(19) }], residues: [], sufMod: '0', want: 1 }, 100), /needs an NVIDIA GPU/);
  assert.equal(pool.kind, null);
});

// ---- the CPU as a search device: first in the list, index -1, settings under "cpu", off beside a GPU
const CPU_BIN = path.join(__dirname, '..', 'native', 'build', 'puzzlebox-cpu');
const CPU = { index: 0, name: 'Ryzen 9 7940HS', memMB: 0, pci: '', cpu: true, cores: 16, vendor: 'cpu' };
const cpuList = (byBin) => lists({ cpu: [CPU], ...byBin });
const mkd = async (devs, opts = {}) => {   // a pool of fake engines over discovered devices, keyed by pool index
  const engines = {};
  const pool = new EnginePool({ devices: devs, settings: opts.settings || {}, statsEveryMs: 0, log: () => {}, onSettings: opts.onSettings,
    makeEngine: (d) => { const e = new FakeEngine(d); engines[d.index] = e; return e; } });
  const events = []; pool.on('event', (m, k) => events.push({ m, k }));
  return { pool, engines, events };
};
test('discovery: the CPU is first with the reserved index -1; the GPUs keep their indices; off beside a GPU', async () => {
  const d = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', cpuBin: 'cpu', list: cpuList({ cuda: [RTX], vk: VK }) });
  assert.deepEqual(d.map((x) => [x.index, x.key || String(x.index), x.backend]), [[-1, 'cpu', 'cpu'], [0, '0', 'cuda'], [1, 'vulkan-0', 'vulkan']]);
  assert.deepEqual([d[0].cpu, d[0].bin, d[0].name, d[0].threads, d[0].defaultEnabled], [true, 'cpu', 'Ryzen 9 7940HS', 15, false], 'logical cores less one');
  assert.equal(d[1].defaultEnabled, undefined); assert.equal(d[2].defaultEnabled, false, 'the iGPU rule ignores the CPU');
  const same = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', list: lists({ cuda: [RTX], vk: VK }) });
  assert.deepEqual(d.slice(1).map((x) => [x.index, x.name, x.backend]), same.map((x) => [x.index, x.name, x.backend]), 'GPU indices do not shift when a CPU is added');
});
test('discovery: with only a CPU worker, or no GPU found and no placeholder, the CPU is the only device and is on', async () => {
  for (const o of [{ cpuBin: 'cpu' }, { cudaBin: 'cuda', vulkanBin: 'vk', cpuBin: 'cpu', placeholder: false }]) {
    const d = await discoverDevices({ ...o, list: cpuList({}) });
    assert.deepEqual(d.map((x) => [x.index, x.backend, x.defaultEnabled]), [[-1, 'cpu', true]], 'no GPU placeholder next to a working CPU');
  }
});
test('discovery: GPU workers that list nothing keep the failing GPU stand-in by default, so auto mode falls back to WebGPU', async () => {
  const d = await discoverDevices({ cudaBin: 'cuda', vulkanBin: 'vk', cpuBin: 'cpu', list: cpuList({}) });
  assert.deepEqual(d.map((x) => [x.index, x.backend, x.defaultEnabled]), [[-1, 'cpu', false], [0, 'cuda', undefined]], 'the CPU is off; the stand-in GPU fails and triggers the fallback');
  const t = await mkd(d); await t.pool.start(); await tick();
  assert.equal(t.pool.gpus[0].enabled, false); assert.equal(t.pool.gpus[1].enabled, true);
  t.engines[0].say({ ev: 'fatal', msg: 'no CUDA device', permanent: true });
  assert.equal(t.events.filter((e) => e.m.permanent).length, 1, 'every enabled device failed: a permanent fatal');
});
test('discovery: at least one CPU thread, and a plain "CPU" name when the worker gives none', async () => {
  const one = await discoverDevices({ cpuBin: 'cpu', list: lists({ cpu: [{ ...CPU, cores: 1 }] }) });
  assert.equal(one[0].threads, 1, 'at least one thread');
  assert.equal((await discoverDevices({ cpuBin: 'cpu', list: lists({}) }))[0].name, 'CPU', 'a worker that cannot name the processor: "CPU"');
});
test('the CPU: saved settings live under "cpu", the pool starts only what is on, a saved choice wins', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', cpuBin: 'cpu', list: cpuList({ cuda: [RTX] }) });
  const saved = [];
  const a = await mkd(devs, { onSettings: (s) => saved.push(s), settings: { 0: { enabled: true, duty: 50 } } });
  assert.deepEqual(a.pool.gpus.map((g) => [g.index, g.enabled]), [[-1, false], [0, true]]);
  await a.pool.start(); await tick();
  assert.deepEqual(Object.keys(a.engines).map(Number), [0], 'the CPU worker is not started while it is off');
  a.pool.configure(-1, { enabled: true, duty: 25 });
  assert.deepEqual(saved.at(-1), { cpu: { enabled: true, duty: 25 }, 0: { enabled: true, duty: 50 } });
  assert.ok(a.engines[-1], 'switching it on starts its worker');
  const b = await mkd(devs, { settings: { cpu: { enabled: true }, 0: { enabled: false } } });
  assert.deepEqual(b.pool.gpus.map((g) => g.enabled), [true, false], 'saved settings win over the default');
  const alone = await mkd(await discoverDevices({ cpuBin: 'cpu', list: cpuList({}) }));
  assert.equal(alone.pool.gpus[0].enabled, true, 'on when it is the only device');
  assert.throws(() => { const c = alone.pool; c.configure(-1, { enabled: false }); }, /must stay enabled/);
});
test('the CPU worker is started with --cpu-threads and no --device', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', cpuBin: 'cpu', list: cpuList({ cuda: [RTX] }) });
  const pool = new EnginePool({ bin: 'x', args: ['--threads', '8'], devices: devs, statsEveryMs: 0, log: () => {} });
  const args = (d) => pool.makeEngine(d).args;
  assert.deepEqual(args(devs[0]), ['--threads', '8', '--cpu-threads', '15']);
  assert.deepEqual(args(devs[1]), ['--threads', '8', '--device', '0']);
});
test('the CPU thread default is the worker\'s own ("threads" in --list-devices), else the logical cores less one; --cpu-threads carries it', async () => {
  const threads = async (cpu) => (await discoverDevices({ cpuBin: 'cpu', list: lists({ cpu: [cpu] }) }))[0].threads;
  assert.equal(await threads({ ...CPU, threads: 8 }), 8, 'the worker names 8 (8 cores, 16 threads)');
  assert.equal(await threads({ ...CPU, threads: 1 }), 1);
  assert.equal(await threads({ ...CPU, threads: 999 }), 256, 'no more than --cpu-threads accepts');
  assert.equal(await threads(CPU), 15, 'an older worker names none: the logical cores less one');
  assert.equal(await threads({ ...CPU, threads: 0 }), 15);
  assert.equal(await threads({ ...CPU, cores: 1 }), 1);
  const devs = await discoverDevices({ cpuBin: 'cpu', list: lists({ cpu: [{ ...CPU, threads: 8 }] }) });
  const pool = new EnginePool({ bin: 'x', args: ['--threads', '8'], devices: devs, statsEveryMs: 0, log: () => {} });
  assert.deepEqual(pool.makeEngine(devs[0]).args, ['--threads', '8', '--cpu-threads', '8'], 'passed through to the worker');
  devs[0].threads = 3;   // a user's choice in the panel
  assert.deepEqual(pool.makeEngine(devs[0]).args, ['--threads', '8', '--cpu-threads', '3']);
});
// the worker's own rule (cpu_threads_rule), through its --cpu-rule hook: the logical cores less one, at least one
test('the CPU worker\'s default thread rule: the logical cores less one, at least one', { skip: !fs.existsSync(CPU_BIN) && 'build native/build/puzzlebox-cpu first' }, () => {
  const { spawnSync } = require('node:child_process');
  const rule = (l) => JSON.parse(spawnSync(CPU_BIN, ['--cpu-rule', String(l)], { encoding: 'utf8' }).stdout).threads;
  assert.deepEqual([1, 2, 4, 8, 16, 64].map(rule), [1, 1, 3, 7, 15, 63]);
  const dev = JSON.parse(spawnSync(CPU_BIN, ['--list-devices'], { encoding: 'utf8' }).stdout).devices[0];
  assert.equal(dev.threads, rule(dev.cores), 'and --list-devices names it');
});
test('the CPU takes part in puzzle scans and kangaroo searches, sits out vanity, and is listed with cpu: true and its threads', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', cpuBin: 'cpu', list: cpuList({ cuda: [RTX] }) });
  const { pool, engines, events } = await mkd(devs, { settings: { cpu: { enabled: true } } });
  await pool.start(); await tick();
  const l = pool.gpuList();
  assert.deepEqual(l.map((x) => [x.index, x.key, x.cpu, x.vanity, x.threads]), [[-1, 'cpu', true, false, 15], [0, '0', false, true, undefined]]);
  assert.match((await pool.whenReady()).gpu, /^CPU \+ 1 GPU: Ryzen 9 7940HS, RTX 4050/);
  pool.startSearch(P);
  assert.deepEqual([starts(engines[-1]), starts(engines[0])], [1, 1]);
  engines[-1].say({ ev: 'progress', total: '100', rate: 10 });
  assert.equal(events.filter((e) => e.m.ev === 'progress').at(-1).m.gpu, -1);
  pool.stopSearch(); engines[-1].say({ ev: 'stopped', reason: 'stop' }); engines[0].say({ ev: 'stopped', reason: 'stop' });
  pool.startKangaroo(KP);
  assert.equal(engines[-1].calls.filter((c) => c[0] === 'kangaroo').length, 1, 'the CPU walks kangaroos too');
  assert.deepEqual(pool.kangaroosPerGpu().map((k) => k.index).sort(), [-1, 0]);
  pool.stopSearch(); engines[-1].say({ ev: 'stopped', reason: 'stop' }); engines[0].say({ ev: 'stopped', reason: 'stop' });
  pool.startVanity({ mode: 1, windows: [{ lo: '00'.repeat(20), hi: '00' + 'ff'.repeat(19) }], residues: [], sufMod: '0', want: 1 }, 100);
  assert.deepEqual([engines[-1].calls.some((c) => c[0] === 'vanity'), engines[0].calls.some((c) => c[0] === 'vanity')], [false, true]);
  const v = pool.gpuList();
  assert.deepEqual([v[0].sitsOut, v[1].sitsOut], [true, false]);
});
test('the CPU follows load, Smooth mode and the power guard like a GPU; it has no heat reading and no slowdown hint', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', cpuBin: 'cpu', list: cpuList({ cuda: [RTX] }) });
  const { pool, engines } = await mkd(devs, { settings: { cpu: { enabled: true } } });
  await pool.start(); await tick();
  pool.setThrottle(60);
  assert.equal(engines[-1].duty, 60, 'the default load');
  pool.configure(-1, { duty: 30 });
  assert.equal(engines[-1].duty, 30);
  pool.setSmooth({ [-1]: 20 });
  assert.equal(engines[-1].duty, 20); assert.equal(pool.gpuList()[0].load, 20);
  pool.startSearch(P);
  pool.setHolds({ [-1]: 'battery', 0: 'battery' });
  assert.deepEqual([engines[-1].calls.at(-1)[0], pool.gpuList()[0].hold], ['stop', 'battery']);
  pool.setHolds({ [-1]: null, 0: null });
  assert.equal(starts(engines[-1]), 2, 'rejoins when the hold lifts');
  pool.setSensors({ '00000000:01:00.0': { tempC: 90, reasons: 0x20, others: [] } });
  const l = pool.gpuList();
  assert.deepEqual([l[0].sensors, l[0].slow, l[1].sensors && l[1].sensors.tempC], [null, [], 90], 'sensors reach the GPU only');
});
test('the CPU failing does not stop the GPUs, a GPU failing does not stop the CPU; "every GPU failed" needs every enabled device down', async () => {
  const devs = await discoverDevices({ cudaBin: 'cuda', cpuBin: 'cpu', list: cpuList({ cuda: [RTX, { ...RTX, index: 1, name: 'RTX B' }] }) });
  // the CPU dies, the GPUs go on
  let t = await mkd(devs, { settings: { cpu: { enabled: true } } });
  await t.pool.start(); await tick(); t.pool.startSearch(P);
  t.engines[-1].say({ ev: 'fatal', msg: 'self-test failed', permanent: true });
  assert.match(t.events.at(-1).m.msg, /^CPU \(Ryzen 9 7940HS\) stopped working.*GPUs carry on/);
  const row = t.pool.gpuList()[0]; assert.deepEqual([row.state, row.error], ['failed', 'self-test failed']);
  assert.ok(!t.events.some((e) => e.m.permanent && e.m.ev === 'fatal'));
  // a GPU dies, the CPU goes on; both GPUs dead with the CPU on: still no permanent failure
  t = await mkd(devs, { settings: { cpu: { enabled: true } } });
  await t.pool.start(); await tick(); t.pool.startSearch(P);
  t.engines[0].say({ ev: 'fatal', msg: 'driver gone', permanent: true });
  t.engines[1].say({ ev: 'fatal', msg: 'driver gone', permanent: true });
  assert.ok(!t.events.some((e) => e.m.permanent && e.m.ev === 'fatal'), 'the CPU searches on');
  t.engines[-1].say({ ev: 'fatal', msg: 'cpu worker crashed', permanent: true });
  const f = t.events.filter((e) => e.m.ev === 'fatal' && e.m.permanent);
  assert.equal(f.length, 1); assert.match(f[0].m.msg, /every GPU failed \(CPU: cpu worker crashed; 0: driver gone; 1: driver gone\)/);
  // the CPU is off: every GPU failing is the whole failure
  t = await mkd(devs);
  await t.pool.start(); await tick();
  t.engines[0].say({ ev: 'fatal', msg: 'x', permanent: true }); t.engines[1].say({ ev: 'fatal', msg: 'y', permanent: true });
  assert.match(t.events.filter((e) => e.m.permanent).at(-1).m.msg, /every GPU failed \(CPU: disabled; 0: x; 1: y\)/);
  // a CPU alone that fails reports its own message
  t = await mkd(await discoverDevices({ cpuBin: 'cpu', list: cpuList({}) }));
  await t.pool.start(); await tick();
  t.engines[-1].say({ ev: 'fatal', msg: 'missing', permanent: true });
  assert.equal(t.events.filter((e) => e.m.permanent).at(-1).m.msg, 'missing');
  // event messages say CPU, not "GPU -1"
  t = await mkd(devs, { settings: { cpu: { enabled: true } } }); await t.pool.start(); await tick();
  t.engines[-1].say({ ev: 'error', msg: 'oops' });
  assert.equal(t.events.at(-1).m.msg, 'CPU: oops');
});
test('GPU panel: the CPU is its own block above the GPUs block, "CPU · model · N threads", and the GPUs header counts GPUs only', async () => {
  const mkEl = (tag) => { const e = { tag, children: [], dataset: {}, options: [], textContent: '', className: '', attrs: {}, classList: { toggle() {}, add() {}, remove() {} },
    append(...c) { this.children.push(...c); if (tag === 'select') this.options.push(...c); }, addEventListener() {}, setAttribute(k, v) { this.attrs[k] = v; }, querySelector: () => null }; return e; };
  const list = mkEl('ul'), cpuUl = mkEl('ul'), note = mkEl('p'), count = mkEl('span'), cpuGroup = { hidden: true }, gpuGroup = { hidden: true };
  const root = { hidden: true, querySelector: (q) => ({ '#gpu-list': list, '#cpu-list': cpuUl, '#cpu-group': cpuGroup, '#gpu-group': gpuGroup, '#gpu-note': note, '#gpu-count': count })[q] };
  globalThis.document = { createElement: mkEl, activeElement: null };
  const { initGpuPanel, countText, rowName } = await import('../app/src/gpu-panel.js');
  const gpu = (i, o = {}) => ({ index: i, name: `GPU ${i}`, enabled: true, duty: 100, dutyOwn: false, state: 'ready', running: false, rate: 0, total: '0', sensors: null, ...o });
  const cpu = { index: -1, name: 'Ryzen 9 7940HS', cpu: true, threads: 15, enabled: false, duty: 100, dutyOwn: false, state: 'disabled', running: false, rate: 0, total: '0', sensors: null };
  const panel = await initGpuPanel({ gpus: async () => [gpu(0), gpu(1, { backend: 'vulkan' }), cpu], on: () => {} }, root);
  const nameOf = (r) => r.children[0].children[0].children[1].textContent;
  assert.deepEqual(cpuUl.children.map(nameOf), ['CPU · Ryzen 9 7940HS · 15 threads'], 'the CPU row is in the CPU block');
  assert.deepEqual(list.children.map(nameOf), ['0 · GPU 0', '1 · GPU 1 · Vulkan'], 'the GPU rows are in the GPUs block');
  assert.deepEqual([cpuGroup.hidden, gpuGroup.hidden], [false, false]);
  const head = cpuUl.children[0].children[0], box = head.children[0].children[0];
  assert.equal(box.attrs['aria-label'], 'Use CPU'); assert.equal(head.children[2].attrs['aria-label'], 'CPU load');
  assert.equal(count.textContent, '2 GPUs');
  assert.deepEqual([countText([cpu]), countText([gpu(0), gpu(1)]), countText([gpu(0)])], ['', '2 GPUs', '1 GPU']);
  assert.equal(rowName({ ...cpu, threads: 1 }), 'CPU · Ryzen 9 7940HS · 1 thread');
  panel.render([cpu, gpu(0), gpu(1, { sitsOut: true, state: 'ready' })].map((g) => (g.cpu ? { ...g, enabled: true, state: 'ready', sitsOut: true } : g)));
  assert.equal(cpuUl.children[0].children[0].children[1].textContent, 'Idle: vanity is CUDA only');
  delete globalThis.document;
});

test('GPU panel: every device list shown is passed on, and a held device\'s badge keeps its words', async () => {
  const mkEl = (tag) => { const e = { tag, children: [], dataset: {}, options: [], textContent: '', className: '', classList: { toggle() {}, add() {}, remove() {} },
    append(...c) { this.children.push(...c); if (tag === 'select') this.options.push(...c); }, addEventListener() {}, setAttribute() {}, querySelector: () => null }; return e; };
  const list = mkEl('ul'), note = mkEl('p'), count = mkEl('span');
  const root = { hidden: true, querySelector: (q) => ({ '#gpu-list': list, '#gpu-note': note, '#gpu-count': count })[q] };
  globalThis.document = { createElement: mkEl, activeElement: null };
  const { initGpuPanel } = await import('../app/src/gpu-panel.js');
  const g = { index: 0, name: 'RTX 4050', enabled: true, duty: 100, dutyOwn: false, state: 'ready', running: false, rate: 0, total: '1', sensors: { tempC: 88 }, hold: 'heat' };
  const seen = [];
  let send;
  const panel = await initGpuPanel({ gpus: async () => [g], on: (f) => { send = f; } }, root, { onGpus: (l) => seen.push(l) });
  send({ ev: 'gpus', gpus: [{ ...g, hold: 'battery' }] });
  assert.deepEqual(seen.map((l) => l[0].hold), ['heat', 'battery']);
  const badge = list.children[0].children[0].children[1];
  assert.equal(badge.textContent, 'Paused: on battery');
  for (const [hold, text] of [['heat', 'Cooling down: 88 °C'], ['hours', 'Waiting: outside search hours'], ['active', 'Waiting: computer in use']]) { panel.render([{ ...g, hold }]); assert.equal(badge.textContent, text); }
  delete globalThis.document;
});

// a fake /sys/bus/pci/devices: { path: contents } for files, { path: [names] } for directories
const fakeFs = (tree) => ({
  readFileSync: (f) => { if (typeof tree[f] !== 'string') throw new Error('ENOENT'); return tree[f]; },
  readdirSync: (d) => { if (!Array.isArray(tree[d])) throw new Error('ENOENT'); return tree[d]; },
});
const SYS = '/sys/bus/pci/devices';
test('AMD sensors from amdgpu: temperature, load, and power only for a discrete GPU', () => {
  const fs = fakeFs({
    [`${SYS}/0000:64:00.0/hwmon`]: ['hwmon7'], [`${SYS}/0000:64:00.0/hwmon/hwmon7/temp1_input`]: '57000\n',
    [`${SYS}/0000:64:00.0/hwmon/hwmon7/power1_average`]: '32658000\n', [`${SYS}/0000:64:00.0/gpu_busy_percent`]: '93\n',
    [`${SYS}/0000:03:00.0/hwmon`]: ['hwmon2'], [`${SYS}/0000:03:00.0/hwmon/hwmon2/temp1_input`]: '71500',
    [`${SYS}/0000:03:00.0/hwmon/hwmon2/power1_input`]: '212345678', [`${SYS}/0000:03:00.0/gpu_busy_percent`]: '100',
    [`${SYS}/0000:05:00.0/gpu_busy_percent`]: 'garbage',
  });
  const s = readHwmonSensors({ fs, devices: [{ pci: '0000:64:00.0', integrated: true }, { pci: '0000:03:00.0', integrated: false }, { pci: '0000:05:00.0' }, { pci: '' }, { pci: '../../../etc/x' }] });
  assert.deepEqual(s, {
    '0000:64:00.0': { tempC: 57, utilPct: 93, powerW: null },     // an APU's power is the whole chip's: left out
    '0000:03:00.0': { tempC: 72, utilPct: 100, powerW: 212.3 },   // no power1_average: power1_input
  });
  assert.deepEqual(readHwmonSensors({ fs: fakeFs({}), devices: [{ pci: '0000:64:00.0' }] }), {}, 'no amdgpu files: nothing, no error');
});
test('sensors reach a Vulkan GPU by PCI address, and so do nvidia-smi ones (8-digit domain)', () => {
  assert.equal(pciKey('00000000:01:00.0'), '0000:01:00.0');
  assert.equal(pciKey('0000:64:00.0'), '0000:64:00.0');
  const pool = new EnginePool({ devices: [{ index: 0, name: 'RTX', pci: '00000000:01:00.0' }, { index: 1, name: '780M', pci: '0000:64:00.0', backend: 'vulkan', integrated: true }],
    statsEveryMs: 0, log: () => {}, makeEngine: (d) => new FakeEngine(d) });
  pool.setSensors({ '00000000:01:00.0': { tempC: 60 }, '0000:64:00.0': { tempC: 88, utilPct: 99, powerW: null } });
  assert.deepEqual(pool.gpuList().map((g) => [g.sensors && g.sensors.tempC, g.integrated]), [[60, false], [88, true]]);
  const vkNvidia = new EnginePool({ devices: [{ index: 0, name: 'RTX via Vulkan', pci: '0000:01:00.0', backend: 'vulkan' }], statsEveryMs: 0, log: () => {}, makeEngine: (d) => new FakeEngine(d) });
  vkNvidia.setSensors({ '00000000:01:00.0': { tempC: 66 } });
  assert.equal(vkNvidia.gpuList()[0].sensors.tempC, 66, 'an NVIDIA GPU on the Vulkan worker still gets nvidia-smi readings');
});

// a valid kangaroo parameter set (NativeEngine validates it before any GPU is touched)
const KP = { qx: '1'.repeat(64), qy: '2'.repeat(64), start: '8000000000', width: '8000000000', dpBits: 8, jumps: Array(3 * 512).fill('1f') };
const count = (e, what) => e.calls.filter((c) => c[0] === what).length;
test('a held GPU in a kangaroo search is paused in place, never stopped, and resumes the same herd', async () => {
  const { pool, engines, events } = mk();
  await pool.start(); await tick();
  pool.startKangaroo(KP);
  assert.deepEqual(engines.map((e) => count(e, 'kangaroo')), [1, 1, 1]);
  engines[1].say({ ev: 'kprogress', jumps: '1000', rate: 500 }, 'kangaroo');
  assert.equal(pool.setHolds({ 1: 'heat' }), true);
  assert.deepEqual([count(engines[1], 'pause'), count(engines[1], 'stop')], [1, 0], 'paused, not stopped');
  const g = pool.gpuList()[1];
  assert.deepEqual([g.running, g.paused, g.rate, g.hold], [false, true, 0, 'heat'], 'the GPU list shows it held, not searching');
  engines[1].say({ ev: 'kprogress', jumps: '1000', rate: 300, paused: true }, 'kangaroo');   // the worker's paused heartbeat
  assert.equal(pool.gpuList()[1].total, '1000');
  assert.equal(events.filter((e) => e.m.ev === 'kprogress').at(-1).m.rate, 300, 'the total speed counts its 15 s average, pauses included');
  pool.setHolds({ 1: 'battery' });   // a different reason: still the same pause
  assert.equal(count(engines[1], 'pause'), 1);
  pool.setHolds({ 1: null });
  assert.deepEqual([count(engines[1], 'resume'), count(engines[1], 'kangaroo')], [1, 1], 'resumed in place: no new herd');
  assert.deepEqual([pool.gpuList()[1].running, pool.gpuList()[1].paused], [true, false]);
  engines[1].say({ ev: 'kprogress', jumps: '1500', rate: 400 }, 'kangaroo');
  assert.equal(events.filter((e) => e.m.ev === 'kprogress').at(-1).m.jumps, '1500', 'the count goes on from where it was');
});
test('a stop while a kangaroo GPU is paused ends the search, and the next search starts unpaused', async () => {
  const { pool, engines, events } = mk({ devices: DEVS.slice(0, 2) });
  await pool.start(); await tick();
  pool.startKangaroo(KP);
  pool.setHolds({ 0: 'heat', 1: 'heat' });
  pool.stopSearch();
  assert.deepEqual(engines.map((e) => count(e, 'stop')), [1, 1], 'a paused GPU still gets the stop');
  engines[0].say({ ev: 'stopped', kind: 'kangaroo', reason: 'stop' }, 'kangaroo');
  engines[1].say({ ev: 'stopped', kind: 'kangaroo', reason: 'stop' }, 'kangaroo');
  assert.equal(events.filter((e) => e.m.ev === 'stopped').length, 1);
  assert.equal(pool.kind, null);
  assert.deepEqual(pool.gpuList().map((x) => x.paused), [false, false]);
});
test('a puzzle scan is still stopped by a hold and started again after it (nothing to keep)', async () => {
  const { pool, engines } = mk({ devices: DEVS.slice(0, 1) });
  await pool.start(); await tick();
  pool.startSearch(P);
  pool.setHolds({ 0: 'heat' });
  assert.deepEqual([count(engines[0], 'pause'), count(engines[0], 'stop')], [0, 1]);
  pool.setHolds({ 0: null });
  assert.equal(starts(engines[0]), 2);
});

const BIN = path.join(__dirname, '..', 'native', 'build', 'puzzlebox-cpu');
test('two REAL CPU workers as two "GPUs": both search, the hit is found and the other worker stops', { skip: !fs.existsSync(BIN) && 'build first', timeout: 120000 }, async (t) => {
  const devs = await listDevices(BIN);
  assert.ok(devs[0].cpu === true && devs[0].name && devs[0].cores >= 1 && devs[0].vendor === 'cpu', JSON.stringify(devs[0]));
  const pool = new EnginePool({ bin: BIN, args: ['--threads', '8', '--chunk-batches', '2'], devices: [{ ...devs[0], cpu: false, index: 0 }, { ...devs[0], cpu: false, index: 1, name: 'CPU worker 2' }], log: () => {}, statsEveryMs: 0 });
  t.after(() => pool.shutdown());   // even when an assertion fails: never leave worker processes behind
  await pool.start();
  for (let i = 0; i < 600 && !pool.gpuList().every((g) => g.state === 'ready'); i++) await new Promise((r) => setTimeout(r, 100));   // both self-tests done
  assert.ok(pool.gpuList().every((g) => g.state === 'ready'), JSON.stringify(pool.gpuList().map((g) => g.state)));
  const KEY = 0x6ff95d5675a4be277en, PKH = '1b7e007865dea74525d58d20b97deb4e27a26470';
  const hit = new Promise((res) => pool.on('event', (m) => m.ev === 'hit' && res(m)));
  pool.startSearch({ rangeStart: (KEY - 5000n).toString(16), rangeEnd: (KEY + 5000n).toString(16), pkh: PKH });
  const m = await hit;
  assert.equal(BigInt('0x' + m.priv), KEY);
  assert.ok(m.gpu === 0 || m.gpu === 1);
});

test('slowdowns: driver reasons, clocks and other programs on the GPU, explained in plain words (own workers left out)', async () => {
  const { explainSlowdown } = require('../electron/engine-pool');
  const out = {
    '--query-gpu=pci.bus_id,temperature.gpu,utilization.gpu,power.draw': '00000000:01:00.0, 84, 100, 45.1\n00000000:02:00.0, 60, 99, 120\n',
    '--query-gpu=pci.bus_id,clocks_throttle_reasons.active,clocks.sm,clocks.max.sm': '00000000:01:00.0, 0x0000000000000024, 1500, 3105\n00000000:02:00.0, 0x0000000000000000, 2500, 2600\n',
    '--query-compute-apps=gpu_bus_id,pid,process_name': '00000000:01:00.0, 111, /opt/BTC Puzzle Box/resources/native/puzzlebox-cuda\n00000000:01:00.0, 222, /usr/bin/blender\n00000000:02:00.0, 333, [Not Found]\n',
  };
  const fake = (bin, args, o, cb) => (args[0] in out ? cb(null, out[args[0]]) : cb(new Error('unknown')));
  const s = await readGpuSensors({ execFileFn: fake, ownPids: [111] });
  assert.deepEqual(s['00000000:01:00.0'], { tempC: 84, utilPct: 100, powerW: 45.1, reasons: 0x24, clockMHz: 1500, maxClockMHz: 3105, others: [{ pid: 222, name: 'blender' }] });
  assert.deepEqual(s['00000000:02:00.0'].others, [{ pid: 333, name: 'another program' }]);
  const a = explainSlowdown(s['00000000:01:00.0']);
  assert.equal(a.length, 2);
  assert.match(a[0].text, /^Shared: blender is also using this GPU/); assert.equal(a[0].level, 'warn');
  assert.match(a[1].text, /^Hot at 84 °C: the GPU is slowing itself down to cool off \(clock 1500 of 3105 MHz\)/);
  assert.deepEqual(explainSlowdown({ reasons: 0x4, clockMHz: 1800, maxClockMHz: 3105, others: [] }).map((x) => x.level), ['info']);
  assert.match(explainSlowdown({ reasons: 0x80, others: [] })[0].text, /hardware is holding/);
  assert.match(explainSlowdown({ others: [{ pid: 9, name: 'puzzlebox-cuda' }] })[0].text, /Another copy of BTC Puzzle Box/);
  assert.deepEqual(explainSlowdown({ reasons: 0x1, others: [] }), [], 'idle is not a slowdown');
  assert.deepEqual(explainSlowdown(null), []);
  // a driver without the extra queries: the basic sensors still work
  const old = await readGpuSensors({ execFileFn: (b, args, o, cb) => (args[0].includes('power.draw') ? cb(null, out[args[0]]) : cb(new Error('unsupported'))) });
  assert.deepEqual(old['00000000:01:00.0'], { tempC: 84, utilPct: 100, powerW: 45.1 });
  // the pool: hints only for a GPU that is searching; its own workers' pids are known
  const { pool } = mk(); await pool.start(); await tick();
  pool.setSensors(s);
  assert.deepEqual(pool.gpuList()[0].slow, [], 'not searching: no hint');
  assert.ok(pool.ownPids().every(Number.isInteger));
});

test('GPU panel: the slowdown hint is shown under a searching GPU, as text', async () => {
  const mkEl = (tag) => { const e = { tag, children: [], dataset: {}, options: [], textContent: '', className: '', classList: { toggle() {}, add() {}, remove() {} },
    append(...c) { this.children.push(...c); if (tag === 'select') this.options.push(...c); }, addEventListener() {}, setAttribute() {}, querySelector: () => null }; return e; };
  const list = mkEl('ul'), note = mkEl('p'), count = mkEl('span');
  const root = { hidden: true, querySelector: (q) => ({ '#gpu-list': list, '#gpu-note': note, '#gpu-count': count })[q] };
  globalThis.document = { createElement: mkEl, activeElement: null };
  const { initGpuPanel } = await import('../app/src/gpu-panel.js');
  const g = { index: 0, name: 'RTX 4050', enabled: true, duty: 100, dutyOwn: false, state: 'ready', running: true, rate: 5e8, total: '1', sensors: null,
    slow: [{ level: 'info', text: 'Running at its power limit.' }, { level: 'warn', text: 'Shared: <b>x</b> is also using this GPU.' }] };
  const panel = await initGpuPanel({ gpus: async () => [g], on: () => {} }, root);
  const row = list.children[0], slow = row.children.find((c) => c.className === 'gpu-slow');
  assert.equal(slow.textContent, 'Running at its power limit. Shared: <b>x</b> is also using this GPU.');
  assert.equal(slow.dataset.level, 'warn');
  panel.render([{ ...g, running: false, slow: [] }]);
  assert.equal(slow.textContent, '');
  assert.ok(!require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'app', 'src', 'gpu-panel.js'), 'utf8').includes('innerHTML'));
  delete globalThis.document;
});

test('Smooth mode caps a GPU\'s load under its own setting, at once, and lifting the cap restores it', async () => {
  const { pool, engines } = mk({ settings: { 2: { duty: 40 } } });
  await pool.start(); await tick();
  pool.startSearch(P);
  assert.equal(pool.setSmooth({ 0: 70, 2: 70 }), true);
  assert.deepEqual(engines[0].calls.at(-1), ['throttle', 70], 'capped at once');
  assert.equal(engines[2].calls.filter((c) => c[0] === 'throttle').length, 0, 'its own 40% is already under the cap: no change sent');
  assert.deepEqual(pool.gpuList().map((g) => [g.load, g.smooth]), [[70, 70], [100, null], [40, 70]]);
  assert.equal(pool.setSmooth({ 0: 70 }), false, 'the same cap again changes nothing');
  pool.setThrottle(50);
  assert.equal(engines[0].duty, 50, 'a lower global load goes under the cap');
  pool.setSmooth({ 0: null });
  assert.equal(pool.gpuList()[0].load, 50);
  pool.setThrottle(100);
  pool.setSmooth({ 1: 60 });
  pool.stopSearch(); await tick();
  pool.startSearch(P);
  assert.equal(engines[1].calls.filter((c) => c[0] === 'start').at(-1)[1].throttle, 60, 'a new search starts at the cap');
  assert.equal(pool.benchEngine(1).dev.name, 'GPU B', 'a separate worker for the benchmark');
});

// ---------------------------------------------------------------- AMD on Windows: the ADL helper's output
test('parseAdlOutput: a normal line, and two adapters', () => {
  assert.deepEqual(parseAdlOutput('{"pci":"0000:03:00.0","tempC":71,"utilPct":98,"powerW":142.5}\n'), { '0000:03:00.0': { tempC: 71, utilPct: 98, powerW: 142.5 } });
  const two = parseAdlOutput('{"pci":"0000:03:00.0","tempC":60,"utilPct":1,"powerW":10}\n{"pci":"0000:0a:00.0","tempC":65,"utilPct":2,"powerW":null}\n');
  assert.deepEqual(Object.keys(two).sort(), ['0000:03:00.0', '0000:0a:00.0']);
  assert.equal(two['0000:0a:00.0'].powerW, null);
});
test('parseAdlOutput: a duplicate PCI address drops both, never matched by order', () => {
  const o = parseAdlOutput('{"pci":"0000:03:00.0","tempC":60}\n{"pci":"0000:05:00.0","tempC":61}\n{"pci":"0000:03:00.0","tempC":70}\n{"pci":"0000:03:00.0","tempC":80}\n');
  assert.deepEqual(Object.keys(o), ['0000:05:00.0']);
  const nullFirst = parseAdlOutput('{"pci":"0000:03:00.0","tempC":null,"utilPct":null,"powerW":null}\n{"pci":"0000:03:00.0","tempC":70}\n');
  assert.deepEqual(nullFirst, {}, 'a first line with no usable value still makes the address a duplicate');
});
test('parseAdlOutput: values out of range become null, the rest of the line is kept', () => {
  assert.deepEqual(parseAdlOutput('{"pci":"0000:03:00.0","tempC":5,"utilPct":50,"powerW":100}')['0000:03:00.0'], { tempC: null, utilPct: 50, powerW: 100 });
  assert.equal(parseAdlOutput('{"pci":"0000:03:00.0","tempC":150,"utilPct":50}')['0000:03:00.0'].tempC, null);
  assert.deepEqual(parseAdlOutput('{"pci":"0000:03:00.0","tempC":20,"utilPct":101,"powerW":1001}')['0000:03:00.0'], { tempC: 20, utilPct: null, powerW: null });
  assert.deepEqual(parseAdlOutput('{"pci":"0000:03:00.0","tempC":110,"utilPct":0,"powerW":1000}')['0000:03:00.0'], { tempC: 110, utilPct: 0, powerW: 1000 });
  assert.deepEqual(parseAdlOutput('{"pci":"0000:03:00.0","tempC":"hot","utilPct":-1,"powerW":null}'), {}, 'nothing sane: no reading');
});
test('parseAdlOutput: garbage, empty lines and a missing pci are ignored', () => {
  assert.deepEqual(parseAdlOutput(''), {});
  assert.deepEqual(parseAdlOutput(undefined), {});
  assert.deepEqual(parseAdlOutput('not json\n\n{"tempC":70}\n{"pci":5,"tempC":70}\n{"pci":"zz","tempC":70}\n[1]\nnull\n'), {});
  assert.deepEqual(Object.keys(parseAdlOutput('garbage\n{"pci":"0000:03:00.0","tempC":70}\n')), ['0000:03:00.0']);
});
test('parseAdlOutput: the PCI key matches the hwmon and Vulkan form', () => {
  const o = parseAdlOutput('{"pci":"0000:0A:00.0","tempC":70}\n');
  assert.deepEqual(Object.keys(o), [pciKey('0000:0a:00.0')]);
  assert.deepEqual(Object.keys(parseAdlOutput('{"pci":"00000000:0a:00.0","tempC":70}')), [], 'ADL has no domain: only the 4-digit form is read');
  assert.deepEqual(parseAdlOutput('{"pci":"0001:03:00.0","tempC":70}'), {}, 'another domain is never taken for 0000');
  assert.deepEqual(Object.keys(parseAdlOutput('{"pci":"03:00.0","tempC":70}')), ['0000:03:00.0'], 'no domain: 0000');
});
test('readAdlSensors: an exec error, a timeout and a non-zero exit each give {}', async () => {
  const line = '{"pci":"0000:03:00.0","tempC":70}\n';
  assert.deepEqual(await readAdlSensors({ bin: 'x', execFileFn: (b, a, o, cb) => cb(new Error('ENOENT'), '') }), {});
  assert.deepEqual(await readAdlSensors({ bin: 'x', execFileFn: (b, a, o, cb) => cb(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), line) }), {});
  assert.deepEqual(await readAdlSensors({ bin: 'x', execFileFn: (b, a, o, cb) => cb(Object.assign(new Error('exit 3'), { code: 3 }), line) }), {});
  assert.deepEqual(await readAdlSensors({ bin: 'x', execFileFn: () => { throw new Error('boom'); } }), {});
  assert.deepEqual(await readAdlSensors({ execFileFn: () => assert.fail('no bin') }), {});
});
test('readAdlSensors: normal output is parsed, with a 2 s limit', async () => {
  let opts;
  const r = await readAdlSensors({ bin: 'h.exe', execFileFn: (b, a, o, cb) => { opts = o; cb(null, '{"pci":"0000:03:00.0","tempC":70,"utilPct":5,"powerW":30}\n'); } });
  assert.deepEqual(r, { '0000:03:00.0': { tempC: 70, utilPct: 5, powerW: 30 } });
  assert.equal(opts.timeout, 2000);
});
test('mergeSensors: nvidia-smi wins over ADL for the same key', () => {
  const adl = { '0000:03:00.0': { tempC: 50 }, '0000:04:00.0': { tempC: 55 } };
  const nv = { '0000:03:00.0': { tempC: 70 } };
  assert.deepEqual(mergeSensors(adl, {}, nv), { '0000:03:00.0': { tempC: 70 }, '0000:04:00.0': { tempC: 55 } });
});

// ---- Stop while a GPU's worker is waiting to restart: nobody would answer its stop, so the engine ends it itself
class RestartingEngine extends FakeEngine {
  constructor(dev, o) { super(dev, o); this.waiting = false; }
  stopSearch() { this.calls.push(['stop']); if (this.waiting) this.say({ ev: 'stopped', reason: 'stop' }, this.kind || 'puzzle'); }
}
const mkRestart = (n = 2) => {
  const engines = [];
  const pool = new EnginePool({ devices: DEVS.slice(0, n), settings: {}, statsEveryMs: 0, log: () => {}, makeEngine: (d) => { const e = new RestartingEngine(d); engines[d.index] = e; return e; } });
  const events = []; pool.on('event', (m, k) => events.push({ m, k }));
  return { pool, engines, events };
};
const KJ = { qx: '1'.repeat(64), qy: '2'.repeat(64), start: '8000000000', width: '8000000000', dpBits: 8, jumps: Array(3 * 512).fill('1f') };

for (const kind of ['puzzle', 'kangaroo']) {
  test(`Stop while a GPU waits to restart ends the ${kind} search (alone, and beside a healthy GPU)`, async () => {
    const begin = (p) => { if (kind === 'puzzle') p.startSearch(P); else p.startKangaroo(KJ); };
    {
      const { pool, engines, events } = mkRestart(1);
      await pool.start(); await tick(); begin(pool);
      engines[0].waiting = true;                 // its worker died and is waiting to restart
      pool.stopSearch();
      const st = events.filter((e) => e.m.ev === 'stopped'); assert.equal(st.length, 1); assert.equal(st[0].k, kind);
      assert.equal(pool.kind, null);
      assert.ok(pool.gpuList().every((g) => !g.running && g.rate === 0));
      assert.doesNotThrow(() => pool.startVanity(VAN), 'vanity is allowed again');
    }
    {
      const { pool, engines, events } = mkRestart(2);
      await pool.start(); await tick(); begin(pool);
      engines[0].waiting = true;
      pool.stopSearch();
      assert.equal(events.filter((e) => e.m.ev === 'stopped').length, 0, 'the healthy GPU has not answered yet');
      engines[1].say({ ev: 'stopped', reason: 'stop' }, kind);
      const st = events.filter((e) => e.m.ev === 'stopped'); assert.equal(st.length, 1); assert.equal(st[0].k, kind);
      assert.equal(pool.kind, null);
      assert.ok(pool.gpuList().every((g) => !g.running && g.rate === 0));
      assert.doesNotThrow(() => pool.startVanity(VAN));
    }
  });
}

test('a new start clears a leftover _stopping: a late stopped of the old session does not end the new one', async () => {
  for (const start of [(p) => p.startSearch(P), (p) => p.startKangaroo(KJ)]) {
    const { pool, engines, events } = mkRestart(2);
    await pool.start(); await tick();
    pool.startSearch(P);
    pool.stopSearch();                       // both GPUs asked to stop
    engines[1].say({ ev: 'stopped', reason: 'stop' }, 'puzzle');   // one has answered; the other's answer is late
    assert.ok(pool._stopping);
    start(pool);
    assert.equal(pool._stopping, null);
    engines[0].say({ ev: 'stopped', reason: 'stop' }, 'puzzle');
    assert.equal(events.filter((e) => e.m.ev === 'stopped').length, 0, 'the late stopped does not end the new session');
    assert.ok(pool.kind);
  }
});

test('whenStopped: at once with no stop pending; else when the last GPU has answered; else after the timeout', async () => {
  const { pool, engines } = mkRestart(2);
  await pool.start(); await tick();
  let done = false;
  await pool.whenStopped(50);                       // nothing pending: resolves at once
  pool.startSearch(P); pool.stopSearch();
  const w = pool.whenStopped(5000).then(() => { done = true; });
  engines[0].say({ ev: 'stopped', reason: 'stop' }, 'puzzle'); await tick();
  assert.equal(done, false, 'one GPU still has to answer');
  engines[1].say({ ev: 'stopped', reason: 'stop' }, 'puzzle'); await w;
  assert.equal(done, true);
  assert.equal(pool.listenerCount('event'), 1, 'its listener is gone again');
  pool.startSearch(P); pool.stopSearch();          // nobody answers: the timeout lets the start go ahead anyway
  const t0 = Date.now(); await pool.whenStopped(30);
  assert.ok(pool._stopping && Date.now() - t0 >= 25);
});
