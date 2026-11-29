// Loaded with `node --import ./scripts/no-network.mjs` before the claim drill (scripts/claim-rehearsal.mjs) when the app
// runs it: every way out of this process throws, so "nothing was sent over any network" is enforced, not just intended.
// The rehearsal is offline by design (pools and relays are recorders); this makes a regression fail loudly instead.
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import dgram from "node:dgram";
import dns from "node:dns";

const refuse = (what) => () => { throw new Error(`network access refused in the claim drill (${what})`); };
globalThis.fetch = async (u) => { throw new Error(`network access refused in the claim drill (fetch ${String(u).slice(0, 60)})`); };
globalThis.WebSocket = class { constructor(u) { throw new Error(`network access refused in the claim drill (WebSocket ${String(u).slice(0, 60)})`); } };
globalThis.EventSource = class { constructor() { throw new Error("network access refused in the claim drill (EventSource)"); } };
for (const [mod, names] of [[net, ["connect", "createConnection"]], [tls, ["connect"]], [http, ["request", "get"]], [https, ["request", "get"]],
  [dgram, ["createSocket"]], [dns, ["lookup", "resolve", "resolve4", "resolve6"]], [dns.promises, ["lookup", "resolve", "resolve4", "resolve6"]]]) {
  for (const n of names) if (typeof mod[n] === "function") mod[n] = refuse(n);
}
