'use strict';
// Several GPUs (and the CPU) behind ONE engine interface. EnginePool runs a NativeEngine (one worker process) per enabled GPU
// and looks exactly like a single NativeEngine to everything else (native-glue.js, vanity.js, main.js): the same
// methods, the same 'event' stream, the same `kind`.
//
//   puzzle search: every enabled GPU searches the whole range on its own random chunks (that is how one worker already
//     works: random sampling, no shared cursor), so no range splitting or coordination is needed. Progress is summed;
//     the first hit stops the others.
//   vanity search: every enabled GPU searches; the pool counts keys across GPUs and stops them all once `want` are found
//     (a key found by a second GPU in the same instant is dropped, so exactly `want` keys are reported).
//   a GPU that fails permanently (self-test, driver) is marked failed and the others go on; only when every enabled
//     GPU has failed does the pool report a permanent failure.
//   the CPU is one more device in the list (backend 'cpu', the reserved index -1, settings under the key "cpu"): it takes
//     part in puzzle scans and kangaroo searches like a GPU, sits out vanity searches, and has no temperature sensor.
//   per-GPU settings (enabled, duty) can change at any time, also mid-search.
//
// Pure Node: no Electron imports, the engine factory and the device lister are injectable (tests use fakes).
const { EventEmitter } = require('node:events');
const { execFile } = require('node:child_process');
const os = require('node:os');
const { NativeEngine, ENGINE_TOO_OLD } = require('./native');

// The vanity address search exists only in the CUDA worker; the Vulkan worker (AMD, Intel) runs the puzzle searches.
const canVanity = (g) => (g.backend || 'cuda') === 'cuda';
// Pattern searches also need a worker new enough to say so in 'ready'. One still starting may turn out to be.
const canPatterns = (g) => canVanity(g) && !!g.info && g.info.patterns === true;
const couldRunPatterns = (g) => canVanity(g) && g.enabled && g.state !== 'failed' && (g.state !== 'ready' || canPatterns(g));
const VANITY_NEEDS_CUDA = 'The vanity address search needs an NVIDIA GPU (CUDA). This computer\'s GPUs run the puzzle search through Vulkan, which has no vanity search yet.';
const isCpu = (g) => !!g.cpu;
const label = (g) => (isCpu(g) ? 'CPU' : `GPU ${g.index}`);   // in messages
const CPU_INDEX = -1;   // the CPU's place in the pool: GPU indices (and the settings saved under them) are what they always were
const clampDuty = (n) => (Number.isInteger(n) && n >= 1 && n <= 100 ? n : 100);
// the reasons a GPU can be held off (electron/power-guard.js): on battery, outside search hours, someone using the computer, too hot
const HOLDS = ['battery', 'hours', 'active', 'heat'];

// Asks the worker which devices it can use. Never throws: on any failure it reports device 0 only, or, with
// strict, no device at all (discoverDevices: a worker that finds no GPU must not invent one).
function listDevices(bin, { execFileFn = execFile, timeoutMs = 20000, strict = false } = {}) {
  const fallback = strict ? [] : [{ index: 0, name: 'GPU 0', memMB: 0, pci: '' }];
  return new Promise((resolve) => {
    try {
      execFileFn(bin, ['--list-devices'], { timeout: timeoutMs }, (err, stdout) => {
        try {
          const line = String(stdout || '').split('\n').find((l) => l.includes('"devices"'));
          const devs = line ? JSON.parse(line).devices : null;
          if (Array.isArray(devs) && devs.length && devs.every((d) => Number.isInteger(d.index) && d.index >= 0)) {
            return resolve(devs.map((d) => ({ index: d.index, name: String(d.name || `GPU ${d.index}`), memMB: Number(d.memMB) || 0, pci: String(d.pci || ''),
              integrated: d.integrated === true, vendor: typeof d.vendor === 'string' ? d.vendor.toLowerCase() : '',
              ...(d.cpu === true ? { cpu: true, cores: Math.max(1, Number(d.cores) || 1) } : {}) })));
          }
        } catch { /* fall through */ }
        resolve(fallback);
      });
    } catch { resolve(fallback); }
  });
}

// Every device the workers can use, as one list for EnginePool. The CPU worker adds the processor as the first entry (index
// -1, key "cpu"); it starts switched off when there is a GPU, and on when it is the only device.
// The GPUs, from the two other workers: The CUDA worker (NVIDIA) comes first, so the pool's
// indices, which key the saved per-GPU settings, stay what they were before the Vulkan engine existed. The Vulkan worker
// adds the GPUs CUDA does not have: AMD and Intel, and NVIDIA ones too when CUDA lists none (no CUDA driver). Each
// entry says which worker runs it (bin, backend) and that worker's own device number (device). Saved settings of a
// Vulkan GPU are kept under key "vulkan-<device>", so a launch where CUDA lists nothing cannot hand them to an NVIDIA GPU.
// An integrated GPU starts switched off when there is a discrete one: it draws on the same power budget as the CPU and
// drives the display, so it adds little and makes the desktop sluggish. The user can switch it on in the GPU panel.
const NVIDIA = '10de';
// The OS threads the CPU worker searches with: the count it names in --list-devices ("threads": it knows the physical cores
// and SMT), or, from a worker that says nothing, the logical cores less one so the computer stays usable.
function cpuThreads(cpu) {
  const named = Math.floor(Number(cpu.threads));
  return named >= 1 ? Math.min(named, 256) : Math.max(1, cpu.cores - 1);
}
async function discoverDevices({ cudaBin, vulkanBin, cpuBin, placeholder = true, list = listDevices } = {}) {
  const cuda = cudaBin ? await list(cudaBin, { strict: true }) : [];
  let vk = vulkanBin ? await list(vulkanBin, { strict: true }) : [];
  if (cuda.length) vk = vk.filter((d) => d.vendor !== NVIDIA);
  const all = [
    ...cuda.map((d) => ({ ...d, backend: 'cuda', bin: cudaBin, device: d.index })),
    ...vk.map((d) => ({ ...d, backend: 'vulkan', bin: vulkanBin, device: d.index, key: `vulkan-${d.index}` })),
  ];
  // neither worker found a GPU: the worker that exists says why when it starts (and the app falls back to WebGPU). placeholder: false
  // (an explicit native engine choice) skips that stand-in, so a computer with no GPU searches on the CPU alone.
  if (!all.length && (!cpuBin || placeholder)) {
    if (cudaBin) all.push({ index: 0, name: 'GPU 0', memMB: 0, pci: '', backend: 'cuda', bin: cudaBin, device: 0 });
    else if (vulkanBin) all.push({ index: 0, name: 'GPU 0', memMB: 0, pci: '', backend: 'vulkan', bin: vulkanBin, device: 0 });
  }
  const discrete = all.some((d) => !d.integrated);   // (the CPU is not in this list)
  const gpus = all.map((d, i) => ({ ...d, index: i, ...(d.integrated && discrete ? { defaultEnabled: false } : {}) }));
  if (!cpuBin) return gpus;
  // the processor: if the worker cannot say what it is, a plain "CPU"; a worker that is missing or broken shows as Failed
  const found = await list(cpuBin, { strict: true });
  const cpu = { name: 'CPU', memMB: 0, pci: '', ...(found.find((d) => d.cpu) || found[0] || {}) };
  cpu.cores = Math.max(1, Number(cpu.cores) || os.cpus().length);
  return [{ ...cpu, index: CPU_INDEX, key: 'cpu', cpu: true, backend: 'cpu', bin: cpuBin, device: 0, threads: cpuThreads(cpu), defaultEnabled: !gpus.length }, ...gpus];
}

// Temperature and load from nvidia-smi, keyed by PCI bus id (CUDA's device order can differ from nvidia-smi's).
// nvidia-smi, per GPU (by PCI bus id): temperature, load, power, and, to explain a slow GPU, the reasons the driver gives
// for holding its clock down and the OTHER programs computing on it (ownPids: this app's workers, left out). The extra
// queries are optional: a driver that does not know them changes nothing else.
const run = (execFileFn, args) => new Promise((resolve) => {
  try { execFileFn('nvidia-smi', args, { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout))); } catch { resolve(null); }
});
const num = (v) => (v !== undefined && /^\d+(\.\d+)?$/.test(v) ? Number(v) : null);
async function readGpuSensors({ execFileFn = execFile, ownPids = [] } = {}) {
  const base = await run(execFileFn, ['--query-gpu=pci.bus_id,temperature.gpu,utilization.gpu,power.draw', '--format=csv,noheader,nounits']);
  if (base === null) return {};
  const out = {};
  for (const line of base.split('\n')) {
    const [pci, temp, util, power] = line.split(',').map((x) => x.trim());
    if (!pci) continue;
    out[pci.toLowerCase()] = { tempC: num(temp), utilPct: num(util), powerW: num(power) };
  }
  const clocks = await run(execFileFn, ['--query-gpu=pci.bus_id,clocks_throttle_reasons.active,clocks.sm,clocks.max.sm', '--format=csv,noheader,nounits']);
  for (const line of (clocks || '').split('\n')) {
    const [pci, reasons, sm, max] = line.split(',').map((x) => x.trim());
    const g = pci && out[pci.toLowerCase()];
    if (!g) continue;
    if (!/^0x[0-9a-f]+$/i.test(reasons || '')) continue;   // not the answer to this query
    g.reasons = Number(BigInt(reasons) & 0xffffn); g.clockMHz = num(sm); g.maxClockMHz = num(max);
  }
  const apps = await run(execFileFn, ['--query-compute-apps=gpu_bus_id,pid,process_name', '--format=csv,noheader']);
  if (apps !== null) {
    for (const g of Object.values(out)) g.others = [];
    const own = new Set(ownPids.map(Number));
    for (const line of apps.split('\n')) {
      const [pci, pid, ...name] = line.split(',').map((x) => x.trim());
      const g = pci && out[pci.toLowerCase()];
      if (!g || !/^\d+$/.test(pid || '') || own.has(Number(pid))) continue;
      const n = name.join(',');
      g.others.push({ pid: Number(pid), name: n && !/^\[.*\]$/.test(n) ? n.split(/[\\/]/).pop() : 'another program' });
    }
  }
  return out;
}

// Temperature, load and power of AMD GPUs from Linux's own files (the amdgpu driver; nvidia-smi does not see them), for
// the GPUs the Vulkan worker runs. devices: [{ pci: "0000:64:00.0", integrated }] (pci as discoverDevices gives it).
//   temperature: hwmon temp1_input (the "edge" sensor, m°C); load: gpu_busy_percent; power: hwmon power1_average or
//   power1_input (µW). An integrated GPU reports the power of the whole processor, CPU included, so its power is left out.
// Never throws: a file that is missing or unreadable (another driver, another OS) just leaves that value out.
function readHwmonSensors({ devices = [], fs = require('node:fs'), root = '/sys/bus/pci/devices' } = {}) {
  const out = {};
  const read = (f) => { try { return String(fs.readFileSync(f, 'utf8')).trim(); } catch { return null; } };
  const int = (v) => (v !== null && /^\d+$/.test(v) ? Number(v) : null);
  for (const d of devices) {
    const pci = String(d && d.pci || '').toLowerCase();
    if (!/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(pci)) continue;   // never a path from anything else
    const dir = `${root}/${pci}`;
    let hw = [];
    try { hw = fs.readdirSync(`${dir}/hwmon`).filter((n) => /^hwmon\d+$/.test(n)); } catch { /* no hwmon */ }
    const h = hw.length ? `${dir}/hwmon/${hw[0]}` : null;
    const t = h ? int(read(`${h}/temp1_input`)) : null;
    const busy = int(read(`${dir}/gpu_busy_percent`));
    const uw = h && !d.integrated ? int(read(`${h}/power1_average`)) ?? int(read(`${h}/power1_input`)) : null;
    const s = { tempC: t === null ? null : Math.round(t / 1000), utilPct: busy !== null && busy <= 100 ? busy : null, powerW: uw === null ? null : Math.round(uw / 1e5) / 10 };
    if (s.tempC !== null || s.utilPct !== null || s.powerW !== null) out[pci] = s;
  }
  return out;
}
// AMD GPUs on Windows: native/src/amd_sensors.c (puzzlebox-amdsensors.exe) asks AMD's ADL library and prints one JSON line
// per GPU, { pci, tempC, utilPct, powerW }. parseAdlOutput keeps only sane values (each outside its range becomes null),
// drops a PCI address that appears twice (never guess which), and skips every line it cannot read. -> { [pciKey]: sensors }
const inRange = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
function parseAdlOutput(text) {
  const out = {}, seen = new Set(), dup = new Set();
  for (const line of String(text || '').split('\n')) {
    let o; try { o = JSON.parse(line.trim()); } catch { continue; }
    if (!o || typeof o !== 'object' || typeof o.pci !== 'string') continue;
    // ADL has no PCI domain: only none or 0000 is read, never another domain taken for 0000
    const m = /^(?:0000:)?([0-9a-f]{2}:[0-9a-f]{2}\.[0-7])$/i.exec(o.pci.trim());
    if (!m) continue;
    const key = pciKey(`0000:${m[1]}`);
    // an address seen twice gets no reading, even if its first line had no usable value
    if (seen.has(key)) { dup.add(key); delete out[key]; continue; }
    seen.add(key);
    const s = { tempC: inRange(o.tempC, 20, 110), utilPct: inRange(o.utilPct, 0, 100), powerW: inRange(o.powerW, 0, 1000) };
    if (s.tempC !== null || s.utilPct !== null || s.powerW !== null) out[key] = s;
  }
  return out;
}
// Runs the helper (one run, at most timeoutMs). {} on any failure: no helper, no ADL, a crash, a timeout, garbage.
function readAdlSensors({ execFileFn = execFile, bin, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    try {
      if (!bin) return resolve({});
      execFileFn(bin, [], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        try { resolve(err ? {} : parseAdlOutput(stdout)); } catch { resolve({}); }
      });
    } catch { resolve({}); }
  });
}
// Sensor readings from several sources for the same GPU, later sources winning: the vendor tool (nvidia-smi) over ADL or hwmon.
const mergeSensors = (...layers) => Object.assign({}, ...layers);
// PCI addresses as one key: nvidia-smi writes the domain with 8 digits (00000000:01:00.0), Linux and Vulkan with 4
const pciKey = (p) => String(p || '').toLowerCase().replace(/^0{4}(?=[0-9a-f]{4}:)/, '');

// Plain words for why a searching GPU is slower than it could be, from readGpuSensors. -> [{ level: 'warn'|'info', text }]
// Driver reasons (NVML clock event bits): 0x4 software power cap, 0x8 hardware slowdown, 0x20/0x40 thermal, 0x80 power brake.
const SW_POWER = 0x4, HW_SLOW = 0x8, SW_THERMAL = 0x20, HW_THERMAL = 0x40, HW_BRAKE = 0x80;
function explainSlowdown(s, { appName = 'BTC Puzzle Box' } = {}) {
  if (!s) return [];
  const out = [];
  const others = Array.isArray(s.others) ? s.others : [];
  if (others.length) {
    const names = [...new Set(others.map((o) => o.name))];
    const isUs = names.every((n) => /puzzlebox|puzzle/i.test(n));
    out.push({ level: 'warn', text: isUs
      ? `Another copy of ${appName} (or its search) is also using this GPU, so each gets only part of it.`
      : `Shared: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''} ${names.length === 1 ? 'is' : 'are'} also using this GPU, so the search runs slower.` });
  }
  const r = Number.isInteger(s.reasons) ? s.reasons : 0;
  const clock = s.clockMHz && s.maxClockMHz ? ` (clock ${s.clockMHz} of ${s.maxClockMHz} MHz)` : '';
  if (r & (SW_THERMAL | HW_THERMAL)) out.push({ level: 'warn', text: `Hot${s.tempC != null ? ` at ${s.tempC} °C` : ''}: the GPU is slowing itself down to cool off${clock}. More airflow, or a lower GPU load, helps.` });
  else if (r & (HW_SLOW | HW_BRAKE)) out.push({ level: 'warn', text: `The hardware is holding the GPU back (power or heat)${clock}.` });
  else if (r & SW_POWER) out.push({ level: 'info', text: `Running at its power limit${clock}: normal for laptop GPUs, the speed you see is what it can sustain.` });
  return out;
}

class EnginePool extends EventEmitter {
  // devices: [{index, name, memMB, pci, backend?, bin?, device?, defaultEnabled?}]; settings: { [index]: { enabled, duty } } (missing = enabled, duty from throttle)
  constructor({ bin, args = [], devices, settings = {}, makeEngine, log = console.log, onSettings = () => {}, statsEveryMs = 1000 } = {}) {
    super();
    if (!Array.isArray(devices) || !devices.length) throw new Error('EnginePool needs at least one device');
    this.log = log; this.onSettings = onSettings;
    // dev.bin / dev.device: the worker and its own device number (discoverDevices); a plain list uses bin and index
    // the CPU worker takes no --device: it runs --cpu-threads threads (the logical cores less one) instead
    this.makeEngine = makeEngine || ((dev) => new NativeEngine({ bin: dev.bin || bin,
      args: [...args, ...(isCpu(dev) ? ['--cpu-threads', String(dev.threads || 1)] : ['--device', String(Number.isInteger(dev.device) ? dev.device : dev.index)])],
      log: (l) => log(`[${isCpu(dev) ? 'cpu' : `gpu ${dev.index}`}] ${l}`) }));
    this.globalDuty = 100;
    this.gpus = devices.map((d) => {
      const key = d.key || (d.cpu ? 'cpu' : String(d.index));   // where its saved settings live (discoverDevices)
      const s = settings[key] || {};
      return { ...d, key, enabled: typeof s.enabled === 'boolean' ? s.enabled : d.defaultEnabled !== false, duty: Number.isInteger(s.duty) ? clampDuty(s.duty) : null,
               engine: null, state: 'off', error: null, rate: 0, total: 0n, last: 0n, running: false, sensors: null,
               hold: null, paused: false, smooth: null };   // hold: 'battery' | 'hours' | 'active' | 'heat' | null, held off by the power guard (setHolds); paused: a kangaroo held in place; smooth: Smooth mode's load cap (setSmooth), null = none
    });
    this.kind = null;          // 'puzzle' | 'vanity' | null, like NativeEngine
    this.session = null;       // { kind, params } of the running search
    this.sessionTotal = 0n;    // keys checked this session, all GPUs (monotonic, survives worker restarts)
    this.vanityFound = 0;
    this.info = null; this.permanentError = null; this.closing = false;
    this.waiters = [];
    this.statsEveryMs = statsEveryMs; this._statsTimer = null; this._lastStats = 0;
  }

  // ---------------------------------------------------------------- lifecycle
  start() {
    if (!this.gpus.some((g) => g.enabled)) (this.gpus.find((g) => !isCpu(g)) || this.gpus[0]).enabled = true;   // never zero devices: the first GPU stays on
    for (const g of this.gpus) if (g.enabled) this._spawn(g);
    return this.whenReady();
  }

  _spawn(g) {
    const e = this.makeEngine(g);
    g.engine = e; g.state = 'starting'; g.error = null; g.running = false; g.paused = false; g.rate = 0;
    e.on('event', (m, kind) => this._onEngineEvent(g, m, kind));
    e.start().then((info) => {
      if (g.engine !== e) return;
      g.state = 'ready'; g.info = info;
      if (!this.info) { this.info = this._info(); this._settle(null, this.info); } else this.info = this._info();
      if (this.session && g.enabled && !g.hold) this._startOn(g);     // joined a running search
      this._emitStats(true);
    }).catch(() => { /* reported through the permanent fatal event */ });
  }

  whenReady(timeoutMs = 180000) {
    if (this.info) return Promise.resolve(this.info);
    if (this.permanentError) return Promise.reject(new Error(this.permanentError));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, t: setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error('native engine did not become ready in time')); }, timeoutMs) };
      this.waiters.push(w);
    });
  }
  _settle(err, info) { for (const w of this.waiters.splice(0)) { clearTimeout(w.t); err ? w.reject(err) : w.resolve(info); } }

  _info() {
    const ready = this.gpus.filter((g) => g.state !== 'failed' && g.info);
    const lead = ready.find((g) => !isCpu(g)) || ready[0];   // the page's engine facts come from a GPU when there is one
    const first = lead && lead.info;
    const nGpu = ready.filter((g) => !isCpu(g)).length, withCpu = ready.some(isCpu);
    const count = `${withCpu ? 'CPU' : ''}${withCpu && nGpu ? ' + ' : ''}${nGpu ? `${nGpu} GPU${nGpu > 1 ? 's' : ''}` : ''}`;
    return { ...(first || {}), gpu: ready.length > 1 ? `${count}: ${ready.map((g) => g.name).join(', ')}` : (first ? first.gpu : ''), gpus: this.gpuList(),
             closest: ready.some((g) => g.info.closest === true) };   // the page's closest-call panel: at least one GPU reports it
  }

  async shutdown() {
    this.closing = true; this.session = null; this.kind = null;
    clearInterval(this._statsTimer); this._statsTimer = null;
    await Promise.all(this.gpus.map((g) => (g.engine ? g.engine.shutdown() : null)));
  }
  // for a fast relaunch: kill every worker (they also exit when their stdin closes)
  killAll() { for (const g of this.gpus) { try { g.engine && g.engine.proc && g.engine.proc.kill('SIGTERM'); } catch { /* gone */ } } }

  // ---------------------------------------------------------------- per-GPU settings
  gpuList() {
    return this.gpus.map((g) => ({ index: g.index, key: g.key, name: g.name, memMB: g.memMB, pci: g.pci, enabled: g.enabled, backend: g.backend || 'cuda', cpu: isCpu(g), ...(isCpu(g) ? { threads: g.threads || 1 } : {}), integrated: !!g.integrated, vanity: canVanity(g),
      sitsOut: !!(this.session && this.session.kind === 'vanity' && !canVanity(g)),   // idle: the vanity search is CUDA only
      duty: g.duty === null ? this.globalDuty : g.duty, dutyOwn: g.duty !== null, load: this._duty(g), smooth: g.smooth, defaultDuty: this.globalDuty, state: g.enabled ? g.state : 'disabled', error: g.error,
      rate: g.running && !g.paused ? g.rate : 0, total: g.total.toString(), running: g.running && !g.paused, paused: !!g.paused, sensors: g.sensors, hold: g.hold,
      slow: g.running && !g.paused && !isCpu(g) ? explainSlowdown(g.sensors) : [] }));
  }

  // change = { enabled?: bool, duty?: 1..100 | null (null = follow the global throttle) }
  configure(index, change = {}) {
    const g = this.gpus.find((x) => x.index === index);
    if (!g) throw new Error(`no GPU ${index}`);
    if (change.enabled === false && g.enabled && this.gpus.filter((x) => x.enabled && x.state !== 'failed').length <= 1) {
      throw new Error(this.gpus.some(isCpu) ? 'At least one GPU (or the CPU) must stay enabled.' : 'At least one GPU must stay enabled.');
    }
    if ('duty' in change) {
      if (change.duty !== null && !(Number.isInteger(change.duty) && change.duty >= 1 && change.duty <= 100)) throw new Error('duty must be 1..100');
      g.duty = change.duty;
      if (g.engine && g.state !== 'failed') g.engine.setThrottle(this._duty(g));
    }
    if (change.enabled === true && !g.enabled) {
      g.enabled = true;
      if (!g.engine || g.state === 'failed') this._spawn(g);
      else if (this.session && !g.hold) this._startOn(g);
    } else if (change.enabled === false && g.enabled) {
      g.enabled = false;
      if (g.engine && g.running) { g.running = false; g.paused = false; g.rate = 0; g.engine.stopSearch(); }
    }
    this.onSettings(this.settings());
    this._emitStats(true);
    return this.gpuList();
  }
  settings() { const s = {}; for (const g of this.gpus) s[g.key] = { enabled: g.enabled, ...(g.duty === null ? {} : { duty: g.duty }) }; return s; }

  // the load a GPU runs at: its own setting (or the global one), under Smooth mode's cap
  _duty(g) { const d = g.duty === null ? this.globalDuty : g.duty; return g.smooth ? Math.min(d, g.smooth) : d; }
  // Smooth mode (electron/smooth.js): caps = { [gpu index]: 1..100 | null }; a GPU not named keeps its cap. Applied at
  // once to a running GPU, like a change of its load. True when something changed.
  setSmooth(caps = {}) {
    let changed = false;
    for (const g of this.gpus) {
      if (!(g.index in caps)) continue;
      const c = Number.isInteger(caps[g.index]) && caps[g.index] >= 1 && caps[g.index] < 100 ? caps[g.index] : null;
      if (c === g.smooth) continue;
      const before = this._duty(g);
      g.smooth = c; changed = true;
      if (g.engine && g.state !== 'failed' && this._duty(g) !== before) g.engine.setThrottle(this._duty(g));
    }
    if (changed) this._emitStats(true);
    return changed;
  }
  // a separate worker on the GPU with this index, for the benchmark (electron/benchmark.js); the caller shuts it down
  benchEngine(index) {
    const g = this.gpus.find((x) => x.index === index);
    if (!g) throw new Error(`no GPU ${index}`);
    return this.makeEngine(g);
  }
  setThrottle(n) {
    if (!(Number.isInteger(n) && n >= 1 && n <= 100)) return;
    this.globalDuty = n;
    for (const g of this.gpus) if (g.engine && g.duty === null && g.state !== 'failed') g.engine.setThrottle(this._duty(g));
    this._emitStats(true);
  }

  // A hold (electron/power-guard.js: on battery, outside search hours, someone using the computer, or too hot) stops a GPU's work for now and starts it again when the hold
  // lifts. A kangaroo search is paused in place instead (NativeEngine.pause): its herd stays in GPU memory, because a
  // fresh herd would lose every walk since its last distinguished point, which on a big puzzle is nearly all of them. Unlike switching a GPU off, nothing is saved and the search goes on: with the other GPUs, or, if every GPU is
  // held, it waits. holds = { [gpu index]: one of HOLDS | null }; a GPU not named keeps its hold.
  setHolds(holds = {}) {
    let changed = false;
    for (const g of this.gpus) {
      if (!(g.index in holds)) continue;
      const r = HOLDS.includes(holds[g.index]) ? holds[g.index] : null;
      if (r === g.hold) continue;
      g.hold = r; changed = true;
      if (r && g.engine && g.running && !g.paused) {
        g.rate = 0;
        if (this.session && this.session.kind === 'kangaroo' && typeof g.engine.pause === 'function' && g.engine.pause()) g.paused = true;
        else { g.running = false; g.engine.stopSearch(); }
      } else if (!r && g.paused) { g.paused = false; if (g.engine) g.engine.resume(); }
      else if (!r && this.session && g.enabled && g.engine && g.state === 'ready' && !g.running) this._startOn(g);
    }
    if (changed) this._emitStats(true);
    return changed;
  }

  // GPUs that can take part in a search right now
  _active() { return this.gpus.filter((g) => g.enabled && g.engine && g.state === 'ready' && !g.hold); }

  // ---------------------------------------------------------------- searches
  startSearch(params) {
    if (this.kind === 'vanity') throw new Error('A vanity address search is running. Stop it first: the GPU runs one search at a time.');
    // validate once, with the same rules as a single engine (throws on bad input before any GPU is touched)
    const probe = new NativeEngine({ bin: 'x', log: () => {} }); probe.startSearch({ ...params, throttle: 100 });
    this.kind = 'puzzle'; this.session = { kind: 'puzzle', params }; this._resetSession();
    const active = this._active();
    if (!active.length && this.gpus.every((g) => !g.enabled || g.state === 'failed')) throw new Error('No GPU is available.');
    for (const g of active) this._startOn(g);
    this._ensureStats();
  }

  // Kangaroo: every enabled GPU walks its own kangaroos with the same parameters; the KangarooRunner (main process)
  // collects every GPU's distinguished points in one store. k = NativeEngine.startKangaroo parameters.
  startKangaroo(k) {
    if (this.kind === 'vanity') throw new Error('A vanity address search is running. Stop it first: the GPU runs one search at a time.');
    const probe = new NativeEngine({ bin: 'x', log: () => {} }); probe.startKangaroo(k, 100);   // validates; throws on bad input
    this.kind = 'kangaroo'; this.session = { kind: 'kangaroo', k }; this._resetSession();
    const active = this._active();
    if (!active.length && this.gpus.every((g) => !g.enabled || g.state === 'failed')) throw new Error('No GPU is available.');
    for (const g of active) this._startOn(g);
    this._ensureStats();
  }
  // kangaroos `indices` of GPU `gpu` merged with their own kind: start them again
  reseed(gpu, indices) { const g = this.gpus.find((x) => x.index === gpu); if (g && g.engine && g.running) g.engine.reseed(indices); }
  // kangaroos per GPU, once a GPU is ready (threads * 32): the runner sizes the walk from the total
  kangaroosPerGpu() { return this.gpus.filter((g) => g.enabled && g.state === 'ready' && g.info).map((g) => ({ index: g.index, kangaroos: (g.info.threads || 0) * 32 })); }

  startVanity(plan, throttle) {
    if (this.kind === 'puzzle') throw new Error('The puzzle search is running. Stop it first: the GPU runs one search at a time.');
    if (this.kind === 'vanity') throw new Error('A vanity search is already running.');
    const probe = new NativeEngine({ bin: 'x', log: () => {} }); probe.startVanity(plan, 100);   // validates; throws on bad input
    if (!this.gpus.some((g) => canVanity(g) && g.enabled && g.state !== 'failed')) throw new Error(VANITY_NEEDS_CUDA);
    if (plan.mode === 'dfa' && !this.gpus.some(couldRunPatterns)) throw new Error(ENGINE_TOO_OLD);
    if (Number.isInteger(throttle)) this.globalDuty = clampDuty(throttle);
    this.kind = 'vanity'; this.session = { kind: 'vanity', plan }; this._resetSession(); this.vanityFound = 0;
    for (const g of this._active()) this._startOn(g);
    this._ensureStats();
  }

  _resetSession() {
    this.sessionTotal = 0n;
    this._stopping = null;   // a late 'stopped' from the old session must not end this one
    for (const g of this.gpus) { g.total = 0n; g.last = 0n; g.rate = 0; g.running = false; g.paused = false; }
  }

  _startOn(g) {
    const s = this.session; if (!s || !g.engine) return;
    if (s.kind === 'vanity' && !canVanity(g)) return;   // the Vulkan engine has no vanity search: this GPU sits it out
    if (s.kind === 'vanity' && s.plan.mode === 'dfa' && !canPatterns(g)) {   // an old worker is never sent a pattern search
      if (!this.gpus.some((x) => x.running) && !this.gpus.some(couldRunPatterns)) this._refuseVanity(ENGINE_TOO_OLD);
      return;
    }
    g.last = 0n; g.running = true;
    try {
      if (s.kind === 'puzzle') g.engine.startSearch({ ...s.params, throttle: this._duty(g) });
      else if (s.kind === 'kangaroo') g.engine.startKangaroo(s.k, this._duty(g));
      else g.engine.startVanity({ ...s.plan, want: Math.max(1, s.plan.want - this.vanityFound) }, this._duty(g));
    } catch (e) { g.running = false; this.log(`[${isCpu(g) ? 'cpu' : `gpu ${g.index}`}] could not start: ${e.message}`); }
  }

  // no GPU runs the pattern search and none can still join it: it ends here, or it would sit on "Searching" for ever
  _refuseVanity(msg) {
    this.session = null; this.kind = null;
    this.log(`vanity search refused: ${msg}`);
    this.emit('event', { ev: 'stopped', kind: 'vanity', reason: 'refused', found: this.vanityFound, msg }, 'vanity');
  }

  stopSearch() {
    const s = this.session; this.session = null;
    const running = this.gpus.filter((g) => g.running && g.engine);
    if (!running.length && s) {
      // a search with no GPU at work (every GPU held by the power guard, or none left): it ends here, at once
      this.kind = null; this._stopping = null;
      this.emit('event', { ev: 'stopped', reason: 'stop', ...(s.kind === 'vanity' ? { kind: 'vanity', found: this.vanityFound } : {}), ...(s.kind === 'kangaroo' ? { kind: 'kangaroo' } : {}),
                           total: this.sessionTotal.toString() }, s.kind);
      this._emitStats(true);
      return;
    }
    if (!running.length) {
      // nothing to wait for: answer like an idle worker would
      this.kind = null;
      for (const g of this.gpus) if (g.engine && g.state === 'ready') { g.engine.stopSearch(); break; }
      if (!this.gpus.some((g) => g.engine && g.state === 'ready')) this.emit('event', { ev: 'stopped', reason: 'idle', ...(s && s.kind === 'vanity' ? { kind: 'vanity' } : {}) }, s ? s.kind : null);
      return;
    }
    this._stopping = { kind: s ? s.kind : this.kind, waiting: new Set(running.map((g) => g.index)) };
    for (const g of running) g.engine.stopSearch();
  }

  // Resolves once a pending Stop has been answered by every GPU (at once when none is pending), or after `ms` anyway.
  // A start must not overtake a stop: the old session's late 'stopped' would end the new one (a reloaded page that
  // auto-starts right after the reload's stop). Every place that clears _stopping either emits an event or is a start.
  whenStopped(ms = 3000) {
    if (!this._stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.off('event', check); resolve(); };
      const check = () => { if (!this._stopping) done(); };
      const t = setTimeout(done, ms); t.unref?.();
      this.on('event', check);
    });
  }

  // ---------------------------------------------------------------- events from one GPU
  _onEngineEvent(g, m, kind) {
    if (this.closing && m.ev !== 'hit') return;   // quitting: the launch that was still running may hold the key
    switch (m.ev) {
      case 'ready': return;   // handled by start()'s promise
      case 'progress': {
        const t = (() => { try { return BigInt(m.total); } catch { return null; } })();
        if (t === null || !g.running) return;
        const delta = t >= g.last ? t - g.last : t;   // lower than before: this worker restarted and counts from 0 again
        g.last = t; g.total += delta; this.sessionTotal += delta;
        g.rate = Number(m.rate) > 0 ? Number(m.rate) : 0;
        const rate = this._active().filter((x) => x.running).reduce((a, x) => a + x.rate, 0);
        const out = { ...m, total: this.sessionTotal.toString(), rate, gpu: g.index };
        if (m.kind === 'vanity') out.found = this.vanityFound;
        this.emit('event', out, kind);
        this._emitStats(false);
        return;
      }
      case 'dp': case 'kready':
        if (!g.running) return;
        this.emit('event', { ...m, gpu: g.index }, kind);
        return;
      case 'kprogress': {
        const t = (() => { try { return BigInt(m.jumps); } catch { return null; } })();
        if (t === null || !g.running) return;
        const delta = t >= g.last ? t - g.last : t;
        g.last = t; g.total += delta; this.sessionTotal += delta;
        g.rate = Number(m.rate) > 0 ? Number(m.rate) : 0;
        // every GPU in the search, paused ones too: a worker's speed is its average over 15 s, pauses included
        const rate = this.gpus.filter((x) => x.running && x.engine).reduce((a, x) => a + x.rate, 0);
        this.emit('event', { ...m, gpu: g.index, gpuJumps: g.total.toString(), jumps: this.sessionTotal.toString(), rate }, kind);
        this._emitStats(false);
        return;
      }
      case 'hit': {
        // the first hit ends the search everywhere; the page verifies it independently before claiming
        g.running = false; g.paused = false;
        const others = this.gpus.filter((x) => x !== g && x.running && x.engine);
        this.session = null; this.kind = null;
        for (const x of others) { x.running = false; x.paused = false; x.engine.stopSearch(); }
        this._stopping = null;
        this.emit('event', { ...m, gpu: g.index }, kind);
        return;
      }
      case 'vhit': {
        if (!this.session || this.session.kind !== 'vanity') return;
        if (this.vanityFound >= this.session.plan.want) return;   // already have enough: a key found in the same instant elsewhere
        this.vanityFound++;
        this.emit('event', { ...m, n: this.vanityFound, gpu: g.index }, kind);
        if (this.vanityFound >= this.session.plan.want) {
          const plan = this.session.plan;
          this.session = null;
          const running = this.gpus.filter((x) => x.running && x.engine);
          this._stopping = { kind: 'vanity', done: true, waiting: new Set(running.map((x) => x.index)) };
          for (const x of running) x.engine.stopSearch();
          if (!running.length) this._finishStop();
          void plan;
        }
        return;
      }
      case 'stopped': {
        const wasRunning = g.running; g.running = false; g.paused = false; g.rate = 0;
        if (this._stopping && this._stopping.waiting.has(g.index)) {
          this._stopping.waiting.delete(g.index);
          if (!this._stopping.waiting.size) this._finishStop();
          return;
        }
        // a worker finished on its own (vanity 'done' for its share, or 'idle'): if nothing else runs, the session is over
        if (wasRunning && this.session && !this.gpus.some((x) => x.running)) {
          if (this.session.kind === 'vanity' && m.reason === 'done' && this.vanityFound < this.session.plan.want) {
            for (const x of this._active()) this._startOn(x);   // its share was found but the total is not reached yet
            return;
          }
          const k = this.session.kind; this.session = null; this.kind = null;
          this.emit('event', { ...m, ...(k === 'vanity' ? { kind: 'vanity', found: this.vanityFound } : {}) }, k);
        }
        return;
      }
      case 'fatal': {
        if (m.permanent) {
          g.state = 'failed'; g.error = m.msg; g.running = false; g.paused = false; g.rate = 0;
          if (this._stopping && this._stopping.waiting.delete(g.index) && !this._stopping.waiting.size) this._finishStop();
          const alive = this.gpus.some((x) => x.enabled && x.state !== 'failed');
          this._emitStats(true);
          if (!alive) {
            this.permanentError = this.gpus.length > 1 ? `every GPU failed (${this.gpus.map((x) => `${isCpu(x) ? 'CPU' : x.index}: ${x.error || 'disabled'}`).join('; ')})` : m.msg;
            this._settle(new Error(this.permanentError));
            this.session = null; this.kind = null;
            this.emit('event', { ev: 'fatal', msg: this.permanentError, permanent: true }, kind);
          } else {
            this.emit('event', { ev: 'status', msg: `${label(g)} (${g.name}) stopped working and was taken out: ${m.msg}. The ${isCpu(g) ? '' : 'other '}GPUs carry on.` }, kind);
          }
          return;
        }
        this.emit('event', { ...m, msg: this.gpus.length > 1 ? `${label(g)}: ${m.msg}` : m.msg, gpu: g.index }, kind);
        return;
      }
      default:
        this.emit('event', { ...m, ...(this.gpus.length > 1 && typeof m.msg === 'string' ? { msg: `${label(g)}: ${m.msg}` } : {}), gpu: g.index }, kind);
    }
  }

  _finishStop() {
    const st = this._stopping; this._stopping = null;
    const k = st ? st.kind : this.kind;
    this.kind = null;
    this.emit('event', { ev: 'stopped', reason: st && st.done ? 'done' : 'stop', ...(k === 'vanity' ? { kind: 'vanity', found: this.vanityFound } : {}), ...(k === 'kangaroo' ? { kind: 'kangaroo' } : {}),
                         total: this.sessionTotal.toString() }, k);
    this._emitStats(true);
  }

  // ---------------------------------------------------------------- per-GPU stats for the UI
  _ensureStats() {
    if (this._statsTimer || !this.statsEveryMs) return;
    this._statsTimer = setInterval(() => this._emitStats(true), Math.max(500, this.statsEveryMs));
    this._statsTimer.unref?.();
  }
  _emitStats(force) {
    const now = Date.now();
    if (!force && now - this._lastStats < this.statsEveryMs) return;
    this._lastStats = now;
    this.emit('event', { ev: 'gpus', gpus: this.gpuList(), globalDuty: this.globalDuty }, null);
  }
  // pids of this app's own workers (left out of 'other programs on this GPU')
  ownPids() { return this.gpus.map((g) => g.engine && g.engine.proc && g.engine.proc.pid).filter(Number.isInteger); }
  setSensors(byPci) {
    let changed = false;
    const by = {}; for (const [k, v] of Object.entries(byPci || {})) by[pciKey(k)] = v;
    for (const g of this.gpus) { const s = g.pci && by[pciKey(g.pci)]; if (s) { g.sensors = s; changed = true; } }
    if (changed) this._emitStats(true);
  }
}

module.exports = { EnginePool, listDevices, discoverDevices, readGpuSensors, readHwmonSensors, parseAdlOutput, readAdlSensors, mergeSensors, pciKey, explainSlowdown };
