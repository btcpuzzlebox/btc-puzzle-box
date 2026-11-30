# A claim runs in the page; the main process keeps it and decides when it runs

A key found must always become a claim accepted by a private pool, through crashes, restarts, sleep and a lost network. The main process writes a private record of each claim in progress the moment a key is found, keeps it outside the page's storage (which is tied to the page's port), and decides when the page runs it: at once, at every start, and on a backoff schedule until a pool accepts. The page itself still builds, signs and submits the claim, as it always did.

## Considered Options

- **Everything in the main process** (it would claim with no page at all). Rejected: the third-party signing and Nostr libraries would run in the privileged process instead of the sandboxed page; the main process's network stack ignores the system proxy and certificates the page's (Chromium's) honours; signing a large claim would block the tray and IPC; and it doubles the claim code paths. The one gain, claiming with no page, does not matter here: the main process can always bring the page back.
- **Keep everything in the page, stop the port from changing.** Rejected: a reload, crash or quit between "key found" and "submitted" still loses the claim, and nothing retries it.

## Consequences

The page must be loaded for a claim to run; the main process reloads or recreates it when one is due. A record holds the private key (0600 in a 0700 folder) until a pool accepts; the receipt that replaces it does not.
