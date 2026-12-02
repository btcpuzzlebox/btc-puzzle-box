// Block explorer GETs in the desktop app go through the main process (window.puzzleboxNet, electron/explorer-net.js).
// There each explorer has its own network session, and a request that stalls drops that explorer's connections, so a
// stuck connection to mempool.space no longer hangs every later lookup until the app is restarted.
//
// installExplorerFetch() wraps the page's fetch once, at start: GETs of an explorer's /api/ go to the bridge, every
// other request (the app's own server, the claim pools) is the page's fetch as before. In a browser there is no bridge
// and nothing changes. The callers keep their AbortSignal timeouts: an abort ends the request in the main process too.
export const EXPLORER_HOSTS = ["mempool.space", "blockstream.info"];

// The URL of a plain GET of an explorer's API, else null (left to the page's fetch).
export const explorerGetUrl = (input, init = {}) => {
  if (typeof Request !== "undefined" && input instanceof Request) return null;   // a built request may carry anything
  const method = String((init && init.method) || "GET").toUpperCase();
  if (method !== "GET" || (init && init.body != null)) return null;
  let x;
  try { x = new URL(String(input)); } catch { return null; }
  if (x.protocol !== "https:" || !EXPLORER_HOSTS.includes(x.hostname) || x.port || x.username || x.password || !x.pathname.startsWith("/api/")) return null;
  return x.href;
};

const abortError = (signal) => signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");

// A fetch that sends explorer GETs to bridge ({ explorerGet(id, url), explorerAbort(id) }) and the rest to pageFetch.
// A failure in the main process ({ error } or a rejection) rejects as fetch does on a network error (TypeError).
export const makeExplorerFetch = (bridge, pageFetch) => {
  let seq = Math.floor(Math.random() * 1e9);   // a reloaded page never reuses the id of a request still running
  return (input, init = {}) => {
    const url = explorerGetUrl(input, init);
    if (!url) return pageFetch(input, init);
    const signal = init && init.signal;
    if (signal && signal.aborted) return Promise.reject(abortError(signal));
    const id = String(++seq);
    return new Promise((resolve, reject) => {
      const onAbort = () => { try { bridge.explorerAbort(id); } catch { /* the main process ends it on its own timeout */ } reject(abortError(signal)); };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const done = () => { if (signal) signal.removeEventListener("abort", onAbort); };
      Promise.resolve().then(() => bridge.explorerGet(id, url)).then(
        (r) => {
          done();
          if (r && r.error) { reject(new TypeError(`explorer request failed: ${r.error}`)); return; }   // the main process gave up
          try { resolve(new Response([204, 205, 304].includes(r.status) ? null : r.body, { status: r.status, statusText: r.statusText || "" })); }
          catch (e) { reject(new TypeError(`explorer request failed: ${e.message}`)); }   // a status a Response cannot carry
        },
        (e) => { done(); reject(new TypeError(`explorer request failed: ${(e && e.message) || e}`)); });
    });
  };
};

// Once, at the page's start. Returns true when explorer GETs now go through the main process.
export const installExplorerFetch = (g = globalThis) => {
  const bridge = g.puzzleboxNet;
  if (!bridge || typeof bridge.explorerGet !== "function" || typeof g.fetch !== "function" || g.fetch.explorerBridge) return false;
  const pageFetch = g.fetch.bind(g);
  const f = makeExplorerFetch(bridge, pageFetch);
  f.explorerBridge = true;
  g.fetch = f;
  return true;
};
