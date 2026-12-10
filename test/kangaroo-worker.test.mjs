// The worker's kangaroo session (native/src/kangaroo.h + worker.cu) against the REAL CPU build, checked by the
// reference in app/src/kangaroo.js: the walk the worker reports must find the planted key, and one kangaroo's walk,
// traced step by step (--ktrace), must be the reference's walkStep exactly (the GPUs are held to the CPU by --kangtest).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { kangarooParams, DpStore, walkStep, jumpTable, initialState, packState, K_JUMPS } from "../app/src/kangaroo.js";
import { scalarMul } from "../app/src/reference/secp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "build", "puzzlebox-cpu");
const have = fs.existsSync(BIN);
const hex = (v) => v.toString(16);
const line = (Q, start, p, over = {}) => ["kangaroo", over.qx || Q[0].toString(16).padStart(64, "0"), over.qy || Q[1].toString(16).padStart(64, "0"),
  hex(start), hex(p.w), over.dp ?? p.dpBits, 100, ...(over.jumps || p.jumps.flat()).map(hex)].join(" ");

const worker = (extra = []) => {
  const w = spawn(BIN, ["--threads", "64", ...extra], { stdio: ["pipe", "pipe", "ignore"] });
  let buf = ""; const subs = new Set();
  w.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); for (const f of subs) f(m); } });
  const next = (pred, ms = 60000) => new Promise((res, rej) => { const t = setTimeout(() => { subs.delete(f); rej(new Error("timeout")); }, ms); t.unref(); const f = (m) => { if (pred(m)) { clearTimeout(t); subs.delete(f); res(m); } }; subs.add(f); });
  return { w, send: (l) => { if (!w.stdin.writableEnded) w.stdin.write(l + "\n"); }, on: (f) => { subs.add(f); return () => subs.delete(f); }, next, quit: () => { try { w.stdin.write("quit\n"); w.stdin.end(); } catch {} } };
};

// The CPU build spreads its kangaroos over OS threads (--cpu-threads); the walk, the points and the key found are the same.
for (const [threads, accel] of [[1, []], [4, []], [4, ["--no-accel"]]])
test(`the worker's walk finds a random key in a 36-bit range (checked by the reference store), ${threads} CPU thread${threads > 1 ? "s" : ""}${accel.length ? ", portable paths" : ""}`, { skip: !have && "build native/build/puzzlebox-cpu first", timeout: 120000 }, async (t) => {
  const W = worker(["--cpu-threads", String(threads), ...accel]); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n;
  const k = start + BigInt("0x" + randomBytes(8).toString("hex")) % (end - start + 1n), Q = scalarMul(k);
  const p = kangarooParams({ start, end, kangaroos: 64 * 32 });
  const store = new DpStore({ Q, centre: p.centre, paramsId: p.paramsId });
  const found = new Promise((res) => W.on((m) => {
    if (m.ev !== "dp") return;
    assert.match(m.x, /^[0-9a-f]{1,64}$/); assert.ok(m.t === 0 || m.t === 1); assert.equal(m.t, m.i & 1, "odd kangaroos are wild");
    const r = store.add({ x: m.x, type: m.t ? "wild" : "tame", dist: m.d });
    if (r && r.same) W.send(`kreseed ${m.i}`);
    if (r && r.key) res(r.key);
  }));
  W.send(line(Q, start, p));
  const ready = await W.next((m) => m.ev === "kready");
  assert.equal(ready.kangaroos, 64 * 32);
  assert.equal(await found, k);
});

// The heat and battery guard pause a kangaroo search instead of stopping it: a stop would throw the herd away, and with
// it every walk since its last distinguished point (on a big puzzle, nearly all of it).
test("pause keeps the herd: no new herd, no jumps while paused, and the key is still found through many pauses", { skip: !have && "build first", timeout: 120000 }, async (t) => {
  const W = worker(); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n;
  const k = start + BigInt("0x" + randomBytes(8).toString("hex")) % (end - start + 1n), Q = scalarMul(k);
  const p = kangarooParams({ start, end, kangaroos: 64 * 32 });
  const store = new DpStore({ Q, centre: p.centre, paramsId: p.paramsId });
  let readies = 0, done = false;
  t.after(() => { done = true; });   // a timed-out test must also end the pause loop below, or the run never ends
  const found = new Promise((res) => W.on((m) => {
    if (m.ev === "kready") readies++;
    if (m.ev !== "dp") return;
    const r = store.add({ x: m.x, type: m.t ? "wild" : "tame", dist: m.d });
    if (r && r.same) W.send(`kreseed ${m.i}`);
    if (r && r.key) { done = true; res(r.key); }
  }));
  W.send(line(Q, start, p));
  await W.next((m) => m.ev === "kready");
  // the first pause, checked closely: acknowledged, progress goes on with the jump count frozen
  await W.next((m) => m.ev === "kprogress");
  W.send("pause");
  await W.next((m) => m.ev === "kpaused");
  const p1 = await W.next((m) => m.ev === "kprogress" && m.paused === true);
  const p2 = await W.next((m) => m.ev === "kprogress" && m.paused === true);
  assert.equal(p2.jumps, p1.jumps, "no jumps while paused");
  assert.ok(p2.rate <= p1.rate, "the speed is the average over 15 s, so a pause brings it down");
  W.send("resume");
  await W.next((m) => m.ev === "kresumed");
  const p3 = await W.next((m) => m.ev === "kprogress" && !m.paused && BigInt(m.jumps) > BigInt(p1.jumps));
  assert.ok(BigInt(p3.jumps) > BigInt(p1.jumps), "the count carries on from where it was");
  // then pause and resume every 150 ms until the key turns up
  (async () => { while (!done) { W.send("pause"); await new Promise((r) => setTimeout(r, 150)); W.send("resume"); await new Promise((r) => setTimeout(r, 150)); } })();
  assert.equal(await found, k);
  assert.equal(readies, 1, "one herd for the whole search");
  W.send("resume"); W.send("stop");
  const st = await W.next((m) => m.ev === "stopped");
  assert.equal(st.reason, "stop");
});
test("a stop ends a paused search", { skip: !have && "build first", timeout: 60000 }, async (t) => {
  const W = worker(); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n, Q = scalarMul(start + 5n), p = kangarooParams({ start, end, kangaroos: 2048 });
  W.send(line(Q, start, p));
  await W.next((m) => m.ev === "kready");
  W.send("pause");
  await W.next((m) => m.ev === "kpaused");
  W.send("stop");
  const st = await W.next((m) => m.ev === "stopped");
  assert.equal(st.kind, "kangaroo"); assert.equal(st.reason, "stop");
  W.send("resume");
});

test("bad kangaroo commands are refused; a stop ends the session", { skip: !have && "build first", timeout: 60000 }, async (t) => {
  const W = worker(); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n, Q = scalarMul(start + 5n), p = kangarooParams({ start, end, kangaroos: 2048 });
  const bad = [
    line(Q, start, p, { qy: (Q[1] + 1n).toString(16).padStart(64, "0") }),   // not on the curve
    line(Q, start, p, { dp: 41 }),
    line(Q, start, p, { jumps: p.jumps.flat().slice(1) }),                    // one jump short
    line(Q, start, p, { jumps: [0n, ...p.jumps.flat().slice(1)] }),           // a zero jump
    line(Q, start, p, { jumps: [1n << 128n, ...p.jumps.flat().slice(1)] }),   // a jump above 128 bits
    line(Q, start, p, { qx: hex(p.centre === 0n ? 1n : scalarMul(p.centre)[0]).padStart(64, "0"), qy: scalarMul(p.centre)[1].toString(16).padStart(64, "0") }),   // Q is the centre
    line(Q, start, p) + " extra",
    line(Q, start, p, { qx: "zz".repeat(32) }),
  ];
  for (const l of bad) { W.send(l); const m = await W.next((x) => x.ev === "error" || x.ev === "kready"); assert.equal(m.ev, "error", l.slice(0, 60)); assert.match(m.msg, /bad kangaroo command/); }
  W.send(line(Q, start, p));
  await W.next((m) => m.ev === "kready");
  await W.next((m) => m.ev === "kprogress");
  W.send("kreseed 3 5 7");   // accepted mid-session
  W.send("stop");
  const st = await W.next((m) => m.ev === "stopped");
  assert.equal(st.kind, "kangaroo"); assert.equal(st.reason, "stop");
});

// One kangaroo, step by step, on the worker and in the reference: the low 64 bits of x, the packed walk state and the loop
// slot after every step, then the full point and distance. Real tables, and tiny jumps (1..4) that loop all the time so
// the 2-cycle, loop-escape and stuck rules all run.
const trace = (params, steps, extra = []) => {
  const J = jumpTable(params), d0 = 0x123456789abn, k = { pt: scalarMul(d0), d: d0, st: initialState() };
  const two = (d) => (d < 0n ? (1n << 256n) + d : d).toString(16).padStart(64, "0");
  const input = [hex(k.pt[0]), hex(k.pt[1]), two(k.d), packState(k.st), hex(k.st.slot), steps, ...params.jumps.flat().map(hex)].join(" ");
  const r = spawnSync(BIN, [...extra, "--ktrace"], { input: input + "\n", encoding: "utf8", maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split("\n"), seen = { stuck: 0, measure: 0, seek: 0, flag2: 0 };
  for (let s = 0; s < steps; s++) {
    if (walkStep(k, params, J).stuck) seen.stuck++;
    if (k.st.mode === 1) seen.measure++; if (k.st.mode === 2) seen.seek++; if (k.st.flag2) seen.flag2++;
    assert.equal(out[s], `${hex(k.pt[0] & ((1n << 64n) - 1n))} ${packState(k.st)} ${hex(k.st.slot)}`, `step ${s}`);
  }
  const [x, y, d] = out[steps].split(" ").map((v) => BigInt("0x" + v));
  assert.deepEqual([x, y, d], [k.pt[0], k.pt[1], BigInt("0x" + two(k.d))]);
  return seen;
};
test("one kangaroo's walk on the worker is the reference walk, step by step (real and looping tables)", { skip: !have && "build first", timeout: 120000 }, () => {
  const p = kangarooParams({ start: 1n << 35n, end: (1n << 36n) - 1n, kangaroos: 2048 });
  const real = trace(p, 1500);
  assert.ok(real.flag2 > 0, "a 2-cycle was left on real tables");
  let s = 12345n;
  const tiny = { ...p, jumps: [0, 1, 2].map(() => Array.from({ length: K_JUMPS }, () => { s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return 1n + (s >> 61n) % 4n; })) };
  const loop = trace(tiny, 4000);
  assert.ok(loop.stuck > 0 && loop.measure > 0 && loop.seek > 0, `loops measured, sought and escaped: ${JSON.stringify(loop)}`);
});
test("one kangaroo's walk is the same with several CPU threads, and the threaded walk matches the single-threaded host walk", { skip: !have && "build first", timeout: 120000 }, () => {
  const p = kangarooParams({ start: 1n << 35n, end: (1n << 36n) - 1n, kangaroos: 2048 });
  assert.ok(trace(p, 500, ["--cpu-threads", "4"]).flag2 >= 0);
  for (const n of ["1", "4"]) {
    const r = spawnSync(BIN, ["--threads", "64", "--cpu-threads", n, "--kangtest", "2"], { encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout.trim().split("\n").pop());
    assert.ok(m.compared > 0 && m.mismatches === 0, `--cpu-threads ${n}: ${JSON.stringify(m)}`);
  }
});

// The CPU build picks SHA-NI and MULX/ADX from cpuid; --no-accel (and PUZZLEBOX_CPU_PORTABLE=1) keeps the portable code. A
// kangaroo's walk (kang_thread, traced step by step) must not depend on which one ran; the sessions above also run on the
// portable paths, and the worker's own host-walk comparison (--kangtest, kinit and kstep) passes on both.
test("kangaroo output is the same with and without the accelerated CPU paths", { skip: !have && "build first", timeout: 180000 }, () => {
  const p = kangarooParams({ start: 1n << 35n, end: (1n << 36n) - 1n, kangaroos: 2048 });
  const d0 = 0x123456789abn, pt = scalarMul(d0), two = (d) => d.toString(16).padStart(64, "0");
  const input = [hex(pt[0]), hex(pt[1]), two(d0), packState(initialState()), hex(initialState().slot), 800, ...p.jumps.flat().map(hex)].join(" ") + "\n";
  const walk = (extra, env = {}) => { const r = spawnSync(BIN, [...extra, "--ktrace"], { input, encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, ...env } }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const fast = walk([]);
  assert.equal(walk(["--no-accel"]), fast, "ktrace (kang_thread): same steps, same end point");
  assert.equal(walk([], { PUZZLEBOX_CPU_PORTABLE: "1" }), fast, "PUZZLEBOX_CPU_PORTABLE=1 is --no-accel");
  for (const extra of [["--no-accel"], []]) {
    const r = spawnSync(BIN, ["--threads", "64", "--cpu-threads", "4", "--kangtest", "2", ...extra], { encoding: "utf8", maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout.trim().split("\n").pop()).mismatches, 0, extra.join(" "));
  }
});
