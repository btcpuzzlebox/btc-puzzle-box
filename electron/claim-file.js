'use strict';
// The claim file (CONTEXT.md): a plain-text file with a claim's signed transactions and how to submit them privately, in
// case the app cannot (a pool down for days, the app unable to run). Never the key. It is written as soon as a claim is
// signed (first the standard variant, then both once Rebar Shield's has been built), kept in the data folder:
//
//   <dir>/claim-<id>-<standard txid[0:12]>[-<shield txid[0:12]>].txt    a claim in progress (0600, folder 0700)
//   <dir>/done/<the same name>                                          once a pool accepted it: moved, never deleted
//   <dir>/superseded/<the same name>                                    the claim was built again: the older file is kept
//
// "Accepted" does not mean "mined" (the 2026-07-27 dry run), so the file stays. The text is a pure function of the record
// (no clock), so writing the same record twice gives the same bytes and the second write does nothing. A name that
// exists with other content is left as it is. Only files whose name matches NAME_RE are ever touched here.
// Pure Node; fs is injectable for tests.
const nodeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NAME_RE = /^claim-[0-9a-f]{16}-[0-9a-f]{12}(-[0-9a-f]{12})?\.txt$/;

// The hosts are the app's own (app/src/config.js). No public explorer, node or wallet is named: they are what to avoid.
const GUIDE = [
  'Submit the STANDARD hex privately at slipstream.mara.com (its web submit page). The SHIELD hex is only valid at Rebar',
  'Shield (shield.rebarlabs.io), which the app already uses; no other miner will take it.',
  '',
  'Never paste either hex into a public explorer, a public node or a wallet\'s broadcast. That reveals the public key, and a',
  'puzzle key\'s narrow range then falls to a kangaroo search: the prize is taken before your transaction confirms.',
  '',
  'If no private service accepts it, wait and keep the app running: while the claim is not abandoned it retries, with',
  'pauses that grow from 30 seconds to 15 minutes. After "Stop retrying the prize claim" the app sends nothing more, and',
  'this file is yours to submit.',
  '',
  'Staleness: the fees and the inputs were fixed when the claim was signed, and none of these transactions can be given',
  'another fee without the key. Where HIGHER-FEE VERSIONS are listed, one of them can replace a STANDARD transaction that',
  'is not confirming. This file is dead once any prize outpoint listed above is spent, which the app\'s claim status',
  'reports. If the app builds the claim again, a newer file replaces this one (this one is then kept in superseded/).',
  '',
  'Only one of these transactions can ever confirm, because all spend the same inputs, and all pay the same payout address.',
].join('\n');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const num = (n) => (Number.isFinite(Number(n)) && n !== null && n !== undefined ? String(n) : 'unknown');

// the file's content: everything from the record, nothing from the clock
function text(record) {
  const s = record.signed;
  if (!s) throw new Error('there is no signed claim to write');
  const sh = s.shield || null;
  const out = [];
  out.push(`BTC Puzzle Box claim file: puzzle #${record.puzzle}`);
  out.push(`Claim: ${record.id}`);
  out.push(Number.isFinite(s.at) ? `Signed: ${new Date(s.at).toISOString()}` : 'Signed: unknown (signed before this file was written by the app)');
  out.push(`Payout address: ${record.payout}`);
  out.push('Prize outpoints:');
  const utxos = Array.isArray(record.utxos) ? record.utxos : [];
  for (const u of utxos) out.push(`  ${u.txid}:${u.vout} (${u.value} sats)`);
  if (!utxos.length) out.push('  unknown');
  out.push('');
  out.push('STANDARD (for MARA Slipstream)');
  out.push(`Txid: ${s.txid}`);
  out.push(`Fee: ${num(s.fee)} sats`);
  out.push(`Fee rate: ${num(s.feeRateSatPerVb)} sat/vB`);
  out.push(`Pays you: ${num(s.userAmount)} sats`);
  out.push(`STANDARD HEX: ${s.standardHex}`);
  out.push('');
  if (sh) {
    out.push(`SHIELD (for Rebar Shield only: 0 network fee, pays Shield ${num(sh.shieldFee)} sats)`);
    out.push(`Txid: ${sh.txid}`);
    out.push(`Pays you: ${num(sh.userAmount)} sats`);
    out.push(`SHIELD HEX: ${sh.hex}`);
  } else {
    out.push('SHIELD: none (Rebar Shield was not reachable when the claim was signed)');
  }
  if (Array.isArray(s.ladder) && s.ladder.length) {
    out.push('');
    out.push('HIGHER-FEE VERSIONS (of the STANDARD transaction, for MARA Slipstream; submit privately only)');
    for (const v of s.ladder) {
      out.push(`Fee rate: ${num(v.feeRateSatPerVb)} sat/vB`);
      out.push(`Fee: ${num(v.fee)} sats`);
      out.push(`Pays you: ${num(v.userAmount)} sats`);
      out.push(`Txid: ${v.txid}`);
      out.push(`HIGHER-FEE HEX: ${v.hex}`);
    }
  }
  out.push('');
  out.push('HOW TO SUBMIT');
  out.push(GUIDE);
  return out.join('\n') + '\n';
}

const nameOf = (record) => {
  const s = record.signed;
  return `claim-${record.id}-${String(s.txid).slice(0, 12)}${s.shield ? `-${String(s.shield.txid).slice(0, 12)}` : ''}.txt`;
};

function createClaimFiles({ dir, fs = nodeFs, log = () => {} } = {}) {
  if (!dir) throw new Error('claim files need a folder');
  const doneDir = path.join(dir, 'done'), oldDir = path.join(dir, 'superseded');
  const ensureDirs = () => {
    fs.mkdirSync(doneDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(oldDir, { recursive: true, mode: 0o700 });
    for (const d of [dir, doneDir, oldDir]) { try { fs.chmodSync(d, 0o700); } catch { /* best effort */ } }
  };
  const idFiles = (id) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names.filter((n) => NAME_RE.test(n) && n.startsWith(`claim-${id}-`));
  };

  // Write the record's file. Returns { file, written }, or null if the record is not signed. Throws a plain-English error.
  function writeAuto(record) {
    if (!record || !record.signed) return null;
    const name = nameOf(record), file = path.join(dir, name), body = text(record);
    ensureDirs();
    let written = false;
    try {
      fs.writeFileSync(file, body, { mode: 0o600, flag: 'wx' });
      written = true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw new Error(`could not write the claim file (${e && e.message ? e.message : e})`);
      let have = null;
      try { have = fs.readFileSync(file, 'utf8'); } catch { /* handled below */ }
      if (have !== body) { log(`claim file ${name} exists with other content: left as it is, nothing written`); return { file, written: false }; }
    }
    if (written) {
      let back = null;
      try { back = fs.readFileSync(file, 'utf8'); } catch { /* compared below */ }
      if (back !== body) {
        try { fs.unlinkSync(file); } catch { /* none */ }
        throw new Error('the claim file did not read back the same');
      }
      log(`claim file ${name} written`);
    }
    // the file is in place: an older one of this claim (the standard-only file, or a transaction since rebuilt) goes
    for (const n of idFiles(record.id)) {
      if (n === name) continue;
      // kept, not deleted: a pool may still hold that transaction. A name already in superseded/ is the same transaction.
      const to = path.join(oldDir, n);
      try {
        if (fs.existsSync(to)) fs.unlinkSync(path.join(dir, n)); else fs.renameSync(path.join(dir, n), to);
        log(`claim file ${n} replaced by ${name}`);
      } catch (e) { log(`claim file ${n} could not be moved to superseded/ (${e.message})`); }
    }
    return { file, written };
  }

  // A pool accepted the claim: its files move to done/ (never deleted). A name already there is skipped.
  function retire(id) {
    const names = idFiles(id);
    if (!names.length) return [];
    ensureDirs();
    const moved = [];
    for (const n of names) {
      const to = path.join(doneDir, n);
      if (fs.existsSync(to)) { log(`claim file ${n}: done/ already has that name, not moved`); continue; }
      try { fs.renameSync(path.join(dir, n), to); moved.push(n); } catch (e) { log(`claim file ${n} could not be moved to done/ (${e.message})`); }
    }
    return moved;
  }

  // A copy where the user asks: never over an existing file, read back before it counts.
  function saveCopy(record, dest) {
    const body = text(record);
    try {
      fs.writeFileSync(dest, body, { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (e && e.code === 'EEXIST') { const x = new Error('a file with that name already exists: choose another name'); x.code = 'EEXIST'; throw x; }
      throw new Error(`could not save the claim file (${e && e.message ? e.message : e})`);
    }
    let back = null;
    try { back = fs.readFileSync(dest, 'utf8'); } catch { /* compared below */ }
    if (back === null || sha256(back) !== sha256(body)) {
      try { fs.unlinkSync(dest); } catch { /* none */ }
      throw new Error('the copy did not read back the same');
    }
    return { savedTo: dest };
  }

  return { dir, nameOf, text, writeAuto, retire, saveCopy };
}

module.exports = { createClaimFiles, GUIDE, NAME_RE, text, nameOf };
