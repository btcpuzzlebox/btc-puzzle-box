// The fee ladder of a stalled claim (app/src/claim-ladder.js), with a recorder in place of Slipstream.
import test from "node:test";
import assert from "node:assert";
import { createClaimLadder } from "../app/src/claim-ladder.js";

const V1 = { hex: "02".repeat(200), txid: "a".repeat(64), fee: 1, feeRateSatPerVb: 200 };
const V2 = { hex: "03".repeat(200), txid: "b".repeat(64), fee: 2, feeRateSatPerVb: 400 };
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m }; };
const stalled = (blocks) => ({ kind: "stalled", blocks });
const rig = ({ versions = [V1, V2], fail = null, storage = mem() } = {}) => {
  const sent = [], events = [];
  const ladder = createClaimLadder({ storage, onEvent: (e) => events.push(e),
    submit: async (hex, txid) => { sent.push(txid); const e = fail && fail(txid); if (e) throw e; return { txid }; } });
  if (versions) ladder.start(versions);
  return { ladder, sent, events, storage };
};

test("stalled at 6 sends the first version, at 12 the second; nothing at 3, nothing twice", async () => {
  const r = rig();
  await r.ladder.onWatchEvent(stalled(3)); assert.deepEqual(r.sent, []);
  await r.ladder.onWatchEvent(stalled(6)); assert.deepEqual(r.sent, [V1.txid]);
  assert.deepEqual(r.ladder.nextUnsent(), { txid: V2.txid, rate: 400, fee: 2 });
  await r.ladder.onWatchEvent(stalled(12)); assert.deepEqual(r.sent, [V1.txid, V2.txid]);
  await r.ladder.onWatchEvent(stalled(12)); assert.equal(r.sent.length, 2);
  assert.equal(r.ladder.nextUnsent(), null);
  assert.deepEqual(r.events.map((e) => e.kind), ["ladder-sent", "ladder-sent"]);
});

test("at 12, the first version goes if it was never sent", async () => {
  const r = rig();
  await r.ladder.onWatchEvent(stalled(12));
  assert.deepEqual(r.sent, [V1.txid]);
});

test("nothing is sent after confirmed, lost-race or final", async () => {
  for (const kind of ["confirmed", "lost-race", "final"]) {
    const r = rig();
    await r.ladder.onWatchEvent({ kind });
    await r.ladder.onWatchEvent(stalled(6));
    assert.equal(await r.ladder.sendNext(), false);
    assert.deepEqual(r.sent, [], kind);
    assert.equal(r.ladder.nextUnsent(), null);
    assert.equal(r.storage.m.size, 0);
  }
});

test("the button sends the lowest unsent version; a send under way blocks a second one", async () => {
  let release; const sent = [];
  const ladder = createClaimLadder({ submit: (h, txid) => { sent.push(txid); return new Promise((r) => { release = r; }); } });
  ladder.start([V1, V2]);
  const first = ladder.sendNext();
  assert.equal(ladder.sending(), true);
  assert.equal(await ladder.sendNext(), false);
  // a stall meanwhile waits for the send under way instead of being lost
  const auto = ladder.onWatchEvent(stalled(6));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [V1.txid]);
  release({ txid: V1.txid });
  assert.equal(await first, true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [V1.txid, V2.txid]);
  release({ txid: V2.txid });
  assert.equal(await auto, true);
  assert.equal(ladder.sending(), false);
  assert.equal(ladder.nextUnsent(), null);
});

test("the 6- and 12-block stalls reported together (after a sleep or a restart) send both versions", async () => {
  const sent = [];
  const ladder = createClaimLadder({ submit: async (h, txid) => { sent.push(txid); await new Promise((r) => setTimeout(r, 5)); return { txid }; } });
  ladder.start([V1, V2]);
  const a = ladder.onWatchEvent(stalled(3)), b = ladder.onWatchEvent(stalled(6)), c = ladder.onWatchEvent(stalled(12));
  assert.deepEqual(await Promise.all([a, b, c]), [false, true, true]);
  assert.deepEqual(sent, [V1.txid, V2.txid]);
});

test("refused or not: a 4xx is a refusal; a 5xx, a 429 or an odd answer stays on the button", async () => {
  const err = (status) => Object.assign(new Error(`Slipstream submit: HTTP ${status}`), { status });
  for (const [status, refused] of [[400, true], [422, true], [429, false], [503, false], [525, false], [200, false]]) {
    const r = rig({ versions: [V1], fail: () => err(status) });
    await r.ladder.onWatchEvent(stalled(6));
    assert.equal(r.ladder.nextUnsent()?.txid ?? null, refused ? null : V1.txid, `HTTP ${status}`);
    assert.match(r.events[0].message, refused ? /refused by Slipstream: submit it privately yourself/ : /not sent: Slipstream did not take it .*Try again with the button/, `HTTP ${status}`);
  }
});

test("a refusal is reported, is not offered again, and the next stall still sends", async () => {
  const r = rig({ fail: (t) => (t === V1.txid ? Object.assign(new Error(`Slipstream submit: no ${V1.hex}`), { status: 400 }) : null) });
  await r.ladder.onWatchEvent(stalled(6));
  assert.equal(r.events[0].kind, "ladder-refused"); assert.equal(r.events[0].level, "warn");
  assert.match(r.events[0].message, /refused by Slipstream: submit it privately yourself \(it is in the claim file\)/);
  assert.equal(r.ladder.nextUnsent().txid, V2.txid);
  await r.ladder.onWatchEvent(stalled(12));
  assert.deepEqual(r.sent, [V1.txid, V2.txid]);
  for (const e of r.events) assert.ok(!e.message.includes(V1.hex.slice(0, 80)) && !e.message.includes(V2.hex.slice(0, 80)), "no hex in a message");
});

test("a network failure is not retried by itself; the button still offers the version", async () => {
  let down = true;
  const r = rig({ versions: [V1], fail: () => (down ? new TypeError("fetch failed") : null) });
  await r.ladder.onWatchEvent(stalled(6));
  await r.ladder.onWatchEvent(stalled(12));
  assert.deepEqual(r.sent, [V1.txid]);
  assert.equal(r.ladder.nextUnsent().txid, V1.txid);
  down = false;
  assert.equal(await r.ladder.sendNext(), true);
  assert.equal(r.ladder.nextUnsent(), null);
});

test("resume() restores what was sent and does not send it again", async () => {
  const r = rig();
  await r.ladder.onWatchEvent(stalled(6));
  const again = rig({ versions: null, storage: r.storage });
  assert.equal(again.ladder.resume(), true);
  assert.equal(again.ladder.nextUnsent().txid, V2.txid);
  await again.ladder.onWatchEvent(stalled(12));
  assert.deepEqual(again.sent, [V2.txid]);
  assert.equal(rig({ versions: null }).ladder.resume(), false);
});

test("no versions: nothing stored, nothing sent; a stopped ladder sends nothing", async () => {
  const none = rig({ versions: [] });
  await none.ladder.onWatchEvent(stalled(6));
  assert.equal(none.storage.m.size, 0); assert.deepEqual(none.sent, []);
  const old = rig(); old.ladder.stop();
  await old.ladder.onWatchEvent(stalled(6));
  assert.deepEqual(old.sent, []);
});
