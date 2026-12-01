// The claim drill's entry point, as the app runs it (electron/claim-drill.js). The no-network guard is imported first
// and finishes before the rehearsal is loaded, so every way out of the process already throws when the claim code
// starts. This does not rely on `--import`: an Electron utility process ignores it.
await import("./no-network.mjs");
await import("./claim-rehearsal.mjs");
