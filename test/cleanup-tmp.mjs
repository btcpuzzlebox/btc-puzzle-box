// Loaded with --import by the test commands (package.json). Every folder a test creates with mkdtemp directly under the
// system temp folder is recorded and removed when that test process exits, pass or fail, so test runs no longer pile up
// kp-* folders in /tmp (there were 3,500 of them). KEEP_TEST_TMP=1 keeps them, for debugging a failure.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const roots = new Set([path.resolve(os.tmpdir())]);
try { roots.add(fs.realpathSync(os.tmpdir())); } catch { /* the plain path is enough */ }
const made = new Set();
const record = (dir) => { try { const d = path.resolve(dir); if (roots.has(path.dirname(d))) made.add(d); } catch { /* not ours to track */ } return dir; };

const mkdtempSync = fs.mkdtempSync, mkdtemp = fs.promises.mkdtemp, mkdtempCb = fs.mkdtemp;
fs.mkdtempSync = (...a) => record(mkdtempSync(...a));
fs.promises.mkdtemp = async (...a) => record(await mkdtemp(...a));
fs.mkdtemp = (prefix, opts, cb) => {
  const done = typeof opts === "function" ? opts : cb;
  const o = typeof opts === "function" ? undefined : opts;
  return mkdtempCb(prefix, o, (err, dir) => { if (!err) record(dir); done(err, dir); });
};
syncBuiltinESMExports();   // `import { mkdtempSync } from "node:fs"` sees the wrapped one too

process.on("exit", () => {
  if (process.env.KEEP_TEST_TMP) return;
  for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
