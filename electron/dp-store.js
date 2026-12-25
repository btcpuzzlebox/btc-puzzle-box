'use strict';
// Distinguished-point store for long kangaroo searches: records on disk, a small index in memory.
//
//   file:   64-byte records, appended as they arrive (a crash loses nothing): x (32 bytes, big-endian), then the signed
//           distance (32 bytes, big-endian, sign and magnitude) with the kangaroo's kind in the top bit (1 = wild) and the
//           sign in the next (1 = negative). Distances stay far below 2^254.
//   memory: open addressing over two Uint32Arrays: a 32-bit key from x (bits 96..127, not the bits the walk or the DP
//           test uses) and the record number + 1, at a load factor of 3/8..3/4: 11-21 bytes per point (13.5 million points
//           in ~150-290 MB, where a JavaScript Map needed 2.7 GB).
// A key match is confirmed against the full x read back from the file. add() returns null (new point), { same: true }
// (two kangaroos met without telling the key: re-seed one), or { key } (the collision gives a key that checks out). The
// point that gave the key is stored too, so that load() finds the key again if the app dies before it is saved.
const fs = require('node:fs');

const REC = 64;
const TYPE_BIT = 0x80, SIGN_BIT = 0x40;

class DpFileStore {
  // resolve(a, b) -> key | null for two records { type, dist } on the same x (app/src/kangaroo.js resolveCollision bound to Q)
  constructor({ file, resolve, initialCapacity = 1 << 16, keyBits = 32 }) {
    this.file = file; this.resolve = resolve; this.keyMask = keyBits >= 32 ? 0xffffffff : (2 ** keyBits - 1);
    this.cap = 1; while (this.cap < initialCapacity) this.cap *= 2;
    this.keys = new Uint32Array(this.cap); this.refs = new Uint32Array(this.cap);
    this.size = 0; this.tame = 0; this.wild = 0;
    // read-write, created if missing; not append mode, where writes ignore their position and land at the end of the file
    this.fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
    this.count = Math.floor(fs.fstatSync(this.fd).size / REC);
    fs.ftruncateSync(this.fd, this.count * REC);   // drop a torn last record (crash mid-write), so record n stays at n * REC
    this.rbuf = Buffer.alloc(REC);
  }

  static encode(x, type, dist) {
    const b = Buffer.alloc(REC);
    b.write(x.toString(16).padStart(64, '0'), 0, 'hex');
    const mag = dist < 0n ? -dist : dist;
    if (mag >= 1n << 254n) throw new Error('distance out of range');
    b.write(mag.toString(16).padStart(64, '0'), 32, 'hex');
    if (dist < 0n) b[32] |= SIGN_BIT;
    if (type === 'wild') b[32] |= TYPE_BIT;
    return b;
  }
  static decode(b) {
    const x = BigInt('0x' + b.toString('hex', 0, 32));
    const wild = (b[32] & TYPE_BIT) !== 0, neg = (b[32] & SIGN_BIT) !== 0;
    const d0 = b[32] & ~(TYPE_BIT | SIGN_BIT);
    const mag = BigInt('0x' + (d0.toString(16).padStart(2, '0') + b.toString('hex', 33, 64)));
    return { x, type: wild ? 'wild' : 'tame', dist: neg ? -mag : mag };
  }
  _key(x) { return (Number((x >> 96n) & 0xffffffffn) & this.keyMask) >>> 0; }   // >>> 0: unsigned, as stored in the Uint32Array
  _read(n) { fs.readSync(this.fd, this.rbuf, 0, REC, n * REC); return DpFileStore.decode(this.rbuf); }

  _insertIndex(key, ref) {
    if ((this.size + 1) * 4 > this.cap * 3) this._grow();   // load factor up to 3/4
    let i = Math.imul(key, 0x9e3779b1) >>> 0 & (this.cap - 1);
    while (this.refs[i] !== 0) i = (i + 1) & (this.cap - 1);
    this.keys[i] = key; this.refs[i] = ref; this.size++;
  }
  _grow() {
    const ok = this.keys, or = this.refs, oc = this.cap;
    this.cap *= 2; this.keys = new Uint32Array(this.cap); this.refs = new Uint32Array(this.cap); this.size = 0;
    for (let i = 0; i < oc; i++) if (or[i] !== 0) this._insertIndex(ok[i], or[i]);
  }
  // the record already stored with this exact x, or null
  _find(x, key) {
    let i = Math.imul(key, 0x9e3779b1) >>> 0 & (this.cap - 1);
    while (this.refs[i] !== 0) {
      if (this.keys[i] === key) { const r = this._read(this.refs[i] - 1); if (r.x === x) return r; }
      i = (i + 1) & (this.cap - 1);
    }
    return null;
  }

  // rebuild the index from the file (resume). Returns the first key found among the stored points, if any.
  load() {
    const CH = 1 << 20, buf = Buffer.alloc(CH * REC);
    let found = null;
    for (let n = 0; n < this.count; n += CH) {
      const m = Math.min(CH, this.count - n);
      fs.readSync(this.fd, buf, 0, m * REC, n * REC);
      for (let j = 0; j < m; j++) {
        const r = DpFileStore.decode(buf.subarray(j * REC, (j + 1) * REC));
        const key = this._key(r.x);
        const prev = this._find(r.x, key);
        if (prev && !found) found = this.resolve(prev, r);
        if (!prev) { this._insertIndex(key, n + j + 1); r.type === 'tame' ? this.tame++ : this.wild++; }
      }
    }
    return found;
  }

  add({ x, type, dist }) {
    const X = typeof x === 'bigint' ? x : BigInt('0x' + String(x));
    // a signed BigInt (the runner reads the workers' two's-complement hex with app/src/kangaroo.js parseDistance)
    const D = typeof dist === 'bigint' ? dist : BigInt('0x' + String(dist));
    const key = this._key(X);
    const prev = this._find(X, key);
    if (prev) {
      const k = this.resolve(prev, { type, dist: D });
      if (!k) return { same: true };
      try { this._keep(X, type, D); } catch { /* the key is returned all the same */ }
      return { key: k };
    }
    fs.writeSync(this.fd, DpFileStore.encode(X, type, D), 0, REC, this.count * REC);
    this.count++;
    this._insertIndex(key, this.count);
    type === 'tame' ? this.tame++ : this.wild++;
    return null;
  }

  // the second point of the meeting: on disk before the key is handed out, and not in the index (its x already is)
  _keep(x, type, dist) {
    if (fs.writeSync(this.fd, DpFileStore.encode(x, type, dist), 0, REC, this.count * REC) !== REC) return;   // a torn record is written over
    this.count++;
    fs.fsyncSync(this.fd);
  }

  close() { try { fs.closeSync(this.fd); } catch { /* already closed */ } }
}

module.exports = { DpFileStore, REC };
