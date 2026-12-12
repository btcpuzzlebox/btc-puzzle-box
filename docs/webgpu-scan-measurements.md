# WebGPU scan: measurement log

Spec: faster WebGPU scan. Every candidate changes one thing in the search shader or the dispatch split, is
measured against the shipped kernel (variant `a`) in the same app, and is kept only if it beats the bar.

## Method

- App: the Electron tray app, `PUZZLEBOX_ENGINE=webgpu`, GPU load 100, a payout address that is not a target,
  nothing else on the GPU. A throwaway `XDG_CONFIG_HOME`, never the real data folder.
- Variant switch: dev-only `?kernel=` (Electron: `PUZZLEBOX_KERNEL`). `a` is the shipped kernel, `b` is the
  candidate named by `CANDIDATE_KERNEL` in `app/src/shaders/search.js`, and every candidate also has its own name.
- Metric: delta of `CHECKED total=` over the delta of wall-clock time between the app's `CHECKED` log lines
  (one every 30 s). `rate=` is not used, because it leaves out the gaps between dispatches.
- Per run: discard the first 120 s after the search starts, measure the next 300 s (the first and last `CHECKED`
  line inside the window bound it, so the window is 240 to 270 s). Each run's log names the adapter.
- Screening: 3 interleaved runs of A and B (order alternating), 60 s cool-down between runs.
- Bar: median(B) minus median(A) above both 3% and twice A's run-to-run spread (max minus min, as a share of
  A's median). A variant more than 2% slower is rejected.
- GPU selection: `VK_ICD_FILENAMES` set to the RADV or the NVIDIA ICD file, so Chromium sees one adapter.
  Logs say `GPU adapter: amd rdna-3` for the 780M.

## Results

Status: PARKED on 2026-12-12, unfinished. Only the first candidate was screened completely, it did not beat the bar,
and the user decided the remaining ~4 hours of screening were not worth it. Nothing here is a proven speed-up. The
shipped kernel (`a`) is unchanged apart from comments and a trailing blank line in its WGSL; the candidates exist only
behind `?kernel=` (Electron: `PUZZLEBOX_KERNEL`) for anyone who wants to resume.

All rates are millions of keys per second, AMD Radeon 780M (`amd rdna-3`), 3 interleaved runs unless noted.

| Candidate | Baseline runs | Candidate runs | Gain (medians) | Baseline spread | Verdict |
|---|---|---|---|---|---|
| C1 `c1-1028` (1028 keys per thread) | 105.50, 102.64, 104.04 | 106.94, 107.22, 109.69 | +3.06% | 2.75% (bar: above 5.5%) | Below the bar: noise |
| C1 `c1-2056` (2056 keys per thread) | 102.37, 95.51 | 103.13, 104.16 | not computed | not computed | Stopped after 4 of 6 runs; the two baseline runs differ by 7%, larger than the gain |
| C2 `c2` (unrolled hashes, rolling SHA-256 schedule) | not run | not run | | | Not measured |
| C4 `c4-32`, `c4-128`, `c4-256` (workgroup size) | not run | not run | | | Not measured |
| C3 (13-bit limb field multiply) | | | | | Not built into the repo; a JS emulation matched BigInt on about 20,000 pairs, the GPU micro-benchmark was never run |

Not done: any RTX 4050 run, any plain Chrome check at `/app`, `npm run test:smoke` on this work.

To resume: the variants are in `app/src/shaders/search.js` (`KERNEL_VARIANTS`), the harness (`run1.mjs`,
`screen.mjs`, `chain.sh`) was in the session's scratch folder and is not saved; the procedure is in Method above.

