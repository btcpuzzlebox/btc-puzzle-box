// System information for the capability-refusal panel.
//
// WHY THIS EXISTS. A refusal arrived as a screenshot reading "nvidia · ampere · chrome", a failed
// test, and "timed out after 25s in mapAsync". Everything needed to act on it was missing: which
// Windows, which Chrome, whether that adapter was the discrete card or the integrated one, and
// whether the limits looked like D3D12 or Vulkan. Some of it was already being logged to the
// console (main.js), where no screenshot will ever capture it.
//
// NOTHING IS COLLECTED UNTIL A REFUSAL. Ordinary visitors never reach this file, so they never
// trigger a high-entropy user-agent request and never pay for the second adapter probe. That is a
// deliberate choice rather than a consequence of where the code sits.
//
// NOTHING IS TRANSMITTED. This renders to the panel and, if the user presses the button, to their
// own clipboard. The privacy policy says the site sends nothing during ordinary use and that
// remains true.
//
// EVERY FIELD IS OPTIONAL AND EVERY READ IS GUARDED. getHighEntropyValues and deviceMemory are
// Chromium-only, adapter.info is empty on Firefox, and browserName() had to be wrapped in a total
// try/catch once because a hostile getter on navigator.brave threw and disabled the Start button
// (src/webgpu.js:168). A diagnostics collector that can throw would break the one screen whose job
// is explaining a failure.

// Read a possibly-throwing property without letting it take the collector down.
const safe = (fn, fallback = null) => { try { const v = fn(); return v === undefined ? fallback : v; } catch { return fallback; } };

// Async needs its own, and the difference is not cosmetic: safe() returns whatever fn() returns, so
// for an async call it hands back a PENDING PROMISE and the try/catch has already exited by the
// time that promise rejects. The rejection then escapes as an unhandled error. Caught by the suite
// on getHighEntropyValues, which a browser is entitled to refuse.
const safeAsync = async (fn, fallback = null) => {
  try { const v = await fn(); return v === undefined ? fallback : v; } catch { return fallback; }
};

// The compute limits that actually differ between backends and devices. Not the whole limit set:
// this is the subset the project has needed. maxComputeWorkgroupsPerDimension is the one the
// dispatch cap reasons about, maxStorageBufferBindingSize separates desktop from mobile (2 GB
// against 128 MB on Adreno), and maxComputeInvocationsPerWorkgroup bounds the workgroup size.
const LIMIT_KEYS = [
  "maxComputeInvocationsPerWorkgroup",
  "maxComputeWorkgroupSizeX",
  "maxComputeWorkgroupsPerDimension",
  "maxComputeWorkgroupStorageSize",
  "maxStorageBufferBindingSize",
  "maxBufferSize",
];

// Ask for the other power preference and see whether a different GPU answers.
//
// This is the only genuinely new probe here, and it exists because the integrated-GPU hazard has
// been hit twice and diagnosed by arithmetic both times: a GTX 1660 Super reading 2.5 MK/s and an
// RTX 3090 reading about 1.5, each identified as "that must be the iGPU" by scaling per-CU figures
// rather than by evidence. powerPreference is only a hint the browser may ignore, so the useful
// question is not what we asked for, it is whether a second, different adapter exists at all.
//
// TIME-BOXED, and that is not defensive padding. This panel is most often rendered on a machine
// whose GPU process is in trouble, including the RESULT_CODE_HUNG case where nothing rejects and
// nothing returns. requestAdapter hanging there would leave the whole report unresolved, so the
// copy button would never appear on exactly the device whose report is worth the most. Running out
// of time costs a line of the report; hanging costs the report.
// The budget is for the WHOLE probe rather than per call, because there are two calls and the
// number that matters is how long the user waits for the copy button, not how long each request
// gets. A per-call budget would quietly double it.
const PROBE_BUDGET_MS = 5_000;
// Reading cache names is a metadata lookup, so a healthy browser answers instantly.
const CACHE_BUDGET_MS = 1_000;
const withDeadline = (promise, deadline) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  const done = (v) => { clearTimeout(t); resolve(v); };
  promise.then(done, () => done(null));
});

const probeOtherAdapters = async (currentInfo) => {
  if (typeof navigator === "undefined" || !navigator.gpu) return null;
  const seen = [];
  const deadline = Date.now() + PROBE_BUDGET_MS;
  for (const pref of ["low-power", "high-performance"]) {
    const a = await safeAsync(
      () => withDeadline(Promise.resolve(navigator.gpu.requestAdapter({ powerPreference: pref })), deadline),
      null,
    );
    if (!a) continue;
    // Guarded, because adapter.info can be a throwing getter and this read is inside the probe
    // rather than the main collector. The suite caught it here first.
    const i = safe(() => a.info, null) || {};
    seen.push({
      preference: pref,
      // Deduplicated, because Safari reports description, vendor, architecture AND device all as
      // the same string. Without this the probe printed "apple / apple / apple", which reads like
      // a bug in the report rather than a property of the browser. The main GPU line already
      // dedupes for the same reason; this one did not, and a real Safari run is what showed it.
      label: [...new Set([i.description, i.vendor, i.architecture].filter(Boolean))].join(" / ")
             || "unnamed",
      fallback: Boolean(a.isFallbackAdapter),
    });
  }
  if (!seen.length) return null;
  const labels = new Set(seen.map((s) => s.label));
  return { adapters: seen, multiple: labels.size > 1, current: currentInfo };
};

export const collectDiagnostics = async ({ adapter = null, coordinator = null, context = null } = {}) => {
  const d = { collectedAt: new Date().toISOString() };

  // Whatever the panel is already showing: the adapter line, the failed test and the reason. It is
  // carried into the report so one paste is the whole story. Pasting a system profile that does not
  // say WHICH test failed would be a worse bug report than the screenshot it replaces.
  // trimEnd because a driver error can end with a newline, which the formatter would otherwise
  // indent into a stray blank line in the pasted block. Seen in the Adreno reports, where Dawn's
  // multi-line VK_ERROR_UNKNOWN text ends with one.
  d.context = context ? String(context).trimEnd() : null;

  // --- browser and OS -----------------------------------------------------------------------
  const uad = safe(() => navigator.userAgentData, null);
  d.userAgent = safe(() => navigator.userAgent, null);
  if (uad) {
    // Low entropy is synchronous and always allowed.
    d.platformHint = safe(() => uad.platform, null);
    d.mobile = safe(() => uad.mobile, null);
    // High entropy is a request that can be refused or simply absent. Chromium-only.
    const hints = await safeAsync(
      () => uad.getHighEntropyValues(["platform", "platformVersion", "architecture", "bitness", "uaFullVersion", "model"]),
      null,
    );
    if (hints) {
      d.os = hints.platform || null;
      d.osVersion = hints.platformVersion || null;
      d.architecture = hints.architecture || null;
      d.bitness = hints.bitness || null;
      d.browserVersion = hints.uaFullVersion || null;
      d.model = hints.model || null;
    }
  }
  // Firefox and Safari have no userAgentData at all, so the UA string is the only source there.
  // Deliberately not parsed into fields: a wrong parse reads as fact, whereas the raw string is
  // obviously raw and a human can read it.

  // --- which build produced this report -------------------------------------------------------
  // Read from the live cache name, exactly as the footer badge does (showBuildVersion in main.js):
  // sw.js names its cache `puzzlecrack-<VERSION>` and `activate` deletes every other one, so the
  // name that survives IS the generation serving this page.
  //
  // ADDED AFTER A REPORT ARRIVED THAT NOBODY COULD DATE. Two reports came in from one Adreno 740
  // fourteen minutes apart, byte-identical apart from the timestamp, and the second landed 2m25s
  // after a deploy that changed the very panel it was reporting on. There was no way to tell from
  // the report which of the two builds the user had actually seen, which is the one question that
  // mattered. This project already calls a stale service-worker cache on a test device "the
  // recurring gotcha", and the footer badge exists for it; the thing that actually travels to the
  // developer had no such marker.
  //
  // Absent on a first visit, before the service worker has installed anything. That reads
  // "unavailable", which is honest: there genuinely is no cached generation yet.
  //
  // TIME-BOXED FOR THE SAME REASON THE ADAPTER PROBE IS, and this one is not theoretical: the
  // first draft awaited caches.keys() unbounded, and a browser where that call did not settle left
  // collectDiagnostics unresolved, so the panel got NO system line and NO copy button at all. The
  // rule this file already states applies here too. Running out of time costs a line of the
  // report; hanging costs the report. One second is generous for reading cache names.
  d.build = await safeAsync(async () => {
    const keys = await withDeadline(
      Promise.resolve(globalThis.caches?.keys()), Date.now() + CACHE_BUDGET_MS);
    return keys?.find((k) => k.startsWith("puzzlecrack-"))?.replace("puzzlecrack-", "") ?? null;
  }, null);

  // --- machine ------------------------------------------------------------------------------
  d.logicalCores = safe(() => navigator.hardwareConcurrency, null);
  d.memoryGB = safe(() => navigator.deviceMemory, null);          // Chromium-only, coarse by design
  d.devicePixelRatio = safe(() => globalThis.devicePixelRatio, null);
  d.screen = safe(() => `${screen.width}x${screen.height}`, null);

  // --- the GPU we actually got ---------------------------------------------------------------
  if (adapter) {
    const i = safe(() => adapter.info, null) || {};
    d.gpu = {
      vendor: i.vendor || null,
      architecture: i.architecture || null,
      device: i.device || null,
      description: i.description || null,
      // A fallback adapter is SwiftShader, i.e. software. It would explain a catastrophically slow
      // reading outright, and today nothing surfaces it anywhere.
      isFallback: safe(() => Boolean(adapter.isFallbackAdapter), null),
      features: safe(() => [...adapter.features].sort(), null),
      limits: safe(() => Object.fromEntries(LIMIT_KEYS.map((k) => [k, adapter.limits?.[k] ?? null])), null),
    };
  }

  // --- where the search had got to ------------------------------------------------------------
  // The dispatch size and the rate together are the fossil check in CLAUDE.md: dividing one by the
  // other says whether a device is settled, pinned at the cap, or throttling.
  if (coordinator) {
    d.search = {
      keysPerDispatch: safe(() => coordinator.keysPerDispatch, null),
      lastRate: safe(() => coordinator.currentRate(), null),
      totalChecked: safe(() => String(coordinator.totalChecked), null),
    };
  }

  d.adapterProbe = await probeOtherAdapters(d.gpu || null);
  return d;
};

// Render for a human to paste into a bug report. Never prints "undefined": a field that could not
// be read says so, because "unavailable" is information and "undefined" is a bug report about us.
export const formatDiagnostics = (d) => {
  const val = (v) => (v === null || v === undefined || v === "" ? "unavailable" : String(v));
  const L = [];
  const row = (k, v) => L.push(`${k.padEnd(22)} ${val(v)}`);

  L.push("BTC Puzzle Box diagnostics");
  L.push("=".repeat(60));
  row("collected", d.collectedAt);
  // First, because it qualifies everything below it. A report from a stale cache describes a build
  // that may no longer exist.
  row("app build", d.build);

  if (d.context) {
    L.push("");
    L.push("WHAT FAILED");
    for (const line of d.context.split("\n")) L.push(`  ${line}`);
  }

  L.push("");
  L.push("SYSTEM");
  row("os", d.os ? `${d.os} ${val(d.osVersion)}` : d.platformHint);
  row("architecture", d.architecture ? `${d.architecture} ${val(d.bitness)}-bit` : null);
  row("browser version", d.browserVersion);
  row("logical cores", d.logicalCores);
  row("memory (approx GB)", d.memoryGB);
  row("screen", d.screen ? `${d.screen} @ ${val(d.devicePixelRatio)}x` : null);
  row("model", d.model);
  row("user agent", d.userAgent);

  L.push("");
  L.push("GPU");
  if (d.gpu) {
    row("vendor", d.gpu.vendor);
    row("architecture", d.gpu.architecture);
    row("device", d.gpu.device);
    row("description", d.gpu.description);
    row("fallback adapter", d.gpu.isFallback);
    row("features", d.gpu.features?.length ? d.gpu.features.join(", ") : null);
    for (const [k, v] of Object.entries(d.gpu.limits || {})) row(`  ${k}`, v);
  } else {
    row("adapter", null);
  }

  if (d.adapterProbe) {
    L.push("");
    L.push(d.adapterProbe.multiple
      ? "MORE THAN ONE GPU: the browser offered different adapters for each power preference."
      : "ADAPTERS: one GPU offered for both power preferences.");
    for (const a of d.adapterProbe.adapters)
      row(`  ${a.preference}`, `${a.label}${a.fallback ? " (fallback/software)" : ""}`);
  }

  if (d.search) {
    L.push("");
    L.push("SEARCH");
    row("keys per dispatch", d.search.keysPerDispatch);
    row("last rate (keys/s)", d.search.lastRate === null ? null : Math.floor(d.search.lastRate));
    row("total checked", d.search.totalChecked);
  }

  L.push("");
  L.push("NOT VISIBLE TO A WEB PAGE, please add these by hand:");
  L.push("  driver version");
  L.push("  the WebGPU backend, from chrome://gpu, the line reading");
  L.push("  \"WebGPU: Hardware accelerated\" and the Vulkan/D3D12/Metal row beneath it");
  return L.join("\n");
};

// The two lines shown on the panel itself. Everything else is behind the copy button, because the
// panel has to stay readable and the report that prompted all this arrived as a screenshot.
export const summariseDiagnostics = (d) => {
  const os = d.os ? `${d.os}${d.osVersion ? ` ${d.osVersion}` : ""}` : (d.platformHint || "unknown OS");
  const arch = d.architecture ? `${d.architecture}${d.bitness ? `/${d.bitness}` : ""}` : null;
  const parts = [os, arch, d.logicalCores ? `${d.logicalCores} cores` : null,
                 d.memoryGB ? `${d.memoryGB} GB` : null].filter(Boolean);
  const flags = [];
  if (d.gpu?.isFallback) flags.push("SOFTWARE FALLBACK ADAPTER");
  if (d.adapterProbe?.multiple) flags.push("more than one GPU present");
  return { system: parts.join(", "), flags };
};
