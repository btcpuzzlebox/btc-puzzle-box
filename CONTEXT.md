# BTC Puzzle Box

A desktop app that searches the Bitcoin puzzles on the user's GPU and, if it finds a puzzle's key, claims the prize to the user's own address without ever exposing the key publicly.

## Language

### Searching

**Key found**:
The moment a search finds a puzzle's private key. On screen it is always "key found".
_Avoid_: Hit (on screen), solved (that means someone else took the prize)

**Practice puzzle**:
A puzzle that is already solved, searched like any other to see a search find its key, with claiming disabled: it never leads to a claim. Puzzle #39 is the only one.
_Avoid_: Test puzzle, demo, claim drill (that is the offline check of the claim code)

**Payout address**:
The user's own Bitcoin address that receives the whole prize.
_Avoid_: Destination, target wallet, wallet

**Target address**:
The puzzle's address, holding the prize the search is trying to unlock.
_Avoid_: Puzzle wallet, target (alone, when the payout address is also in view)

**GPU load**:
The share of time a GPU spends searching. The app has a default GPU load (set in Options); a GPU can have its own instead.
The CPU row of the GPU panel takes it too.
_Avoid_: Duty, GPU usage, throttle (on screen)

**CPU search**:
The processor searching the puzzle alongside the GPUs, switched on in the CPU row at the top of the GPU panel. It is off by
default when a GPU is there and on when there is none. Scan and kangaroo puzzles only: it sits out the vanity search.
_Avoid_: CPU mining, CPU mode

### Claiming a prize

**Claim**:
The one signed transaction that moves a puzzle's whole prize to the payout address, submitted privately.
_Avoid_: Sweep, withdrawal

**Claim in progress**:
A key found whose claim has not yet been accepted by a private pool; it is resumed and retried until it is.
_Avoid_: Pending claim, queued claim

**Abandoned claim**:
A claim in progress the user chose to stop retrying; nothing more is submitted, and the key found is still kept.
_Avoid_: Dismissed claim, cancelled claim, stopped claim

**Rejected key**:
A key reported as found that failed the independent check: it does not unlock the target address, so there is no claim.
_Avoid_: Dismissed key, false hit, spurious hit (on screen)

**Claim file**:
A text file holding a claim's signed variants and how to submit them privately; never the key.
_Avoid_: Claim backup, claim export

**Claim drill**:
An offline check of the claim code on this computer: real signing, a throwaway key, no money, no network.
_Avoid_: Rehearsal (on screen), test claim

**Claim key**:
This install's own key pair, made on first start, to which the backup copy of a claim is encrypted. Only its private part can open a backup copy.
_Avoid_: Nostr key, recipient key

**Backup copy**:
The encrypted copy of a signed claim (never the puzzle's key) sent to the claim key, so a claim survives the computer failing right after a hit.
_Avoid_: Claim copy, copy of a claim, relay copy

**Key copy**:
A saved copy of the claim key file kept somewhere other than this computer, so backup copies can still be opened after the install is lost.
_Avoid_: Key backup, backup (alone)
