// app/src/coordinator.js and app/src/shaders/search.js: how a dispatch is split into workgroups and
// keys per thread, for every shader variant in the table. Pure JS, no GPU: the numbers a kernel
// would be handed, and the bounds that fail silently if they are crossed (the offset table's 22
// bits, the whole-batch stride, the chunk-start floor).
import test from "node:test";
import assert from "node:assert";

globalThis.localStorage = { getItem: () => null, setItem() {} };
const { SearchCoordinator } = await import("../app/src/coordinator.js");
const { KERNEL_VARIANTS, SHIPPED_KERNEL, CANDIDATE_KERNEL, BATCH_KEYS, OFFSET_TABLE_BITS, kernelName, kernelVariant, buildSearchWGSL, searchWGSL } =
  await import("../app/src/shaders/search.js");
const { scalarMul } = await import("../app/src/reference/secp.js");

const MAX_KEYS_PER_DISPATCH = 1 << 28;   // the ramp's ceiling in coordinator.js
const DEFAULT_DISPATCH_KEYS = 32_896;
const names = Object.keys(KERNEL_VARIANTS);
const coordinatorFor = (name) => { const c = new SearchCoordinator(); c.kernel = name; c.variant = kernelVariant(name); return c; };

test("every variant's stride is a whole number of batches and its workgroup size a power of two", () => {
  for (const name of names) {
    const v = KERNEL_VARIANTS[name];
    assert.equal(v.keysPerThread % BATCH_KEYS, 0, name);
    assert.ok(Number.isInteger(Math.log2(v.workgroupSize)) && v.workgroupSize >= 32 && v.workgroupSize <= 256, name);
  }
  assert.ok(KERNEL_VARIANTS[SHIPPED_KERNEL] && KERNEL_VARIANTS[CANDIDATE_KERNEL]);
  assert.equal(KERNEL_VARIANTS[SHIPPED_KERNEL].keysPerThread, 514);
  assert.equal(KERNEL_VARIANTS[SHIPPED_KERNEL].workgroupSize, 64);
});

test("partition: every key size up to the ramp's ceiling stays inside the offset table, for every variant", () => {
  for (const name of names) {
    const c = coordinatorFor(name), { workgroupSize: wg, keysPerThread: S } = c.variant;
    for (let desired = wg; desired <= MAX_KEYS_PER_DISPATCH; desired = Math.floor(desired * 1.25) + 1) {
      const { workgroups, keysPerThread } = c.partition(desired);
      const threads = workgroups * wg;
      assert.ok(workgroups >= 1 && keysPerThread >= 1 && keysPerThread <= S, `${name} ${desired}`);
      assert.ok(threads * keysPerThread >= desired, `${name} ${desired}: covers the request`);
      assert.ok(threads - 1 < 2 ** OFFSET_TABLE_BITS, `${name} ${desired}: highest thread index fits ${OFFSET_TABLE_BITS} bits`);
      if (workgroups > 1) assert.equal(keysPerThread, S, `${name} ${desired}: only a one-workgroup dispatch shrinks its stride`);
    }
  }
});

test("partition: a request past the offset-table bound throws, for every variant", () => {
  for (const name of names) {
    const c = coordinatorFor(name), { workgroupSize: wg, keysPerThread: S } = c.variant;
    assert.throws(() => c.partition(wg * S * (2 ** OFFSET_TABLE_BITS / wg + 1)), /offset-table bound/, name);
  }
});

test("the first, uncalibrated dispatch stays 32,896 keys whatever the kernel's keys per thread", () => {
  assert.equal(new SearchCoordinator().keysPerDispatch, DEFAULT_DISPATCH_KEYS);
  for (const name of names) {
    const c = coordinatorFor(name), { workgroupSize: wg, keysPerThread: S } = c.variant;
    const { workgroups, keysPerThread } = c.partition(DEFAULT_DISPATCH_KEYS);
    // one workgroup when it can hold the size, two of 32 threads when a 32-wide kernel cannot
    assert.equal(workgroups, Math.ceil(DEFAULT_DISPATCH_KEYS / (wg * S)), name);
    assert.equal(keysPerThread, Math.min(S, Math.ceil(DEFAULT_DISPATCH_KEYS / (workgroups * wg))), name);
    const total = workgroups * wg * keysPerThread;
    assert.ok(total >= DEFAULT_DISPATCH_KEYS && total < DEFAULT_DISPATCH_KEYS + wg, `${name}: ${total} keys`);
  }
  assert.deepEqual(coordinatorFor(SHIPPED_KERNEL).partition(DEFAULT_DISPATCH_KEYS), { workgroups: 1, keysPerThread: 514 });
});

test("hit reconstruction: thread * stride + offset reaches the last key of a dispatch", () => {
  for (const name of names) {
    const c = coordinatorFor(name), { workgroupSize: wg } = c.variant;
    for (const desired of [DEFAULT_DISPATCH_KEYS, 5_000_000]) {
      const { workgroups, keysPerThread: S } = c.partition(desired);
      const threads = workgroups * wg, total = threads * S;
      assert.equal((threads - 1) * S + (S - 1), total - 1, `${name} ${desired}: the last key`);
    }
  }
});

test("the chunk start is floored at BATCH_KEYS + 1, so no kG table entry can equal a batch centre", () => {
  const c = new SearchCoordinator();
  c.running = true;
  const { chunkPriv, basePubAffine } = c.prepareChunk({ rangeStart: 1n, rangeEnd: 1n });
  assert.equal(chunkPriv, BigInt(BATCH_KEYS + 1));
  assert.deepEqual(basePubAffine, scalarMul(BigInt(BATCH_KEYS + 1)));
});

test("the offset table holds (2^k * stride) * G for the stride it was built for", () => {
  for (const name of [SHIPPED_KERNEL, CANDIDATE_KERNEL]) {
    const c = coordinatorFor(name), S = c.variant.keysPerThread;
    const t = c.buildOffsetTable(S);
    assert.equal(t.length, OFFSET_TABLE_BITS * 64);
    const big = (off) => { let n = 0n; for (let i = 31; i >= 0; i--) n = (n << 8n) | BigInt(t[off + i]); return n; };
    for (const k of [0, 1, OFFSET_TABLE_BITS - 1]) {
      const [x, y] = scalarMul(BigInt(S) * 2n ** BigInt(k));
      assert.equal(big(k * 64), x, `${name} k=${k} x`);
      assert.equal(big(k * 64 + 32), y, `${name} k=${k} y`);
    }
    assert.equal(c.buildOffsetTable(S), t, "cached by stride");
  }
});

test("?kernel= picks a variant; no parameter, or an unknown name, is the shipped kernel", () => {
  assert.equal(kernelName(""), SHIPPED_KERNEL);
  assert.equal(kernelName(undefined), SHIPPED_KERNEL);
  assert.equal(kernelName("?kernel=a"), SHIPPED_KERNEL);
  assert.equal(kernelName("?console=1&kernel=nonsense"), SHIPPED_KERNEL);
  assert.equal(kernelName("?kernel=constructor"), SHIPPED_KERNEL);
  assert.equal(kernelName("?kernel=b"), CANDIDATE_KERNEL);
  for (const name of names) assert.equal(kernelName(`?kernel=${name}`), name);
});

test("the shipped variant's WGSL is the exported searchWGSL, and an override variant carries WG_SIZE", () => {
  assert.equal(buildSearchWGSL(KERNEL_VARIANTS[SHIPPED_KERNEL]), searchWGSL);
  assert.match(searchWGSL, /@workgroup_size\(64\)/);
  assert.doesNotMatch(searchWGSL, /override WG_SIZE/);
  for (const name of names.filter((n) => KERNEL_VARIANTS[n].wgOverride)) {
    const w = buildSearchWGSL(KERNEL_VARIANTS[name]);
    assert.match(w, new RegExp(`override WG_SIZE: u32 = ${KERNEL_VARIANTS[name].workgroupSize}u;`), name);
    assert.match(w, /@workgroup_size\(WG_SIZE\)/, name);
  }
});

// Safari caps function-scope private memory at 8 KB. Counted the blunt way, every `var x: array<T, N>` in the
// whole shader, as if all were live at once, so a pass means there is room to spare.
test("function-scope arrays stay under 8 KB for every variant", () => {
  const size = { U256: 32, U512: 64, u32: 4 };
  for (const name of names) {
    const w = buildSearchWGSL(KERNEL_VARIANTS[name]);
    let bytes = 0;
    for (const m of w.matchAll(/\bvar\s+\w+\s*:\s*array<\s*(U256|U512|u32)\s*,\s*([A-Za-z_0-9]+?)u?\s*>/g)) {
      const n = /^\d+$/.test(m[2]) ? Number(m[2]) : Number(w.match(new RegExp(`const ${m[2]}: u32 = (\\d+)u`))[1]);
      bytes += size[m[1]] * n;
    }
    assert.ok(bytes > 4000 && bytes < 8192, `${name}: ${bytes} bytes`);
  }
});

test("the unrolled hash variants keep no table index and no straight-line field multiply", () => {
  const w = buildSearchWGSL({ ...KERNEL_VARIANTS[SHIPPED_KERNEL], unrolledHash: true });
  const sha = w.slice(w.indexOf("fn sha256_pubkey33"), w.indexOf("fn sha256_short"));
  const rmd = w.slice(w.indexOf("fn ripemd160_sha32"), w.indexOf("fn ripemd160_short"));
  for (const body of [sha, rmd]) {
    assert.doesNotMatch(body, /SHA_K|RM_[RSK]_/);
    assert.doesNotMatch(body, /fp_mul|fp_sqr/);
  }
  assert.equal((sha.match(/let t1_\d+/g) || []).length, 64);
  assert.equal((rmd.match(/let T = /g) || []).length, 80);
});
