// The claim watcher against a fake Esplora explorer served over real HTTP.
import test, { after } from "node:test";
import assert from "node:assert";
import http from "node:http";
import { createClaimWatch, describeEvent, WATCH_DEFAULTS } from "../app/src/claim-watch.js";

const T = (c) => c.repeat(64);
const STD = T("a"), SHD = T("b"), P1 = T("1"), P2 = T("2"), FOREIGN = T("f"), FOREIGN2 = T("e");
const INFO = { txids: { standard: STD, shield: SHD }, outpoints: [{ txid: P1, vout: 0 }, { txid: P2, vout: 1 }] };

// Every server is closed by a file-level hook, so a failing assertion can never leave one open and hang the process.
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

async function explorer(world) {
  const log = [];
  const srv = http.createServer((req, res) => {
    log.push({ method: req.method, url: req.url, hasBody: Number(req.headers["content-length"] || 0) > 0 });
    const send = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (world.down) return send(world.down === 429 ? 429 : 500, "no");
    let m;
    if (req.url === "/api/blocks/tip/height") return send(200, world.tipText ?? String(world.tip), "text/plain");
    if ((m = /^\/api\/tx\/([0-9a-f]{64})\/status$/.exec(req.url))) { const t = world.txs[m[1]]; return t ? send(200, t) : send(404, "Transaction not found", "text/plain"); }
    if ((m = /^\/api\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(req.url))) { const s = world.outspends[`${m[1]}:${m[2]}`]; return send(200, s ? { spent: true, txid: s.txid, vin: 0, status: { confirmed: !!s.confirmed } } : { spent: false }); }
    send(404, "nope", "text/plain");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const handle = { url: `http://127.0.0.1:${srv.address().port}/api`, log, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) };   // do not wait for idle keep-alive sockets
  servers.push(handle);
  return handle;
}
const newWorld = (tip = 100) => ({ tip, txs: {}, outspends: {}, down: 0 });
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m }; };
const rig = async (world = newWorld(), extra = {}) => {
  const ex = await explorer(world); const events = [];
  const w = createClaimWatch({ providers: [ex.url], onEvent: (e) => events.push(e), timeoutMs: 2000, ...extra });
  return { world, ex, events, w, kinds: () => events.map((e) => e.kind), of: (k) => events.filter((e) => e.kind === k) };
};

test("lifecycle: nothing visible, then seen in the mempool (once), then confirmed, then final", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  assert.deepEqual(r.kinds(), ["started"]);
  await r.w.pollOnce(); assert.deepEqual(r.kinds(), ["started"], "an unknown tx (404) is not an error and not an event");
  r.world.txs[STD] = { confirmed: false };
  await r.w.pollOnce(); await r.w.pollOnce(); assert.equal(r.of("seen-in-mempool").length, 1, "reported once, not on every poll");
  r.world.txs[STD] = { confirmed: true, block_height: 101 }; r.world.tip = 101;
  await r.w.pollOnce(); const c = r.of("confirmed"); assert.equal(c.length, 1);
  assert.equal(c[0].level, "success"); assert.equal(c[0].confirmations, 1); assert.equal(c[0].which, "standard"); assert.match(c[0].message, /CONFIRMED/);
  r.world.tip = 106; const out = await r.w.pollOnce();
  assert.equal(r.of("final").length, 1); assert.equal(r.of("final")[0].confirmations, 6);
  assert.equal(r.w.snapshot().done, true);
  assert.deepEqual(await r.w.pollOnce(), { ok: true, idle: true }, "a finished watch does nothing");
  await r.ex.close();
});

test("the Shield variant confirming is recognised, and its spend of the prize inputs is NOT an alarm", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  r.world.txs[SHD] = { confirmed: true, block_height: 100 };
  r.world.outspends[`${P1}:0`] = { txid: SHD, confirmed: true }; r.world.outspends[`${P2}:1`] = { txid: SHD, confirmed: true };
  await r.w.pollOnce();
  assert.equal(r.of("confirmed")[0].which, "shield"); assert.equal(r.of("lost-race").length, 0);
  await r.ex.close();
});

test("LOST RACE: a prize input spent by someone else is a critical alert, once per spender; our own variants never trigger it", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  r.world.outspends[`${P1}:0`] = { txid: STD, confirmed: false };        // ours: fine
  await r.w.pollOnce(); assert.equal(r.of("lost-race").length, 0);
  r.world.outspends[`${P2}:1`] = { txid: FOREIGN, confirmed: false };
  await r.w.pollOnce(); await r.w.pollOnce();
  const lost = r.of("lost-race"); assert.equal(lost.length, 1); assert.equal(lost[0].level, "critical");
  assert.equal(lost[0].outpoint, `${P2}:1`); assert.equal(lost[0].spender, FOREIGN); assert.equal(lost[0].spenderConfirmed, false);
  assert.match(lost[0].message, /NOT yours/); assert.match(lost[0].message, /still saved/);
  r.world.outspends[`${P2}:1`] = { txid: FOREIGN, confirmed: true }; await r.w.pollOnce(); assert.equal(r.of("lost-race").length, 1, "same spender: no duplicate alert");
  r.world.outspends[`${P1}:0`] = { txid: FOREIGN2, confirmed: true }; await r.w.pollOnce(); assert.equal(r.of("lost-race").length, 2, "a second foreign spender is a second alert");
  await r.ex.close();
});

test("STALLED: warnings at 3, 6 and 12 blocks, each once, with escalating advice; none once confirmed", async () => {
  const r = await rig(newWorld(100)); r.w.start(INFO, { run: false });
  await r.w.pollOnce(); r.world.tip = 102; await r.w.pollOnce(); assert.equal(r.of("stalled").length, 0);
  r.world.tip = 103; await r.w.pollOnce(); await r.w.pollOnce(); assert.deepEqual(r.of("stalled").map((e) => e.blocks), [3]);
  r.world.tip = 106; await r.w.pollOnce(); r.world.tip = 112; await r.w.pollOnce(); r.world.tip = 130; await r.w.pollOnce();
  assert.deepEqual(r.of("stalled").map((e) => e.blocks), [3, 6, 12]);
  assert.ok(r.of("stalled").every((e) => e.level === "warn"));
  assert.match(r.of("stalled")[1].message, /another direct-to-miner service/); assert.match(r.of("stalled")[2].message, /Do not paste it into a public explorer/);
  await r.ex.close();
  const r2 = await rig(newWorld(100)); r2.w.start(INFO, { run: false }); await r2.w.pollOnce();
  r2.world.txs[STD] = { confirmed: true, block_height: 101 }; r2.world.tip = 120; await r2.w.pollOnce();
  assert.equal(r2.of("stalled").length, 0, "no stall warning for a confirmed claim"); await r2.ex.close();
});

test("an explorer that fails or rate-limits is skipped in favour of the next; no false alarm", async () => {
  const bad = newWorld(); bad.down = 500; const good = newWorld(100);
  const exBad = await explorer(bad), exGood = await explorer(good); const events = [];
  const w = createClaimWatch({ providers: [exBad.url, exGood.url], onEvent: (e) => events.push(e), timeoutMs: 2000 });
  w.start(INFO, { run: false }); good.txs[STD] = { confirmed: false };
  const r1 = await w.pollOnce(); assert.equal(r1.ok, true); assert.ok(events.some((e) => e.kind === "seen-in-mempool"));
  bad.down = 429; const r2 = await w.pollOnce(); assert.equal(r2.ok, true);
  assert.equal(events.filter((e) => e.kind === "unverifiable").length, 0);
  await exBad.close(); await exGood.close();
});

test("UNVERIFIABLE after 5 failed polls (once), RECOVERED when an explorer answers again", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  r.world.down = 500;
  for (let i = 0; i < 4; i++) assert.equal((await r.w.pollOnce()).ok, false);
  assert.equal(r.of("unverifiable").length, 0);
  await r.w.pollOnce(); await r.w.pollOnce(); assert.equal(r.of("unverifiable").length, 1); assert.equal(r.of("unverifiable")[0].level, "warn");
  assert.match(r.of("unverifiable")[0].message, /claim itself is unaffected/);
  r.world.down = 0; const ok = await r.w.pollOnce(); assert.equal(ok.ok, true);
  assert.equal(r.of("recovered").length, 1); assert.equal(r.w.snapshot().failures, 0);
  r.world.down = 500; for (let i = 0; i < 5; i++) await r.w.pollOnce(); assert.equal(r.of("unverifiable").length, 2, "a later outage is reported again");
  await r.ex.close();
});

test("a malformed chain-height answer counts as a failure, not as data", async () => {
  const r = await rig(); r.w.start(INFO, { run: false }); r.world.tipText = "<html>maintenance</html>";
  const x = await r.w.pollOnce(); assert.equal(x.ok, false); assert.match(x.error, /chain height/);
  await r.ex.close();
});

test("a reorg that removes the confirming block is reported, and re-confirmation is reported again", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  r.world.txs[STD] = { confirmed: true, block_height: 100 }; await r.w.pollOnce(); assert.equal(r.of("confirmed").length, 1);
  r.world.txs[STD] = { confirmed: false }; await r.w.pollOnce(); assert.equal(r.of("reorg").length, 1); assert.equal(r.of("reorg")[0].level, "warn");
  r.world.txs[STD] = { confirmed: true, block_height: 101 }; r.world.tip = 101; await r.w.pollOnce();
  assert.equal(r.of("confirmed").length, 2, "the new confirmation is announced");
  await r.ex.close();
});

test("a restart resumes the watch with its history (no repeated alerts); finishing clears the stored state", async () => {
  const st = memStorage(); const world = newWorld(); const ex = await explorer(world);
  const mk = (events) => createClaimWatch({ providers: [ex.url], storage: st, onEvent: (e) => events.push(e), timeoutMs: 2000 });
  const ev1 = []; const w1 = mk(ev1); w1.start(INFO, { run: false });
  world.txs[STD] = { confirmed: false }; world.outspends[`${P1}:0`] = { txid: FOREIGN, confirmed: false };
  await w1.pollOnce(); assert.deepEqual(ev1.map((e) => e.kind), ["started", "seen-in-mempool", "lost-race"]);
  const stored = JSON.parse(st.getItem("claimWatch")); assert.equal(stored.txids.standard, STD);
  assert.ok(!JSON.stringify(stored).match(/priv|key|hex/i), "no key material in the stored state");
  const ev2 = []; const w2 = mk(ev2);
  assert.equal(w2.resume({ run: false }), true); assert.deepEqual(ev2.map((e) => e.kind), ["started"]);
  await w2.pollOnce(); assert.deepEqual(ev2.map((e) => e.kind), ["started"], "already-reported alerts are not repeated after the restart");
  world.txs[STD] = { confirmed: true, block_height: 100 }; world.tip = 105; await w2.pollOnce();
  assert.ok(ev2.some((e) => e.kind === "final")); assert.equal(st.getItem("claimWatch"), null, "state cleared when finished");
  assert.equal(mk([]).resume({ run: false }), false);
  st.setItem("claimWatch", "{corrupt"); assert.equal(mk([]).resume({ run: false }), false);
  st.setItem("claimWatch", JSON.stringify({ v: 1, txids: { standard: "zz" }, outpoints: [] })); assert.equal(mk([]).resume({ run: false }), false);
  await ex.close();
});

test("start() validates what it is given", () => {
  const w = createClaimWatch({ onEvent() {} });
  for (const bad of [null, {}, { txids: { standard: "x" }, outpoints: INFO.outpoints }, { txids: { standard: STD, shield: "nope" }, outpoints: INFO.outpoints },
    { txids: INFO.txids, outpoints: [] }, { txids: INFO.txids, outpoints: [{ txid: "zz", vout: 0 }] }, { txids: INFO.txids, outpoints: [{ txid: P1, vout: -1 }] }])
    assert.throws(() => w.start(bad, { run: false }), /claim watch|invalid/);
  assert.doesNotThrow(() => w.start({ txids: { standard: STD, shield: null }, outpoints: INFO.outpoints }, { run: false }));
});

test("scheduling: immediate first check, steady interval, exponential backoff when failing (capped), stop and done end it", async () => {
  const world = newWorld(); const ex = await explorer(world); const delays = []; let pending = null; const cleared = [];
  const w = createClaimWatch({ providers: [ex.url], onEvent() {}, timeoutMs: 2000, setTimer: (fn, d) => { delays.push(d); pending = fn; return { unref() {} , id: delays.length }; }, clearTimer: (t) => cleared.push(t) });
  w.start(INFO); assert.deepEqual(delays, [0]);
  await pending(); assert.equal(delays.at(-1), WATCH_DEFAULTS.intervalMs, "healthy: steady interval");
  world.down = 500;
  await pending(); assert.equal(delays.at(-1), 120_000);
  await pending(); assert.equal(delays.at(-1), 240_000);
  await pending(); assert.equal(delays.at(-1), 480_000);
  await pending(); assert.equal(delays.at(-1), 600_000, "capped");
  world.down = 0; await pending(); assert.equal(delays.at(-1), WATCH_DEFAULTS.intervalMs, "back to steady once healthy");
  w.stop(); assert.ok(cleared.length >= 1);
  const n = delays.length; world.txs[STD] = { confirmed: true, block_height: 100 }; world.tip = 110;
  const w2 = createClaimWatch({ providers: [ex.url], onEvent() {}, timeoutMs: 2000, setTimer: (fn, d) => { delays.push(d); pending = fn; return {}; }, clearTimer() {} });
  w2.start(INFO); await pending(); const after = delays.length; assert.equal(after, n + 1, "a finished watch schedules nothing further");
  await ex.close();
});

test("READ-ONLY: only GET requests, only the three endpoints, no bodies, nothing but txids and output numbers", async () => {
  const r = await rig(); r.w.start(INFO, { run: false });
  r.world.txs[STD] = { confirmed: false }; await r.w.pollOnce(); await r.w.pollOnce();
  assert.ok(r.ex.log.length >= 8);
  for (const q of r.ex.log) {
    assert.equal(q.method, "GET"); assert.equal(q.hasBody, false);
    assert.match(q.url, /^\/api\/(blocks\/tip\/height|tx\/[0-9a-f]{64}\/(status|outspend\/\d+))$/);
  }
  await r.ex.close();
});

test("messages are specific and readable", () => {
  assert.match(describeEvent({ kind: "confirmed", which: "shield", txid: SHD, height: 5, confirmations: 2 }), /Shield transaction b{64} is in block 5 \(2 confirmations\)/);
  assert.match(describeEvent({ kind: "stalled", blocks: 3 }), /30 minutes/); assert.match(describeEvent({ kind: "stalled", blocks: 12 }), /2 hours/);
  assert.match(describeEvent({ kind: "lost-race", outpoint: "x:0", spender: FOREIGN, spenderConfirmed: true }), /already confirmed/);
  assert.match(describeEvent({ kind: "started", intervalMs: 60000, txids: { standard: STD, shield: null } }), /every 60 s/);
});

test("higher-fee versions: a confirmed one is confirmed/final, never a lost race; a foreign spender still is", async () => {
  const L1 = T("c"), L2 = T("d");
  const info = { ...INFO, txids: { ...INFO.txids, ladder: [L1, L2] }, ladderRates: [200, 400] };
  const r = await rig(); r.w.start(info, { run: false });
  r.world.txs[L1] = { confirmed: false };
  await r.w.pollOnce();
  assert.equal(r.of("seen-in-mempool")[0].which, "higher-fee (200 sat/vB)");
  r.world.txs[L2] = { confirmed: true, block_height: 101 }; r.world.tip = 106;
  r.world.outspends[`${P1}:0`] = { txid: L2, confirmed: true };
  await r.w.pollOnce();
  assert.equal(r.of("confirmed")[0].which, "higher-fee (400 sat/vB)"); assert.equal(r.of("final").length, 1);
  assert.equal(r.of("lost-race").length, 0);
  const s = await rig(); s.w.start(info, { run: false });
  s.world.outspends[`${P1}:0`] = { txid: FOREIGN, confirmed: true };
  await s.w.pollOnce();
  assert.equal(s.of("lost-race").length, 1);
});

test("higher-fee versions: an old saved watch without them resumes; more than 4 or a bad txid is refused", async () => {
  const storage = memStorage();
  storage.setItem("claimWatch", JSON.stringify({ v: 1, txids: { standard: STD, shield: null }, outpoints: INFO.outpoints, tipAtStart: 100, fired: {}, done: false }));
  const r = await rig(newWorld(), { storage });
  assert.equal(r.w.resume({ run: false }), true);
  assert.equal((await r.w.pollOnce()).ok, true);
  for (const ladder of [[T("c"), T("d"), T("e"), T("3"), T("4")], ["zz"]])
    assert.throws(() => r.w.start({ ...INFO, txids: { ...INFO.txids, ladder } }, { run: false }), /higher-fee/);
});
