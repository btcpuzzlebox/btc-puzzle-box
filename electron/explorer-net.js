'use strict';
// Block explorer GETs for the page (window.puzzleboxNet), made here in one network session per explorer.
//
// Why: a connection to an explorer can stall (seen with mempool.space after the burst of balance lookups at start).
// The page's own fetch() then reuses that connection, and every later request to the explorer hangs until the app is
// restarted, while a fresh connection answers in a fraction of a second. Here a request that times out, is given up
// by the page or fails on the network drops that explorer's connections, so the next request opens a fresh one.
// Each explorer has its own session, so the drop never cuts a request to the other explorer, nor a claim on its way to
// a pool (those stay in the page's own session).
//
// Only GETs of the explorers' public API (puzzle addresses, transactions, fees): what the page already asked for.

const EXPLORER_HOSTS = Object.freeze(['mempool.space', 'blockstream.info']);
const TIMEOUT_MS = 30000;            // the page usually gives up sooner and says so (abort)
const MAX_BYTES = 16 * 1024 * 1024;  // the largest answer is a prize UTXO's previous transaction, far smaller
const RESET_GAP_MS = 10000;          // one drop per explorer at a time: a burst of failures is one stall

// The checked URL, or an Error: https, a listed explorer, its /api/ path, nothing else.
function explorerUrl(u) {
  let x;
  try { x = new URL(String(u)); } catch { throw new Error('not an explorer URL'); }
  if (x.protocol !== 'https:' || !EXPLORER_HOSTS.includes(x.hostname) || x.port || x.username || x.password || !x.pathname.startsWith('/api/'))
    throw new Error('not an explorer URL');
  return x;
}

// sessionFor(host) -> an Electron session ({ fetch, closeAllConnections }); key: the page's id for one request.
function createExplorerNet({ sessionFor, now = () => Date.now(), log = () => {}, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, resetGapMs = RESET_GAP_MS } = {}) {
  const inflight = new Map();   // key -> { ac, why }
  const lastReset = new Map();  // host -> time of its last drop

  async function reset(host, why) {
    const t = now();
    if (t - (lastReset.has(host) ? lastReset.get(host) : -Infinity) < resetGapMs) return false;
    lastReset.set(host, t);
    log(`explorer ${host}: ${why}; its connections are dropped, the next request opens a fresh one`);
    try { await sessionFor(host).closeAllConnections(); } catch (e) { log(`explorer ${host}: dropping its connections failed: ${e.message}`); }
    return true;
  }

  async function get(key, url) {
    const x = explorerUrl(url), host = x.hostname;
    if (inflight.has(key)) throw new Error('this request is already running');
    const req = { ac: new AbortController(), why: null };
    inflight.set(key, req);
    const timer = setTimeout(() => { req.why = `no answer in ${Math.round(timeoutMs / 1000)} s`; req.ac.abort(); }, timeoutMs);
    try {
      // no cache: the page decides what to keep; no redirect: the answer must come from the explorer asked
      const r = await sessionFor(host).fetch(x.href, { signal: req.ac.signal, cache: 'no-store', redirect: 'error' });
      const body = await r.text();
      if (body.length > maxBytes) throw new Error('answer too large');
      return { status: r.status, statusText: r.statusText, body };
    } catch (e) {
      const why = req.why || (req.ac.signal.aborted ? 'the request was given up' : `the request failed (${e.message})`);
      await reset(host, why);
      throw new Error(why);
    } finally {
      clearTimeout(timer);
      inflight.delete(key);
    }
  }

  // The page stopped waiting (its own timeout): end the request here too, which counts as a stall.
  function abort(key) {
    const req = inflight.get(key);
    if (req && !req.ac.signal.aborted) { req.why = 'the page gave up waiting'; req.ac.abort(); }
  }

  return { get, abort, reset, inflight: () => inflight.size };
}

module.exports = { createExplorerNet, explorerUrl, EXPLORER_HOSTS, TIMEOUT_MS, RESET_GAP_MS };
