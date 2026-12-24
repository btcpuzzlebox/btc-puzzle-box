# Claim watch

After a claim is submitted the app keeps watching what happens to it, because the pools are private and silent: a
submission that was "accepted" can still never be mined, and someone else could still get there first. The watch is
**read-only**: it never signs or submits anything and holds no key. It asks public block explorers three questions
(chain height, status of a txid, who spent an output), by default every 60 seconds, so it is cheap.

The standard and the Shield variant spend the same six inputs, so at most one of them can ever confirm. The watch follows both txids and the
prize inputs themselves.

| Event | Level | Meaning |
|---|---|---|
| `confirmed` | success | one of your transactions is in a block (height, confirmations); `final` after 6 |
| **`lost-race`** | **critical** | a prize input was spent by a transaction that is **not yours**: someone else got there first |
| `stalled` | warn | no confirmation after 3, 6 and 12 blocks, with advice that escalates (submit the standard transaction yourself, privately; never paste it into a public explorer). The hex is in the claim file (`claim-files/` in the data folder) |
| `unverifiable` / `recovered` | warn / info | no explorer reachable for 5 checks in a row (the claim itself is unaffected) / reachable again |
| `reorg` | warn | the confirming block was reorganized away; watching continues |
| `seen-in-mempool`, `started` | info | visible in the public mempool / watching began |

## Where you see it

* A separate **claim status panel** in the page, directly under the box a found key gets. The watch writes neither in
  that box nor in the banner, and never shows the key or a signed transaction.
* **Desktop notifications from the tray app**, because the window is normally hidden: success, warn and critical events notify;
  a lost-race alert is critical and also raises the window. Informational events stay in the log. The tray menu shows the latest
  non-informational claim line, and the tray icon turns to the alert state on a critical event.
* The log line `CLAIM <level> <kind> <message>` (public information only: txids, block heights, outpoints).

## Behaviour worth knowing

* **Restarts:** the watch is saved (txids and outpoints only, no key material) and resumes after the app restarts, without repeating
  alerts you have already seen. It ends 6 confirmations after confirmation, or when you start another claim.
* **Explorers:** mempool.space first, blockstream.info second (both serve the Esplora REST API); a failing or rate-limiting explorer is skipped.
* **Which inputs:** the inputs the claim actually spent (after the live UTXO refresh), not the original snapshot.
* **Privacy:** it asks about your txids (which reveal nothing about the transaction) and about the public prize outputs (which everyone
  already watches). It never sends a transaction, a key, or a public key. A queued (offline) claim is not watched until it is submitted.

## What was verified, and what was not

Verified (`npm test`, `npm run test:mutation-watch`): the watcher against a fake Esplora explorer over real HTTP: lifecycle, both variants,
our own variants never counting as a theft, each alert once per cause, stall thresholds, explorer failover and outage reporting, reorgs,
restart-resume, scheduling and backoff, read-only requests only; 15 deliberate bugs in the watcher are all caught by the tests; the
notification mapping and, through the real `main.js`, that informational events never notify while a lost race notifies and raises the window.

**Not verified:** the real explorers' response formats beyond what the Esplora documentation specifies, the status panel rendering in
Chromium, and a watch running through a real confirmation.

## What it cannot do

It cannot make a stalled claim confirm by itself: it tells you, and tells you what to do. The one thing done for you is the fee
ladder (`app/src/claim-ladder.js`): the claim was signed together with up to two higher-fee versions of the standard transaction
(2× and 4× its rate, replace-by-fee), and at 6 and 12 blocks the watch's `stalled` event sends the next one privately to MARA
Slipstream, never anywhere else. A button in the claim status sends it sooner. The watch follows their txids too. Nothing is
signed after the key was found, and re-submitting to another private pool from inside the app would be a separate feature.
