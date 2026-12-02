// app/src/explorer-fetch.js: the page's explorer GETs go to the main process; everything else stays the page's fetch.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { explorerGetUrl, makeExplorerFetch, installExplorerFetch } from "../app/src/explorer-fetch.js";

const pageFetchSpy = () => { const calls = []; const f = async (...a) => { calls.push(a); return new Response("page"); }; f.calls = calls; return f; };

test("only plain GETs of an explorer's /api/ are sent to the main process", () => {
  assert.equal(explorerGetUrl("https://mempool.space/api/address/1abc"), "https://mempool.space/api/address/1abc");
  assert.equal(explorerGetUrl("https://blockstream.info/api/tx/ab/hex", { signal: AbortSignal.timeout(1000) }), "https://blockstream.info/api/tx/ab/hex");
  for (const [u, init] of [["https://mempool.space/api/tx", { method: "POST", body: "00" }], ["/__puzzlebox_log", {}],
    ["https://slipstream.mara.com/api/x", {}], ["http://mempool.space/api/x", {}], ["https://mempool.space/en/address/x", {}],
    [new Request("https://mempool.space/api/x"), {}]])
    assert.equal(explorerGetUrl(u, init), null, String(u.url || u));
});

test("an explorer GET is answered by the bridge as a Response; other requests use the page's fetch", async () => {
  const asked = [];
  const bridge = { explorerGet: async (id, url) => { asked.push([id, url]); return { status: 200, statusText: "OK", body: '{"chain_stats":{}}' }; }, explorerAbort: () => {} };
  const page = pageFetchSpy();
  const f = makeExplorerFetch(bridge, page);
  const r = await f("https://mempool.space/api/address/a", { signal: AbortSignal.timeout(5000) });
  assert.equal(r.ok, true);
  assert.deepEqual(await r.json(), { chain_stats: {} });
  assert.equal(asked.length, 1); assert.match(asked[0][0], /^\d{1,12}$/); assert.equal(asked[0][1], "https://mempool.space/api/address/a");
  const r404 = await makeExplorerFetch({ explorerGet: async () => ({ status: 404, body: "Not Found" }) }, page)("https://mempool.space/api/x");
  assert.equal(r404.ok, false); assert.equal(r404.status, 404);
  await f("/__install.json", { cache: "no-store" });
  await f("https://slipstream.mara.com/rpc", { method: "POST", body: "{}" });
  assert.equal(page.calls.length, 2, "the app's server and the claim pools are not routed");
  assert.equal(asked.length, 1);
});

test("the caller's timeout rejects at once and ends the request in the main process", async () => {
  const aborted = [];
  const bridge = { explorerGet: () => new Promise(() => {}), explorerAbort: (id) => aborted.push(id) };
  const f = makeExplorerFetch(bridge, pageFetchSpy());
  await assert.rejects(f("https://mempool.space/api/a", { signal: AbortSignal.timeout(20) }), (e) => e.name === "TimeoutError");
  assert.equal(aborted.length, 1, "the request is ended in the main process");
  const ac = new AbortController(); ac.abort();
  await assert.rejects(f("https://mempool.space/api/a", { signal: ac.signal }), (e) => e.name === "AbortError");
  assert.equal(aborted.length, 1, "already aborted: nothing is asked or ended");
});

test("a failure in the main process rejects as a network error does (TypeError), so the callers try the other explorer", async () => {
  const f = makeExplorerFetch({ explorerGet: async () => { throw new Error("no answer in 30 s"); }, explorerAbort: () => {} }, pageFetchSpy());
  await assert.rejects(f("https://mempool.space/api/a"), (e) => e instanceof TypeError && /no answer in 30 s/.test(e.message));
  const gaveUp = makeExplorerFetch({ explorerGet: async () => ({ error: "the page gave up waiting" }), explorerAbort: () => {} }, pageFetchSpy());
  await assert.rejects(gaveUp("https://mempool.space/api/a"), (e) => e instanceof TypeError && /gave up waiting/.test(e.message));
  const odd = makeExplorerFetch({ explorerGet: async () => ({ status: 0, body: "" }) }, pageFetchSpy());
  await assert.rejects(odd("https://mempool.space/api/a"), TypeError);
});

test("installed once, only where the desktop bridge exists; a browser keeps its own fetch", async () => {
  const browser = { fetch: pageFetchSpy() };
  assert.equal(installExplorerFetch(browser), false);
  assert.equal(browser.fetch.explorerBridge, undefined);
  const g = { fetch: pageFetchSpy(), puzzleboxNet: { explorerGet: async () => ({ status: 200, body: "{}" }), explorerAbort: () => {} } };
  assert.equal(installExplorerFetch(g), true);
  assert.equal(g.fetch.explorerBridge, true);
  assert.equal(installExplorerFetch(g), false, "not wrapped twice");
  assert.equal((await g.fetch("https://blockstream.info/api/x")).status, 200);
});

test("the page installs it before anything asks an explorer", () => {
  const src = fs.readFileSync(new URL("../app/src/main.js", import.meta.url), "utf8");
  const at = src.indexOf("installExplorerFetch();");
  assert.ok(at > 0, "installed in main.js");
  assert.ok(at < src.indexOf("const PREFLIGHT_KEY"), "at the top, before the page's code runs");
});
