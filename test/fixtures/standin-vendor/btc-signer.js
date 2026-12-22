// TEST STAND-IN for @scure/btc-signer: implements only the calls prize-claim.js makes (Transaction with addInput,
// addOutputAddress, sign, finalize, extract, id) for legacy P2PKH inputs. Used only to test scripts/claim-rehearsal.mjs.
// STANDIN_BUG=highs|badsig|extraoutput|wrongkey makes it misbehave on purpose so the rehearsal's detection can be tested.
import { createHash, randomBytes } from "node:crypto";
import { N, mod, modInv, scalarMul } from "__SECP__";
import { sighashAll, addressToScript, hash160, parseTx } from "__TXV__";

const sha256d = (b) => createHash("sha256").update(createHash("sha256").update(b).digest()).digest();
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const vi = (n) => Buffer.from([n]);
const pubOf = (k) => { const [x, y] = scalarMul(k); return Buffer.concat([Buffer.from([2 + Number(y & 1n)]), Buffer.from(x.toString(16).padStart(64, "0"), "hex")]); };
const derInt = (x) => { let h = x.toString(16); if (h.length % 2) h = "0" + h; let b = Buffer.from(h, "hex"); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
const BUG = () => (typeof process !== "undefined" && process.env.STANDIN_BUG) || "";

export class Transaction {
  constructor(opts) { this.opts = opts; this.inputs = []; this.outputs = []; this.priv = null; this.raw = null; }
  addInput({ txid, index, nonWitnessUtxo, sequence = 0xffffffff }) { this.inputs.push({ txid, vout: index, prevHex: Buffer.from(nonWitnessUtxo).toString("hex"), sequence }); }
  addOutputAddress(addr, amount) { this.outputs.push({ value: BigInt(amount), script: addressToScript(addr) }); }
  sign(privBytes) { this.priv = BigInt("0x" + Buffer.from(privBytes).toString("hex")); return this.inputs.length; }
  finalize() {
    if (BUG() === "extraoutput") this.outputs.push({ value: 5000n, script: Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 0x66)]) });
    const view = { version: 2, locktime: 0, outputs: this.outputs, inputs: this.inputs.map((i) => ({ txid: i.txid, vout: i.vout, sequence: i.sequence })) };
    const scripts = this.inputs.map((inp, i) => {
      const prevScript = parseTx(inp.prevHex).outputs[inp.vout].script;
      const z = sighashAll(view, i, prevScript);
      const key = BUG() === "wrongkey" && i === 0 ? this.priv + 1n : this.priv;
      let r, s;
      for (;;) {
        const k = (BigInt("0x" + randomBytes(32).toString("hex")) % (N - 1n)) + 1n;
        r = mod(scalarMul(k)[0], N); if (r === 0n) continue;
        s = mod(modInv(k, N) * (z + r * key), N); if (s === 0n) continue;
        break;
      }
      if (BUG() === "highs") { if (s <= N / 2n) s = N - s; } else if (s > N / 2n) s = N - s;
      const body = Buffer.concat([derInt(r), derInt(s)]);
      let sig = Buffer.concat([Buffer.from([0x30, body.length]), body, Buffer.from([0x01])]);
      if (BUG() === "badsig" && i === 1) { sig = Buffer.from(sig); sig[8] ^= 0x01; }
      const pub = pubOf(key);
      return Buffer.concat([vi(sig.length), sig, vi(pub.length), pub]);
    });
    const parts = [u32(2), vi(this.inputs.length)];
    this.inputs.forEach((inp, i) => parts.push(Buffer.from(inp.txid, "hex").reverse(), u32(inp.vout), vi(scripts[i].length), scripts[i], u32(inp.sequence)));
    parts.push(vi(this.outputs.length));
    for (const o of this.outputs) parts.push(u64(o.value), vi(o.script.length), o.script);
    parts.push(u32(0));
    this.raw = Buffer.concat(parts);
  }
  extract() { return new Uint8Array(this.raw); }
  get id() { return Buffer.from(sha256d(this.raw)).reverse().toString("hex"); }
}
