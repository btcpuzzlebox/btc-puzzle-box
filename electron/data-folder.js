'use strict';
// The app's data folder (claim key, claims in progress, FOUND-KEY files, settings, the page's storage) is
// ~/.config/BTC Puzzle Box. Versions before the rename used ~/.config/Krackpot: on the first start of a renamed version
// that folder is moved here, once, in one rename (same disk, so nothing is copied and nothing can be half-moved).
//
//   * only the old folder exists          -> it is renamed to the new one
//   * the new one exists but holds no app data (Electron or a crash reporter made it empty-ish) while the old one
//     does                                -> the new one is set aside (renamed .empty-<time>, never deleted), then the move
//   * the move fails (permissions, another disk) -> the old folder keeps being used, so nothing is ever lost
//   * otherwise                           -> the new folder
// With move: false (`--show-found-key`, which may run beside the app) nothing is moved: the folder that holds the data is used.
// Pure Node; fs is injectable for tests.
const nodeFs = require('node:fs');
const path = require('node:path');

const OLD_NAME = 'Krackpot';                 // the folder of versions before the rename (kept only for this move)
const NEW_NAME = 'BTC Puzzle Box';
const MARKERS = ['config.json', 'claim-key', 'claims', 'Local Storage'];   // what makes a folder "the app's data"

function resolveDataFolder(appData, { move = true, fs = nodeFs, now = () => Date.now(), log = () => {} } = {}) {
  const oldDir = path.join(appData, OLD_NAME), newDir = path.join(appData, NEW_NAME);
  const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
  const hasData = (d) => MARKERS.some((m) => exists(path.join(d, m)));
  if (!exists(oldDir) || !hasData(oldDir)) return newDir;
  if (exists(newDir) && hasData(newDir)) return newDir;   // already moved (an old folder made again later is left alone)
  if (!move) return oldDir;
  try {
    if (exists(newDir)) fs.renameSync(newDir, `${newDir}.empty-${now()}`);
    fs.renameSync(oldDir, newDir);
    log(`data folder moved: ${oldDir} -> ${newDir}`);
    return newDir;
  } catch (e) {
    log(`could not move the data folder (${e.message}); using ${oldDir}`);
    return oldDir;
  }
}

module.exports = { resolveDataFolder, OLD_NAME, NEW_NAME };
