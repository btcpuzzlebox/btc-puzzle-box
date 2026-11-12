// Loads the third-party libraries the CLAIM needs: @scure/btc-signer + @scure/base (build and sign the transaction)
// and nostr-tools (the encrypted relay copy). These run with the private key in scope, on the one day it matters.
//
// Policy:
//   * VENDORED (app/vendor/MANIFEST.json exists, created by `npm run vendor:claim`): the bundles in app/vendor are the
//     ONLY source. Each file is fetched as bytes, its SHA-256 is compared with the manifest, and exactly those verified
//     bytes are what gets executed. A missing file, a mismatch or an unexpected build is an error, and there is NO
//     fallback to a CDN: a tampered or damaged bundle must fail loudly, not silently switch sources.
//   * NOT VENDORED (no manifest): the previous behaviour, a pinned esm.sh import, so nothing breaks before the one-off
//     vendoring step. The startup preflight warns about it.
//
// Nothing here touches the network or third-party code at module scope.

// The pinned esm.sh specifiers are byte-identical to the ones the code used before (a test loader may map them).
const CDN = Object.freeze({
  btc: "https://esm.sh/@scure/btc-signer@1.3.0",
  base: "https://esm.sh/@scure/base@1.1.5",
  nostr: "https://esm.sh/nostr-tools@2.24.1",
});
export const VENDOR_FILES = Object.freeze({ btc: "btc-signer.js", base: "scure-base.js", nostr: "nostr-tools.js" });
export const CDN_SPECIFIERS = CDN;

// Exactly what the claim code calls (kept in sync with the code by test/claim-wiring.test.js). Checked right after a
// library loads, so an incompatible build is found at startup rather than when a key turns up.
export const EXPECTED_EXPORTS = Object.freeze({
  btc: ["Transaction"],
  base: ["hex.encode", "hex.decode"],
  nostr: ["generateSecretKey", "nip19.decode", "nip59.wrapEvent"],
});

const resolvePath = (mod, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), mod);
const SHA256_RE = /^[0-9a-f]{64}$/;

export const createClaimLibs = ({ vendorUrl, fetchBytes, sha256Hex, importModule, importCdn, deadlineMs = 15000 }) => {
  const fileUrl = (name) => new URL(name, vendorUrl).href;
  let manifestPromise;
  const cache = new Map();

  const withDeadline = (p, what) => {
    let timer;
    return Promise.race([
      p,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no response after ${deadlineMs / 1000}s`)), deadlineMs); }),
    ]).finally(() => clearTimeout(timer));
  };

  // -> { state: "absent" } | { state: "invalid", error } | { state: "present", manifest }
  const readManifest = () => {
    if (!manifestPromise) {
      manifestPromise = (async () => {
        const bytes = await fetchBytes(fileUrl("MANIFEST.json"));
        if (bytes == null) return { state: "absent" };
        let m;
        try { m = JSON.parse(new TextDecoder().decode(bytes)); } catch { return { state: "invalid", error: "MANIFEST.json is not valid JSON" }; }
        const b = m && typeof m === "object" ? m.bundles : null;
        if (!b || typeof b !== "object") return { state: "invalid", error: "MANIFEST.json has no bundle list" };
        for (const file of Object.values(VENDOR_FILES)) {
          if (!b[file] || !SHA256_RE.test(String(b[file].sha256))) return { state: "invalid", error: `MANIFEST.json has no valid hash for ${file}` };
        }
        return { state: "present", manifest: m };
      })().catch((e) => { manifestPromise = undefined; throw new Error(`cannot read the vendored-libraries manifest: ${e.message}`); });
    }
    return manifestPromise;
  };

  const loadOnce = async (key) => {
    const mf = await readManifest();
    if (mf.state === "invalid") throw new Error(`vendored libraries: ${mf.error}. Re-run "npm run vendor:claim" or restore app/vendor from your repository`);
    let mod, source;
    if (mf.state === "absent") {
      mod = await importCdn(CDN[key]); source = "cdn";
    } else {
      const file = VENDOR_FILES[key];
      const bytes = await fetchBytes(fileUrl(file));
      if (bytes == null) throw new Error(`vendored library ${file} is missing although MANIFEST.json exists; refusing to fall back to a CDN`);
      const want = mf.manifest.bundles[file].sha256, got = await sha256Hex(bytes);
      if (got !== want) throw new Error(`vendored library ${file} does not match MANIFEST.json (sha256 ${got.slice(0, 12)}... instead of ${want.slice(0, 12)}...); refusing to load it`);
      mod = await importModule(bytes, fileUrl(file)); source = "vendored";
    }
    const missing = EXPECTED_EXPORTS[key].filter((p) => typeof resolvePath(mod, p) !== "function");
    if (missing.length) throw new Error(`the ${key} library (${source}) does not provide what the claim code needs: ${missing.join(", ")}`);
    return { mod, source };
  };

  // Cached per library; the cache is cleared on ANY failure so one transient problem cannot become permanent.
  const load = (key) => {
    if (!cache.has(key)) {
      cache.set(key, withDeadline(loadOnce(key), `${key} library load`).catch((e) => { cache.delete(key); throw e; }));
    }
    return cache.get(key);
  };

  return {
    loadBtcSigner: async () => ({ btc: (await load("btc")).mod, hex: (await load("base")).mod.hex }),
    loadNostrTools: async () => (await load("nostr")).mod,

    // Startup check. Vendored: loads and verifies all three, locally and without network. Not vendored: reports it
    // without loading anything (so a CDN is not contacted on every start).
    preflight: async () => {
      let mf;
      try { mf = await readManifest(); } catch (e) { return { mode: "broken", ok: false, problems: [e.message] }; }
      if (mf.state === "absent") return { mode: "cdn", ok: true, problems: [] };
      if (mf.state === "invalid") return { mode: "broken", ok: false, problems: [mf.error] };
      const problems = [];
      for (const key of ["btc", "base", "nostr"]) {
        try { await load(key); } catch (e) { problems.push(e.message); }
      }
      return { mode: problems.length ? "broken" : "vendored", ok: problems.length === 0, problems, versions: mf.manifest.pinned || {} };
    },
  };
};

// ---- browser wiring (the defaults used by the app) ----
const IS_HTTP = /^https?:/.test(import.meta.url);
// Run from Node straight off the file system (the claim rehearsal, tests): read app/vendor from disk instead of over HTTP.
// Never true in the app: there the page is served over http(s), so the browser path below is used.
const IS_NODE_FILE = /^file:/.test(import.meta.url) && typeof process !== "undefined" && !!(process.versions && process.versions.node);

const defaultFetchBytes = async (url) => {
  if (IS_NODE_FILE) {
    const [{ readFile }, { fileURLToPath }] = await Promise.all([import("node:fs/promises"), import("node:url")]);
    try { return new Uint8Array(await readFile(fileURLToPath(url))); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  }
  if (!IS_HTTP) return null;                       // neither served over http(s) nor a Node file: nothing is vendored here
  const r = await fetch(url, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return new Uint8Array(await r.arrayBuffer());
};
export const defaultSha256Hex = async (bytes) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const defaultImportModule = async (bytes) => {
  // Node cannot import blob: URLs; a data: URL carries the same verified bytes.
  if (IS_NODE_FILE) return import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64"));
  // The bundles are self-contained, so they can be executed from the exact verified bytes via a blob URL.
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  try { return await import(url); } finally { URL.revokeObjectURL(url); }
};

export const claimLibs = createClaimLibs({
  vendorUrl: new URL("../vendor/", import.meta.url).href,
  fetchBytes: defaultFetchBytes,
  sha256Hex: defaultSha256Hex,
  importModule: defaultImportModule,
  importCdn: (specifier) => import(specifier),
  deadlineMs: 15000,
});

export const loadBtcSigner = claimLibs.loadBtcSigner;
export const loadNostrTools = claimLibs.loadNostrTools;
export const claimLibsPreflight = claimLibs.preflight;
