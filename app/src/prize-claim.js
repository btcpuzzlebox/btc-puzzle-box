// Build and sign the claim transaction. The whole prize goes to ONE address, the payout address the user entered (there
// is no built-in fallback: searching needs a valid one): every input is spent to that single output, minus
// the network fee. Nothing is split off.
//
// The Shield variant has one more output: Rebar Shield's fee, paid to Shield's own address (from its /info), which is how
// Shield is paid to mine the transaction. That output is a fee, not a share of the prize, and its on-chain fee is zero.
//
// Uses @scure/btc-signer (pure JS, no Buffer dependency). Legacy P2PKH inputs
// require the full previous transaction hex (PSBT non-witness UTXO rule),
// which is embedded in src/puzzle-utxos.js by scripts/capture-utxos.mjs.

import { loadBtcSigner } from "./claim-libs.js";
import { normalizeFeeRate } from "./claim-fee.js";

// Top-level await: this module is only imported on a hit (main.js), and a load failure there becomes the manual-claim
// banner. The libraries come from app/vendor, verified against MANIFEST.json (see claim-libs.js), or from the pinned
// CDN only if `npm run vendor:claim` has never been run.
const { btc, hex } = await loadBtcSigner();

export const DUST_LIMIT_SATS     = 546n;           // the payout output must stay above standard dust
export const FEE_RATE_SAT_PER_VB = 69n;
export const RBF_SEQUENCE        = 0xfffffffd;     // BIP 125: opt in to replace-by-fee (the standard variant and its ladder)

const P2PKH_INPUT_VBYTES = 148n;
const OUTPUT_VBYTES      = 34n;
const TX_OVERHEAD_VBYTES = 10n;

const estimateVbytes = (numInputs, numOutputs) =>
  TX_OVERHEAD_VBYTES + BigInt(numInputs) * P2PKH_INPUT_VBYTES + BigInt(numOutputs) * OUTPUT_VBYTES;

export const estimateClaimVbytes = (numInputs, numOutputs) => estimateVbytes(numInputs, numOutputs);

const checkInputs = (utxos) => {
  if (!Array.isArray(utxos) || utxos.length === 0) throw new Error("no UTXOs supplied to spend");
  for (const u of utxos) {
    if (!u.prevTxHex) {
      throw new Error(
        `UTXO ${u.txid}:${u.vout} is missing prevTxHex — re-run scripts/capture-utxos.mjs to refresh the snapshot`
      );
    }
  }
};

const bigIntToBytes32 = (n) => {
  const out = new Uint8Array(32);
  let x = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xFFn);
    x >>= 8n;
  }
  return out;
};

// sequence: left out, the library's default (0xffffffff, not replaceable)
export const buildSignedTx = ({ privBigInt, userAddress, utxos, feeRateSatPerVb, sequence }) => {
  const rate = feeRateSatPerVb === undefined ? FEE_RATE_SAT_PER_VB : normalizeFeeRate(feeRateSatPerVb);
  checkInputs(utxos);
  const totalInput = utxos.reduce((acc, u) => acc + BigInt(u.value), 0n);
  const fee        = estimateVbytes(utxos.length, 1) * rate;
  const userAmount = totalInput - fee;              // everything, minus the network fee, to the target wallet
  if (userAmount <= DUST_LIMIT_SATS) {
    throw new Error(`puzzle prize (${totalInput} sats) cannot cover the ${fee} sat network fee and still pay out`);
  }

  const tx = new btc.Transaction({ allowUnknownOutputs: false });
  for (const u of utxos) {
    tx.addInput({ txid: u.txid, index: u.vout, nonWitnessUtxo: hex.decode(u.prevTxHex), ...(sequence === undefined ? {} : { sequence }) });
  }
  tx.addOutputAddress(userAddress, userAmount);

  tx.sign(bigIntToBytes32(privBigInt));
  tx.finalize();
  return {
    hex: hex.encode(tx.extract()),
    txid: tx.id,
    totalInput: Number(totalInput),
    fee:        Number(fee),
    userAmount: Number(userAmount),
    feeRateSatPerVb: Number(rate),
  };
};

// The higher-fee versions of the standard variant: the same inputs and the same single output, only the fee differs.
// A rate that cannot be built is dropped (and logged); it never stops the claim.
export const buildLadder = ({ privBigInt, userAddress, utxos, rates = [], log = console.warn }) => {
  const out = [];
  for (const rate of rates) {
    try {
      const { hex: raw, txid, fee, userAmount, feeRateSatPerVb } =
        buildSignedTx({ privBigInt, userAddress, utxos, feeRateSatPerVb: rate, sequence: RBF_SEQUENCE });
      out.push({ hex: raw, txid, fee, userAmount, feeRateSatPerVb });
    } catch (e) {
      log(`higher-fee version at ${rate} sat/vB not built: ${String(e && e.message || e).slice(0, 200)}`);
    }
  }
  return out;
};

export const buildShieldTx = ({ privBigInt, userAddress, utxos, shieldAddress, shieldFeerateSatPerVb }) => {
  checkInputs(utxos);
  if (!shieldAddress) throw new Error("buildShieldTx: missing shieldAddress (from /info)");
  const feerate = BigInt(shieldFeerateSatPerVb);
  if (feerate <= 0n) throw new Error("buildShieldTx: shieldFeerateSatPerVb must be > 0");

  const totalInput = utxos.reduce((acc, u) => acc + BigInt(u.value), 0n);
  const shieldFee  = feerate * estimateVbytes(utxos.length, 2);   // two outputs: the target wallet and Shield's fee
  const userAmount = totalInput - shieldFee;                      // everything else to the target wallet
  if (userAmount <= DUST_LIMIT_SATS) {
    throw new Error(`puzzle prize (${totalInput} sats) cannot cover the Shield fee (${shieldFee} sats) and still pay out`);
  }

  const tx = new btc.Transaction({ allowUnknownOutputs: false });
  for (const u of utxos) {
    tx.addInput({ txid: u.txid, index: u.vout, nonWitnessUtxo: hex.decode(u.prevTxHex) });
  }
  tx.addOutputAddress(userAddress, userAmount);
  tx.addOutputAddress(shieldAddress, shieldFee);

  tx.sign(bigIntToBytes32(privBigInt));
  tx.finalize();
  return {
    hex: hex.encode(tx.extract()),
    txid: tx.id,
    totalInput: Number(totalInput),
    onChainFee: 0,
    shieldFee:  Number(shieldFee),
    shieldAddress,
    userAmount: Number(userAmount),
  };
};
