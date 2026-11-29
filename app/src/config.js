// The puzzle to search: chosen in the app (puzzle picker), stored in this browser's localStorage, #71 by default.
// Every address comes from the blockchain (app/src/puzzles.js and puzzle-pubkeys.js, see puzzle-table.js), never typed
// in. Outside a browser (Node scripts, tests) it is always #71.
import { DEFAULT_PUZZLE, puzzleRange } from "./puzzles.js";
import { PUZZLES } from "./puzzle-table.js";

export const SELECTED_PUZZLE_KEY = "puzzlebox.puzzle";
export const selectedPuzzle = (storage = typeof window !== "undefined" ? window.localStorage : null) => {
  try {
    const n = Number(storage && storage.getItem(SELECTED_PUZZLE_KEY));
    if (PUZZLES.has(n)) return n;
  } catch { /* storage off: the default */ }
  return DEFAULT_PUZZLE;
};

export const PUZZLE_NUMBER = selectedPuzzle();
export const TARGET_ADDRESS = PUZZLES.get(PUZZLE_NUMBER).address;
export const SEARCH_METHOD = PUZZLES.get(PUZZLE_NUMBER).method;   // "scan" | "kangaroo"
export const [RANGE_START, RANGE_END] = puzzleRange(PUZZLE_NUMBER);
export const DEFAULT_PAYOUT_ADDRESS = "bc1qwertyu2y7g965wa83k7frlttghauu8esjk8taa";


// Sanity check (cheap, helps catch typos at module load instead of at hit time).
if (RANGE_END <= RANGE_START) {
  throw new Error("config.js: RANGE_END must be > RANGE_START");
}

// ---------------------------------------------------------------------------
// Prize-claim submission (see docs/claim-privacy.md).
//
// The tool NEVER broadcasts to the public mempool: a public spend reveals the
// pubkey and, because the key sits in a narrow range, a bot recovers it with
// Pollard's kangaroo and front-runs the claim. Submission is private, in tiers:
//   Tier 1  browser POSTs the signed tx to Rebar Shield's private-mempool RPC
//   Tier 2  browser relays the encrypted signed tx to the developer over Nostr
//   Tier 3  UI shows manual MARA Slipstream instructions if Tier 1 errors
// ---------------------------------------------------------------------------

// Tier 1 — Rebar Shield. Out-of-band, CORS-open, account-free (verified
// 2026-07-24). The Shield fee is paid as a dedicated tx output to the address
// from /info; the on-chain miner fee is 0. See src/shield.js.
export const SHIELD_INFO_URL = "https://shield.rebarlabs.io/v1/info";
export const SHIELD_RPC_URL  = "https://shield.rebarlabs.io/v1/rpc";

// Tier 1b — MARA Slipstream, submitted in PARALLEL with Shield, not as a fallback.
// No account and no client ID needed, and CORS-open + origin-reflecting (probed
// 2026-08-04), so the browser can post directly. It gets the STANDARD variant
// because it enforces a real on-chain fee rate (floor 2 sat/vB) and the Shield
// variant carries a deliberate zero on-chain fee. The two variants conflict by
// design: at most one confirms, both pay the finder the same amount. Beta API at
// 0.1.0-beta, so treat every call as best-effort. See src/slipstream.js.
export const SLIPSTREAM_SUBMIT_URL = "https://slipstream.mara.com/api/transactions";
export const SLIPSTREAM_TEST_URL   = "https://slipstream.mara.com/api/mempool/tests";
export const SLIPSTREAM_SYSTEM_URL = "https://slipstream.mara.com/api/system";

// Tier 2 — Nostr relay of the encrypted signed tx to the developer.
// This is the DEDICATED claim-only key (generated offline 2026-07-29, decoupled
// from Simon's social/launch identity), per docs/claim-privacy.md. Only the npub
// lives here; the matching nsec never appears in the app and is kept offline.
// Rotating it is a config edit plus an sw.js VERSION bump — note that stale
// installs keep encrypting to the old key until they pick up the new worker.
// Make your own and check it: scripts/claim-key.mjs new | check (read decrypts copies sent to it).
export const CLAIM_NPUB = "npub1xgesh2v9m6jjxxz4s7nc3qtjqcs7mtg6ydueujfqt0vw05w0e79sh2n30c";
export const CLAIM_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.nostr.band",
  "wss://relay.snort.social",
];
