// Puzzle picker support (app/src/puzzles.js, config.js selection, app/src/puzzle-select.js), with a fake explorer.
import test from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { PUZZLE_ADDRESSES, PUZZLE_TXID, DEFAULT_PUZZLE, puzzleRange } from "../app/src/puzzles.js";
import { selectedPuzzle, SELECTED_PUZZLE_KEY, TARGET_ADDRESS, RANGE_START, RANGE_END } from "../app/src/config.js";
import { fetchBalance, loadBalances, cachedUtxos, captureUtxos, choosePuzzle, explorerOrder, markExplorer, resetExplorerHealth, EXPLORERS, EXPLORER_PENALTY_MS } from "../app/src/puzzle-select.js";
import { PUZZLES, PRACTICE_PUZZLE } from "../app/src/puzzle-table.js";
import { verifyFundingTx, render } from "../scripts/capture-puzzles.mjs";
import { decodeP2PKH } from "../app/src/reference/base58.js";

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });

test("the list is #71-#120, #71 is the configured default, and ranges are [2^(N-1), 2^N - 1]", () => {
  assert.deepEqual([...PUZZLE_ADDRESSES.keys()], Array.from({ length: 50 }, (_, i) => 71 + i));
  assert.equal(DEFAULT_PUZZLE, 71);
  assert.equal(PUZZLE_ADDRESSES.get(71), "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU");
  assert.equal(PUZZLE_TXID, "08389f34c98c606322740c0be6a7125d9860bb8d5cb182c02f98461e5fa6cd15");
  assert.deepEqual(puzzleRange(71), [0x400000000000000000n, 0x7fffffffffffffffffn]);
  assert.deepEqual(puzzleRange(120), [1n << 119n, (1n << 120n) - 1n]);
  assert.ok(puzzleRange(120)[1].toString(16).length <= 30, "every range fits the native worker (30 hex digits)");
  for (const a of PUZZLE_ADDRESSES.values()) assert.match(a, /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/);
});

test("every listed address is a valid P2PKH address (checksum), and all are different", async () => {
  for (const [n, a] of PUZZLE_ADDRESSES) assert.equal((await decodeP2PKH(a)).length, 20, `#${n}`);
  assert.equal(new Set(PUZZLE_ADDRESSES.values()).size, 50);
});

test("the generator refuses anything that is not the puzzle transaction", () => {
  const out = Array.from({ length: 256 }, (_, i) => ({ scriptpubkey_type: "p2pkh", value: (i + 1) * 100000, scriptpubkey_address: `addr${i + 1}` }));
  out[0].scriptpubkey_address = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH"; out[70].scriptpubkey_address = TARGET_ADDRESS;
  assert.equal(verifyFundingTx({ vout: out }, TARGET_ADDRESS).length, 256);
  assert.match(render(out), /\[72, "addr72"\]/);
  assert.throws(() => verifyFundingTx({ vout: out.slice(1) }, TARGET_ADDRESS), /256 outputs/);
  assert.throws(() => verifyFundingTx({ vout: out }, "1OtherAddress"), /output 71/);
  const v = out.map((o) => ({ ...o })); v[9].value = 1; assert.throws(() => verifyFundingTx({ vout: v }, TARGET_ADDRESS), /output 10 first paid/);
  const t = out.map((o) => ({ ...o })); t[3].scriptpubkey_type = "p2sh"; assert.throws(() => verifyFundingTx({ vout: t }, TARGET_ADDRESS), /not P2PKH/);
});

test("selection: a stored valid number is used; anything else means #71; Node default is #71", () => {
  assert.equal(TARGET_ADDRESS, PUZZLE_ADDRESSES.get(71)); assert.equal(RANGE_START, 1n << 70n); assert.equal(RANGE_END, (1n << 71n) - 1n);
  assert.equal(selectedPuzzle(mem({ [SELECTED_PUZZLE_KEY]: "72" })), 72);
  for (const bad of ["70", "121", "abc", "", "71.5", "-1"]) assert.equal(selectedPuzzle(mem({ [SELECTED_PUZZLE_KEY]: bad })), 71, bad);
  assert.equal(selectedPuzzle({ getItem() { throw new Error("blocked"); } }), 71);
  assert.equal(selectedPuzzle(null), 71);
});

test("balances: confirmed funded minus spent, first explorer that answers, cached for an hour", async () => {
  resetExplorerHealth();
  let calls = 0;
  const fetchFn = async (url) => {
    calls++;
    if (url.startsWith("https://mempool.space")) return { ok: false, status: 503 };
    const a = url.split("/address/")[1];
    return json({ chain_stats: { funded_txo_sum: a === PUZZLE_ADDRESSES.get(75) ? 1000 : 720000000, spent_txo_sum: a === PUZZLE_ADDRESSES.get(75) ? 1000 : 0 } });
  };
  assert.equal(await fetchBalance(PUZZLE_ADDRESSES.get(72), { fetchFn }), 720000000n);
  const st = mem(); let t = 0; const seen = [];
  const b = await loadBalances({ storage: st, fetchFn, now: () => t, onEach: (n, s) => seen.push([n, s]) });
  assert.equal(b.size, PUZZLES.size); assert.equal(b.get(75), 0n); assert.equal(seen.length, PUZZLES.size);
  calls = 0; await loadBalances({ storage: st, fetchFn, now: () => t + 59 * 60000 });
  assert.equal(calls, 0, "served from the cache for an hour");
  await loadBalances({ storage: st, fetchFn, now: () => t + 61 * 60000 });
  assert.ok(calls >= PUZZLES.size, "refreshed after an hour");
  const failing = await loadBalances({ storage: mem(), fetchFn: async () => { throw new Error("offline"); }, onEach: (n, s) => assert.equal(s, null) });
  assert.equal(failing.size, 0);
});

// a fake explorer holding one verified prize output for an address
const sha256d = (b) => createHash("sha256").update(createHash("sha256").update(b).digest()).digest();
const p2pkhTx = (h160, value) => {   // version 1, one dummy input, one P2PKH output, locktime 0
  const v = Buffer.alloc(8); v.writeBigUInt64LE(BigInt(value));
  const raw = Buffer.concat([Buffer.from("01000000", "hex"), Buffer.from([1]), Buffer.alloc(32, 7), Buffer.from("00000000", "hex"), Buffer.from([0]), Buffer.from("ffffffff", "hex"),
    Buffer.from([1]), v, Buffer.from([25, 0x76, 0xa9, 0x14]), Buffer.from(h160), Buffer.from([0x88, 0xac]), Buffer.from("00000000", "hex")]);
  return { hex: raw.toString("hex"), txid: Buffer.from(sha256d(raw)).reverse().toString("hex") };
};
const explorerFor = async (address, value) => {
  const tx = p2pkhTx(await decodeP2PKH(address), value);
  return async (url) => {
    if (url.endsWith(`/address/${address}/utxo`)) return json([{ txid: tx.txid, vout: 0, value, status: { confirmed: true } }]);
    if (url.endsWith(`/tx/${tx.txid}/hex`)) return { ok: true, status: 200, text: async () => tx.hex };
    return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
  };
};

test("choosing a puzzle fetches and verifies its prize outputs and keeps them; failure changes nothing", async () => {
  resetExplorerHealth();
  const a72 = PUZZLE_ADDRESSES.get(72), st = mem();
  const fetchFn = await explorerFor(a72, 720000000);
  const r = await choosePuzzle(72, { storage: st, fetchFn });
  assert.equal(r.ok, true, r.why);
  assert.equal(st.m.get(SELECTED_PUZZLE_KEY), "72");
  const u = cachedUtxos(a72, st);
  assert.equal(u.length, 1); assert.equal(u[0].value, 720000000); assert.match(u[0].prevTxHex, /^01000000/);
  assert.deepEqual(cachedUtxos(PUZZLE_ADDRESSES.get(73), st), [], "nothing cached for another puzzle");

  const st2 = mem({ [SELECTED_PUZZLE_KEY]: "71" });
  const off = await choosePuzzle(73, { storage: st2, fetchFn: async () => { throw new Error("offline"); } });
  assert.equal(off.ok, false); assert.match(off.why, /nothing was changed/);
  assert.equal(st2.m.get(SELECTED_PUZZLE_KEY), "71");
  // an explorer that lies about the previous transaction is not trusted
  const liar = await explorerFor(PUZZLE_ADDRESSES.get(74), 740000000);
  const bad = await choosePuzzle(74, { storage: mem(), fetchFn: async (url) => (url.includes("/hex") ? { ok: true, status: 200, text: async () => "00" } : liar(url)) });
  assert.equal(bad.ok, false);
  assert.equal((await choosePuzzle(70, { storage: mem() })).ok, false, "not in the list");
  const bundled = await choosePuzzle(71, { storage: mem(), bundled: () => [{ txid: "x" }], fetchFn: async () => { throw new Error("no network needed"); } });
  assert.equal(bundled.ok, true, "#71 ships its outputs: no fetch needed");
});

test("an explorer that fails or times out is asked last for 5 minutes, then first again; an answer clears it", () => {
  resetExplorerHealth();
  const [mempool, blockstream] = EXPLORERS;
  assert.deepEqual(explorerOrder(0, 0), [mempool, blockstream]);
  assert.deepEqual(explorerOrder(1, 0), [blockstream, mempool], "balances alternate their first explorer");
  markExplorer(mempool, false, 1000);
  assert.deepEqual(explorerOrder(0, 2000), [blockstream, mempool], "just failed: asked last");
  assert.deepEqual(explorerOrder(1, 2000), [blockstream, mempool]);
  assert.deepEqual(explorerOrder(0, 1000 + EXPLORER_PENALTY_MS + 1), [mempool, blockstream], "5 minutes later: back in turn");
  markExplorer(mempool, false, 0); markExplorer(mempool, true);
  assert.deepEqual(explorerOrder(0, 1), [mempool, blockstream], "an answer clears it at once");
  resetExplorerHealth();
});

test("a stalled explorer: the switch moves on within seconds, says which explorer it asks, and the next switch skips it", async () => {
  resetExplorerHealth();
  const a72 = PUZZLE_ADDRESSES.get(72);
  const good = await explorerFor(a72, 720000000);
  const tried = []; let stalled = 0;
  const fetchFn = (url, o = {}) => {
    if (url.startsWith("https://mempool.space")) {   // the stuck connection: never answers, only the timeout ends it
      stalled++;
      return new Promise((_, rej) => o.signal && o.signal.addEventListener("abort", () => rej(o.signal.reason || new Error("aborted"))));
    }
    return good(url);
  };
  const t0 = Date.now();
  const r = await choosePuzzle(72, { storage: mem(), fetchFn, onTry: (h) => tried.push(h), ...{} });
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(tried, ["mempool.space", "blockstream.info"]);
  assert.ok(Date.now() - t0 < 10000, `moved on in ${Date.now() - t0} ms, not a minute`);
  tried.length = 0; const before = stalled;
  assert.equal((await choosePuzzle(72, { storage: mem(), fetchFn, onTry: (h) => tried.push(h) })).ok, true);
  assert.deepEqual(tried, ["blockstream.info"], "the stalled explorer is not asked first again");
  assert.equal(stalled, before);
  resetExplorerHealth();
});

test("balances are saved as each arrives, so a reload in the middle keeps what was already fetched", async () => {
  resetExplorerHealth();
  const order = [];
  const st = mem(); const set = st.setItem; st.setItem = (k, v) => { if (k === "puzzlebox.balances") order.push("save"); return set(k, v); };
  const fetchFn = async (url) => { order.push("fetch"); return url.startsWith("https://mempool.space") ? { ok: false, status: 503 } : json({ chain_stats: { funded_txo_sum: 5, spent_txo_sum: 0 } }); };
  await loadBalances({ storage: st, fetchFn });
  assert.ok(order.indexOf("save") < order.lastIndexOf("fetch"), "saved before the last lookup, not only at the end");
  assert.ok(order.filter((x) => x === "save").length >= PUZZLES.size);
  resetExplorerHealth();
});

test("captureUtxos never throws and reports why", async () => {
  const r = await captureUtxos(PUZZLE_ADDRESSES.get(80), { storage: mem(), fetchFn: async () => ({ ok: true, status: 200, json: async () => [] }) });
  assert.equal(r.ok, false); assert.ok(r.note);
});

test("the table: #71-#120 by scan, #135-#160 by kangaroo with their on-chain public keys", () => {
  assert.equal(PUZZLES.size, 57);
  assert.equal(PUZZLES.get(71).method, "scan"); assert.equal(PUZZLES.get(120).method, "scan");
  assert.equal(PUZZLES.get(75).method, "scan", "#75 stays a scan puzzle (it is in the 71-120 list)");
  for (const n of [135, 140, 145, 150, 155, 160]) { const p = PUZZLES.get(n); assert.equal(p.method, "kangaroo"); assert.match(p.pubkey, /^0[23][0-9a-f]{64}$/); }
  assert.equal(selectedPuzzle(mem({ [SELECTED_PUZZLE_KEY]: "140" })), 140);
  assert.equal(selectedPuzzle(mem({ [SELECTED_PUZZLE_KEY]: "130" })), 71, "#130 is in neither list");
});

test("practice puzzle: only #39, a solved scan puzzle whose address matches its published key", async () => {
  assert.equal(PRACTICE_PUZZLE, 39);
  assert.deepEqual([...PUZZLES.values()].filter((p) => p.practice).map((p) => p.n), [39]);
  const p = PUZZLES.get(39);
  assert.equal(p.method, "scan");
  const { privToAddress } = await import("../app/src/reference/address.js");
  const key = 0x4b5f8303e9n, [lo, hi] = puzzleRange(39);
  assert.ok(key >= lo && key <= hi);
  assert.equal(await privToAddress(key), p.address);
  assert.equal(selectedPuzzle({ getItem: () => "39" }), 39);
});

test("practice puzzle: choosing it needs no prize outputs, as nothing is ever claimed", async () => {
  const st = new Map();
  const r = await choosePuzzle(39, { storage: { getItem: (k) => st.get(k) ?? null, setItem: (k, v) => st.set(k, v) },
    fetchFn: async () => { throw new Error("must not be asked"); } });
  assert.equal(r.ok, true); assert.equal(r.address, PUZZLES.get(39).address);
});
