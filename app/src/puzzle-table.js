// Every puzzle the app can search, and how: #71-#120 by scanning their range (puzzles.js), #135-#160 by Pollard's
// kangaroo from their public key revealed on chain (puzzle-pubkeys.js). Both lists are generated from the blockchain.
import { PUZZLE_ADDRESSES } from "./puzzles.js";
import { PUZZLE_PUBKEYS } from "./puzzle-pubkeys.js";

export const MAX_SCAN_PUZZLE = 120;   // the native worker scans ranges of up to 120 bits
export const PUZZLES = new Map();
for (const [n, address] of PUZZLE_ADDRESSES) PUZZLES.set(n, { n, address, method: "scan" });
for (const [n, { address, pubkey }] of PUZZLE_PUBKEYS) {
  if (n > MAX_SCAN_PUZZLE) PUZZLES.set(n, { n, address, method: "kangaroo", pubkey });
}
