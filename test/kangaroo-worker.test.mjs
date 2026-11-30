// The worker's kangaroo session (native/src/kangaroo.h + worker.cu) against the REAL CPU build, checked by the
// reference store in app/src/kangaroo.js: the walk the worker reports must find the planted key.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { kangarooParams, DpStore } from "../app/src/kangaroo.js";
import { scalarMul } from "../app/src/reference/secp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "build", "puzzlebox-cpu");
const have = fs.existsSync(BIN);
const hex = (v) => v.toString(16);
const line = (Q, start, p, over = {}) => ["kangaroo", over.qx || Q[0].toString(16).padStart(64, "0"), over.qy || Q[1].toString(16).padStart(64, "0"),
  hex(start), hex(p.w), over.dp ?? p.dpBits, 100, ...(over.jumps || p.jumps).map(hex)].join(" ");

const worker = () => {
  const w = spawn(BIN, ["--threads", "64"], { stdio: ["pipe", "pipe", "ignore"] });
  let buf = ""; const subs = new Set();
  w.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); for (const f of subs) f(m); } });
  const next = (pred, ms = 60000) => new Promise((res, rej) => { const t = setTimeout(() => { subs.delete(f); rej(new Error("timeout")); }, ms); const f = (m) => { if (pred(m)) { clearTimeout(t); subs.delete(f); res(m); } }; subs.add(f); });
  return { w, send: (l) => w.stdin.write(l + "\n"), on: (f) => { subs.add(f); return () => subs.delete(f); }, next, quit: () => { try { w.stdin.write("quit\n"); w.stdin.end(); } catch {} } };
};

test("the worker's walk finds a random key in a 36-bit range (checked by the reference store)", { skip: !have && "build native/build/puzzlebox-cpu first", timeout: 120000 }, async (t) => {
  const W = worker(); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n;
  const k = start + BigInt("0x" + randomBytes(8).toString("hex")) % (end - start + 1n), Q = scalarMul(k);
  const p = kangarooParams({ start, end, kangaroos: 64 * 32 });
  const store = new DpStore({ Q, paramsId: p.paramsId });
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

test("bad kangaroo commands are refused; a stop ends the session", { skip: !have && "build first", timeout: 60000 }, async (t) => {
  const W = worker(); t.after(() => W.quit());
  await W.next((m) => m.ev === "ready");
  const start = 1n << 35n, end = (1n << 36n) - 1n, Q = scalarMul(start + 5n), p = kangarooParams({ start, end, kangaroos: 2048 });
  const bad = [
    line(Q, start, p, { qy: (Q[1] + 1n).toString(16).padStart(64, "0") }),   // not on the curve
    line(Q, start, p, { dp: 41 }),
    line(Q, start, p, { jumps: p.jumps.slice(1) }),                           // 31 jumps
    line(Q, start, p, { jumps: [0n, ...p.jumps.slice(1)] }),                  // a zero jump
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
