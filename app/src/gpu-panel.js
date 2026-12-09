// GPU panel (desktop app, native engine): a CPU block first (when the CPU worker is there), then a GPUs block with one row per GPU with on/off, duty, live speed, keys checked and, when
// the driver gives them (nvidia-smi for NVIDIA, amdgpu's files for AMD on Linux), temperature, load and power. Talks only to window.puzzleboxNative (gpus, setGpu, on).
// Everything from the driver is shown with textContent, never as HTML.

const DUTIES = [["", "Default"], ["100", "100%"], ["75", "75%"], ["50", "50%"], ["25", "25%"]];
const STATE_TEXT = { ready: "Ready", starting: "Starting…", failed: "Failed", disabled: "Off", off: "Off" };
const fmtRate = (r) => (r >= 1e9 ? `${(r / 1e9).toFixed(2)} G/s` : r >= 1e6 ? `${(r / 1e6).toFixed(1)} M/s` : r > 0 ? `${Math.round(r / 1e3)} k/s` : "—");
const fmtCount = (s) => { try { return BigInt(s).toLocaleString(); } catch { return "0"; } };

// the GPUs block's count: "2 GPUs", "1 GPU" (the CPU has its own block and is not counted)
export const countText = (gpus) => {
  const n = gpus.filter((g) => !g.cpu).length;
  return n ? `${n} GPU${n === 1 ? "" : "s"}` : "";
};
// "CPU · <model> · <N> threads", or "<index> · <name>" with a Vulkan suffix for the GPUs that run through it
export const rowName = (g) => (g.cpu
  ? `CPU · ${g.name} · ${g.threads || 1} thread${(g.threads || 1) === 1 ? "" : "s"}`
  : `${g.index} · ${g.name}${g.backend === "vulkan" ? " · Vulkan" : ""}`);

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

export const initGpuPanel = async (api = globalThis.puzzleboxNative, root = document.getElementById("gpu-panel")) => {
  if (!api || typeof api.gpus !== "function" || !root) return null;
  const list = root.querySelector("#gpu-list"), cpuList = root.querySelector("#cpu-list") || list;   // the CPU block and the GPUs block
  const cpuGroup = root.querySelector("#cpu-group"), gpuGroup = root.querySelector("#gpu-group"), note = root.querySelector("#gpu-note");
  const rows = new Map();
  let busy = false;

  const setNote = (msg, bad = false) => { note.textContent = msg || ""; note.classList.toggle("bad", !!bad); };
  const change = async (o) => {
    busy = true;
    try { render(await api.setGpu(o)); setNote(""); }
    catch (e) { setNote(String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), true); refresh(); }
    finally { busy = false; }
  };

  const rowFor = (g) => {
    if (rows.has(g.index)) return rows.get(g.index);
    const r = el("li", "gpu-row");
    const head = el("div", "gpu-head");
    const on = el("input"); on.type = "checkbox"; on.className = "gpu-on"; on.setAttribute("aria-label", g.cpu ? "Use CPU" : `Use GPU ${g.index}`);
    on.addEventListener("change", () => change({ index: g.index, enabled: on.checked }));
    const name = el("span", "gpu-name"), badge = el("span", "gpu-state");
    const duty = el("select", "gpu-duty"); duty.setAttribute("aria-label", g.cpu ? "CPU load" : `GPU load for GPU ${g.index}`);
    for (const [v, t] of DUTIES) { const o = el("option", "", t); o.value = v; duty.append(o); }
    duty.title = `${g.cpu ? "CPU" : "GPU"} load: the share of time this ${g.cpu ? "CPU" : "GPU"} spends searching. Default follows the default GPU load in Options.`;
    duty.addEventListener("change", () => change({ index: g.index, duty: duty.value === "" ? null : Number(duty.value) }));
    const lab = el("label", "gpu-label"); lab.append(on, name);
    head.append(lab, badge, duty);
    const stats = el("div", "gpu-stats");
    const rate = el("span", "gpu-rate"), total = el("span", "gpu-total"), err = el("div", "gpu-error"), slow = el("div", "gpu-slow");
    stats.append(rate, total);
    r.append(head, stats, slow, err);
    (g.cpu ? cpuList : list).append(r);
    const parts = { r, on, name, badge, duty, rate, total, err, slow };
    rows.set(g.index, parts);
    return parts;
  };

  const render = (gpus) => {
    if (!Array.isArray(gpus)) return;
    root.hidden = false;
    root.querySelector("#gpu-count").textContent = countText(gpus);
    if (cpuGroup) cpuGroup.hidden = !gpus.some((g) => g.cpu);
    if (gpuGroup) gpuGroup.hidden = !gpus.some((g) => !g.cpu);
    gpus = [...gpus].sort((a, b) => (b.cpu ? 1 : 0) - (a.cpu ? 1 : 0));   // the CPU first
    for (const g of gpus) {
      const p = rowFor(g);
      p.name.textContent = rowName(g);
      if (document.activeElement !== p.on) p.on.checked = !!g.enabled;
      p.on.disabled = busy;
      // held by the power guard (electron/power-guard.js): on battery, cooling down, or When to search; a searching GPU
      // under Smooth mode (electron/smooth.js) shows the load it holds
      const st = g.running ? "searching" : g.enabled && g.hold ? `hold-${g.hold}` : g.enabled && g.sitsOut && g.state === "ready" ? "no-vanity" : g.state;
      const temp = g.sensors && g.sensors.tempC != null ? `: ${g.sensors.tempC} °C` : "";
      p.badge.textContent = st === "searching" ? (g.smooth ? `Searching · smooth ${g.load}%` : "Searching") : st === "no-vanity" ? "Idle: vanity is CUDA only" : st === "hold-battery" ? "Paused: on battery" : st === "hold-hours" ? "Waiting: outside search hours" : st === "hold-active" ? "Waiting: computer in use" : st === "hold-heat" ? `Cooling down${temp}` : STATE_TEXT[st] || st;
      p.badge.dataset.state = st;
      if (document.activeElement !== p.duty) p.duty.value = g.dutyOwn ? String(g.duty) : "";
      const def = Number.isInteger(g.defaultDuty) ? g.defaultDuty : g.dutyOwn ? null : g.duty;   // the default GPU load (Options)
      p.duty.options[0].textContent = def === null ? "Default" : `Default (${def}%)`;
      p.rate.textContent = g.running ? fmtRate(g.rate) : "—";
      p.total.textContent = `${fmtCount(g.total)} checked`;
      p.err.textContent = g.state === "failed" && g.error ? g.error : "";
      // why a searching GPU is slower than it could be (electron/engine-pool.js explainSlowdown): plain text only
      const slow = Array.isArray(g.slow) ? g.slow.filter((x) => x && typeof x.text === "string") : [];
      p.slow.textContent = slow.map((x) => x.text).join(" ");
      p.slow.dataset.level = slow.some((x) => x.level === "warn") ? "warn" : "info";
      p.r.classList.toggle("is-off", !g.enabled);
    }
  };

  const refresh = async () => { try { render(await api.gpus()); } catch { /* the engine is restarting */ } };
  api.on((m) => { if (m && m.ev === "gpus") render(m.gpus); });
  await refresh();
  return { render, refresh };
};
