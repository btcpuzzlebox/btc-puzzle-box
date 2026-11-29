# Dynamic claim fee

The standard claim transaction (the one sent to MARA Slipstream) used to pay a fixed 69 sat/vB. It now picks the rate when a key is found.

## Policy (`app/src/claim-fee.js`, `FEE_POLICY`)
- Sources: mempool.space `fees/recommended` (fastestFee) and blockstream.info `fee-estimates` (next block). Failed, hung (3.5 s) or absurd (>100000) quotes are dropped.
- Rate = highest valid quote x 1.5 headroom, rounded up.
- Never below 69 sat/vB (the previous fixed rate), never above 2000 sat/vB.
- Never more than the prize can afford while still leaving the single payout output above dust (affordability bound).
- No usable quotes or any error: 69 sat/vB. Deciding the fee can never block or fail a claim.
- The builder refuses any rate outside 1..5000 sat/vB regardless of the caller.
- The Shield variant is unchanged (fee paid in its own output).

## When quotes are fetched
A background tracker starts with the search and refreshes every 10 minutes (quotes older than 30 minutes are ignored); it stops when the search stops. On a hit the cached quotes are used at once; if the cache is cold, one live fetch is made. The decision is written to the log as `claim fee N sat/vB (basis; ...)`.

## Checks
- `npm run test:js` (unit tests for the policy, fetching, tracker, page wiring)
- `npm run test:mutation-fee` (19 deliberate breakages, all must be caught)
- `npm run rehearse` now also builds the claim at 20, 150 and 1000 sat/vB with your real vendored libraries and verifies each independently, and checks the 5000 ceiling.
