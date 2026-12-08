// app/src/achievements.js: the store behind the Achievements tab (unlocking, sessions, saving, corrupt storage).
import test from "node:test";
import assert from "node:assert";
import { createAchievements, ACHIEVEMENTS } from "../app/src/achievements.js";

const memStorage = (init = {}) => {
  const m = new Map(Object.entries(init)), writes = [];
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { writes.push(v); m.set(k, v); }, writes, raw: m };
};
const rig = ({ storage = memStorage(), hour = 14 } = {}) => {
  let t = 1_000_000_000_000;
  const a = createAchievements({ storage, now: () => t, hour: () => hour });
  return { a, storage, tick: (ms) => { t += ms; }, now: () => t };
};
const ids = (list) => list.map((x) => x.id);

test("fifteen achievements, each with a unique id", () => {
  assert.equal(ACHIEVEMENTS.length, 15);
  assert.equal(new Set(ids(ACHIEVEMENTS)).size, 15);
});

test("first search, then key milestones as the all-time count passes them; nothing unlocks twice", () => {
  const { a, tick } = rig();
  assert.deepEqual(ids(a.note({ searching: true, puzzle: 71, method: "scan", lifetimeKeys: 5n })), ["first-search"]);
  tick(1000);
  assert.deepEqual(ids(a.note({ searching: true, puzzle: 71, lifetimeKeys: 10n ** 12n })), ["keys-1e9", "keys-1e12"]);
  tick(1000);
  assert.deepEqual(a.note({ searching: true, puzzle: 71, lifetimeKeys: 10n ** 12n + 1n }), []);
  // a lower count (another counter, a reset) never lowers the record
  a.note({ lifetimeKeys: 3n });
  const q = a.list().find((x) => x.id === "keys-1e15");
  assert.equal(q.at, null); assert.ok(Math.abs(q.progress - 1e-3) < 1e-9, `progress ${q.progress}`);
});

test("one in a million; explorer counts distinct puzzles; kangaroo; drill, benchmark and vanity facts", () => {
  const { a } = rig();
  a.note({ searching: true, puzzle: 71, share: 5e-7 });
  assert.equal(a.list().find((x) => x.id === "one-in-a-million").at, null);
  assert.deepEqual(ids(a.note({ searching: true, puzzle: 71, share: 1e-6 })), ["one-in-a-million"]);
  a.note({ searching: true, puzzle: 71 }); a.note({ searching: true, puzzle: 72 });
  assert.equal(a.list().find((x) => x.id === "explorer").progress, 2 / 3);
  assert.ok(ids(a.note({ searching: true, puzzle: 135, method: "kangaroo" })).includes("explorer"));
  assert.ok(a.list().find((x) => x.id === "kangaroo").at);
  assert.deepEqual(ids(a.note({ drillOk: true })), ["drill"]);
  assert.deepEqual(ids(a.note({ benchmarked: true })), ["benchmark"]);
  assert.deepEqual(ids(a.note({ vanityFound: 1 })), ["vanity"]);
});

test("kangaroo needs a kangaroo search running, not just the method picked", () => {
  const { a } = rig();
  a.note({ searching: false, method: "kangaroo" });
  assert.equal(a.list().find((x) => x.id === "kangaroo").at, null, "picked but not searching");
});

test("night owl only while searching between midnight and 5", () => {
  assert.equal(rig({ hour: 3 }).a.note({ searching: false }).length, 0);
  assert.ok(ids(rig({ hour: 3 }).a.note({ searching: true, puzzle: 71 })).includes("night-owl"));
  assert.ok(!ids(rig({ hour: 5 }).a.note({ searching: true, puzzle: 71 })).includes("night-owl"));
});

test("sessions: time adds up between reports; a gap over 60 s or a stop ends the session but keeps the total", () => {
  const { a, tick } = rig();
  a.note({ searching: true, puzzle: 71 });
  for (let i = 0; i < 10; i++) { tick(30_000); a.note({ searching: true, puzzle: 71 }); }   // 5 minutes
  const marathon = () => a.list().find((x) => x.id === "marathon").progress;
  const week = () => a.list().find((x) => x.id === "week").progress;
  assert.ok(Math.abs(marathon() - 300 / 86400) < 1e-9);
  tick(61_000); a.note({ searching: true, puzzle: 71 });   // the gap is not counted
  assert.ok(Math.abs(week() - 300 / (7 * 86400)) < 1e-9);
  tick(30_000); a.note({ searching: true, puzzle: 71 });
  assert.ok(Math.abs(marathon() - 300 / 86400) < 1e-9, "longest session stays at 5 min");
  assert.ok(Math.abs(week() - 330 / (7 * 86400)) < 1e-9, "the total keeps growing");
  a.note({ searching: false });
  tick(10_000); a.note({ searching: true, puzzle: 71 });
  assert.ok(Math.abs(week() - 330 / (7 * 86400)) < 1e-9, "a stop ends the session: the next report starts afresh");
});

test("24 hours in one session unlocks Marathon", () => {
  const { a, tick } = rig();
  a.note({ searching: true, puzzle: 71 });
  let got = [];
  for (let i = 0; i < 24 * 60 && !got.includes("marathon"); i++) { tick(60_000); got = ids(a.note({ searching: true, puzzle: 71 })); }
  assert.ok(got.includes("marathon"));
});

test("saving: at most every 15 s, at once on an unlock, and on flush; a new store reads it back", () => {
  const { a, storage, tick } = rig();
  a.note({ searching: true, puzzle: 71 });   // unlock: saved
  assert.equal(storage.writes.length, 1);
  tick(5000); a.note({ searching: true, puzzle: 71 });
  assert.equal(storage.writes.length, 1, "within 15 s: not saved");
  tick(15_000); a.note({ searching: true, puzzle: 71 });
  assert.equal(storage.writes.length, 2);
  a.flush();
  assert.equal(storage.writes.length, 3);
  const again = createAchievements({ storage, now: () => 0, hour: () => 12 });
  const first = again.list().find((x) => x.id === "first-search");
  assert.ok(first.at > 0);
  assert.deepEqual(again.note({ searching: true, puzzle: 71 }), [], "already earned");
});

test("corrupt or unavailable storage: starts afresh and never throws", () => {
  for (const bad of ["{not json", "null", "42", '"text"']) {
    const { a } = rig({ storage: memStorage({ "puzzlebox.achievements": bad }) });
    assert.equal(a.list().filter((x) => x.at).length, 0);
    assert.deepEqual(ids(a.note({ searching: true, puzzle: 71 })), ["first-search"]);
  }
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); } };
  const a = createAchievements({ storage: broken, now: () => 1, hour: () => 12 });
  assert.deepEqual(ids(a.note({ searching: true, puzzle: 71 })), ["first-search"]);
  a.flush();
  // junk fields in a saved store do not break the counters
  const { a: b } = rig({ storage: memStorage({ "puzzlebox.achievements": JSON.stringify({ unlocked: { drill: "yes" }, lifetimeKeys: "x", puzzles: "71", totalSeconds: -5, share: "big" }) }) });
  assert.ok(ids(b.note({ searching: true, puzzle: 72, lifetimeKeys: 2n * 10n ** 9n })).includes("keys-1e9"));
  assert.equal(b.list().find((x) => x.id === "drill").at, null, "a non-number date is not an unlock");
  assert.equal(b.list().find((x) => x.id === "explorer").progress, 1 / 3);
});
