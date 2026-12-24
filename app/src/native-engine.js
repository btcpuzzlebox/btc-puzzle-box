// Drop-in replacement for SearchCoordinator when the page runs inside the BTC Puzzle Box tray app and the
// search is done by the native CUDA worker. The page keeps owning everything that matters: payout
// handling, hit verification and the whole claim pipeline. This class only translates between the
// SearchCoordinator contract (setup / start / stop, onProgress / onHit) and window.puzzleboxNative.
//
// Every hit is re-derived here with the independent JS reference (secp.js + ripemd160.js) before it is
// reported as verified, exactly like the WebGPU path. The worker has already checked it with its own
// CPU code; the two implementations share no source.
import { privToAddress } from "./reference/address.js";
import { decodeP2PKH } from "./reference/base58.js";

const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export class NativeCoordinator {
  constructor(api = globalThis.puzzleboxNative) {
    this.api = api;
    this.running = false;
    this.throttlePct = 100;
    this._off = null;
    this._finish = null;
  }

  // The worker is already up and has passed its self-test by the time the page loads.
  async setup() { this.info = await this.api.info(); }

  notify(msg, isError = false) {
    try { globalThis.dispatchEvent?.(new CustomEvent("puzzlebox-native-message", { detail: { msg, isError } })); } catch { /* UI only */ }
  }

  async start(opts) {
    this.refused = false;   // true once the engine would not take this start: nothing ran (main.js)
    const api = this.api;
    const pkh = toHex(await decodeP2PKH(opts.targetAddress));
    const duty = Math.min(100, Math.max(1, Math.round(this.throttlePct || 100)));
    // a public-key puzzle runs Pollard's kangaroo in the main process (the page names the puzzle; the key and range come
    // from the main process's own on-chain data); every other puzzle scans its range
    const begin = opts.kangarooPuzzle
      ? () => api.startKangaroo(opts.kangarooPuzzle, opts.payout)
      : () => api.start({ rangeStart: opts.rangeStart.toString(16), rangeEnd: opts.rangeEnd.toString(16), pkh, throttle: duty, puzzle: opts.puzzle, payout: opts.payout });
    // (puzzle and payout: the main process keeps them as the claim's context, electron/native-glue.js)
    this.running = true;

    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true; this.running = false;
        if (this._off) { this._off(); this._off = null; }
        resolve();
      };
      this._finish = finish;

      this._off = api.on(async (m) => {
        try {
          switch (m.ev) {
            case "progress":
              opts.onProgress?.({
                totalChecked: BigInt(m.total),
                rate: m.rate > 0 ? m.rate : null,
                dispatchKeys: m.launch,
                chunkPriv: BigInt("0x" + m.chunk),
                chunkSpan: BigInt(m.span),
                // the chunk's layout, for the live key stream: thread t has checked [chunk + t*S, chunk + t*S + chunkDone)
                // (absent from an older worker)
                chunkThreads: Number.isInteger(m.threads) && m.threads > 0 ? m.threads : undefined,
                chunkDone: /^\d+$/.test(String(m.cdone ?? "")) ? BigInt(m.cdone) : undefined,
              });
              break;
            case "cc": {
              // the closest call (native/src/worker.cu): the page checks it again before keeping it (closest-call.js). A bad line
              // is dropped; nothing here may touch the search
              if (!/^[0-9a-f]{1,64}$/i.test(String(m.priv)) || !Number.isInteger(m.bits)) break;
              opts.onClosest?.({ type: "closest", priv: BigInt("0x" + m.priv), bits: m.bits });
              break;
            }
            case "kstats":
              opts.onKangaroo?.(m);
              opts.onProgress?.({
                totalChecked: BigInt(m.jumpsSession || "0"), rate: m.rate > 0 ? m.rate : null,
                dispatchKeys: 0, chunkPriv: opts.rangeStart, chunkSpan: 0n, kangaroo: true,
              });
              break;
            case "hit": {
              const priv = BigInt("0x" + m.priv);
              const addr = await privToAddress(priv);
              const verified = addr === opts.targetAddress && priv >= opts.rangeStart && priv <= opts.rangeEnd;
              if (verified) { opts.onHit({ priv, addr, verified: true }); finish(); }
              else {
                // The two independent implementations disagree: a bug, not luck. Say so loudly and keep searching.
                opts.onHit({ priv, addr, verified: false });
                if (this.running) begin().catch(() => {});
              }
              break;
            }
            case "stopped":
              if (m.reason === "stop" || m.reason === "idle") finish();
              break;
            case "status": this.notify(m.msg, true); break;
            case "reject": this.notify("The native engine reported a key that failed its own CPU check and discarded it.", true); break;
            case "error": this.notify(`Native engine: ${m.msg}`, true); finish(); break;
            case "fatal": this.notify(`Native engine failed: ${m.msg}`, true); if (m.permanent) finish(); break;
            default: break;
          }
        } catch (e) { console.error("native event handler failed", e); }
      });

      begin().catch((e) => { this.refused = true; this.notify(`Could not start the native engine: ${e.message}`, true); finish(); });
    });
  }

  stop() {
    this.running = false;
    try { this.api.stop(); } catch { /* engine gone */ }
    // Resolve even if the worker never answers (it is being restarted or has died). THIS search's finish only: a
    // search started again within the 3 s must not be ended by it.
    const finish = this._finish;
    const t = setTimeout(() => finish?.(), 3000); t.unref?.();
  }
}
