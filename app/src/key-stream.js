// The live key stream: a ticker of real keys the GPU has just checked, in the Live panel. About twice a second one key is
// drawn at random from the keys a GPU is known to have checked in the chunk it is working on, its P2PKH address derived
// here with the independent JS reference, and a line (short key, address, the leading characters it shares with the target
// address) pushed; the last 12 lines stay. It never runs for kangaroo, vanity or WebGPU (main.js only feeds it the native
// engine's scan progress), pauses while the window is hidden and clears on stop. Nothing here touches the search.
//
// The layout: the worker's progress says the chunk starts at `chunkPriv`, has `chunkThreads` threads, each with a span of
// S = chunkSpan / chunkThreads keys, and that each thread has checked its first `chunkDone` keys. So thread t has checked
// [chunk + t*S, chunk + t*S + chunkDone), and a sample is drawn uniformly inside that.

const MAX_LINES = 12;
const SAMPLE_MS = 500;

// the length of the common prefix of two strings
export const matchChars = (a, b) => {
  const x = String(a), y = String(b);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return i;
};

export const shortKey = (hex) => (hex.length > 14 ? `${hex.slice(0, 6)}…${hex.slice(-6)}` : hex);

export function createKeyStream({
  derive, targetAddress = "", now = () => Date.now(), random = Math.random,
  doc = globalThis.document, timers = { set: (f, ms) => setInterval(f, ms), clear: (t) => clearInterval(t) },
  intervalMs = SAMPLE_MS, onChange = null,
} = {}) {
  let layout = null;           // { chunk, threads, span (keys per thread), done }
  let timer = null, busy = false, gen = 0;
  let lines = [];
  const addressCbs = [];
  const hidden = () => !!(doc && doc.hidden);
  const changed = () => { try { onChange && onChange(lines.slice()); } catch { /* UI only */ } };
  const push = (line) => { lines.push(line); if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES); changed(); };

  const arm = () => {
    if (timer !== null || !layout || hidden()) return;
    timer = timers.set(() => { api.tick(); }, intervalMs);
    timer.unref?.();
  };
  const disarm = () => { if (timer !== null) { timers.clear(timer); timer = null; } };
  const onVisibility = () => { if (hidden()) disarm(); else arm(); };
  doc?.addEventListener?.("visibilitychange", onVisibility);

  const api = {
    // a native scan progress ({ chunkPriv, chunkSpan, chunkThreads, chunkDone }); anything incomplete is ignored
    observe(p) {
      if (!p || typeof p.chunkPriv !== "bigint" || typeof p.chunkSpan !== "bigint" || typeof p.chunkDone !== "bigint" ||
          !Number.isInteger(p.chunkThreads) || p.chunkThreads < 1 || p.chunkDone < 1n) return;
      const span = p.chunkSpan / BigInt(p.chunkThreads);
      if (span < 1n) return;
      layout = { chunk: p.chunkPriv, threads: p.chunkThreads, span, done: p.chunkDone > span ? span : p.chunkDone };
      arm();
    },
    // One sample, by the timer (or by a test). Resolves to the pushed line, or null when there is nothing to sample.
    async tick() {
      if (!layout || hidden() || busy) return null;
      const { chunk, threads, span, done } = layout, myGen = gen;
      const t = Math.min(threads - 1, Math.floor(random() * threads));
      const off = BigInt(Math.min(Number(done) - 1, Math.floor(random() * Number(done))));
      const key = chunk + BigInt(t) * span + off;
      busy = true;
      try {
        const address = await derive(key);
        if (myGen !== gen || typeof address !== "string") return null;   // stopped meanwhile
        const line = { key: key.toString(16), address, matchChars: matchChars(address, targetAddress), closest: false, at: now() };
        push(line);
        for (const cb of addressCbs) { try { cb(address, line); } catch { /* a listener never stops the stream */ } }
        return line;
      } catch { return null; } finally { busy = false; }
    },
    // the closest call, at once and marked ({ key: hex, address, bits })
    // `forGen`: the generation read before the record was checked; a stop() since then makes it stale and it is dropped
    addClosest(record, forGen) {
      if (forGen !== undefined && forGen !== gen) return null;
      if (!record || typeof record.address !== "string" || typeof record.key !== "string") return null;
      const line = { key: record.key.replace(/^0+(?=.)/, ""), address: record.address, matchChars: matchChars(record.address, targetAddress), closest: true, bits: record.bits, at: now() };
      push(line);
      return line;
    },
    onAddress(cb) { if (typeof cb === "function") addressCbs.push(cb); },
    get generation() { return gen; },
    lines: () => lines.slice(),
    // Stop: the lines go, the layout goes, the timer stops
    stop() { gen++; layout = null; disarm(); lines = []; changed(); },
    get running() { return timer !== null; },
  };
  return api;
}

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// Draw the lines into `el` (a <ol>), newest last; textContent only.
export function renderStream(el, lines) {
  if (!el) return;
  el.replaceChildren(...lines.map((l) => {
    const li = mk("li", l.closest ? "ks-line ks-closest" : "ks-line");
    const addr = mk("span", "ks-addr");
    if (l.matchChars > 0) addr.append(mk("mark", "cc-match", l.address.slice(0, l.matchChars)));
    addr.append(document.createTextNode(l.address.slice(l.matchChars)));
    li.append(mk("code", "ks-key", shortKey(l.key)), document.createTextNode(" "), addr);
    if (l.closest) li.append(document.createTextNode(" "), mk("span", "ks-mark", "closest call"));
    return li;
  }));
}
