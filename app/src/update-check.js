// Check for updates (About tab): asks GitHub's public API for this project's latest published release (drafts and
// pre-releases never count) and compares it with the running version. It runs only when the user presses the button,
// never on its own; nothing is sent but the request itself. The download link offered is always this project's own
// releases page, whatever the answer says.

export const LATEST_RELEASE_API = "https://api.github.com/repos/btcpuzzlebox/btc-puzzle-box/releases/latest";
export const RELEASES_PAGE = "https://github.com/btcpuzzlebox/btc-puzzle-box/releases";

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

// -1, 0 or 1, like a sort comparator; null if either is not x.y.z (an optional leading "v" is allowed).
export function compareVersions(a, b) {
  const x = VERSION.exec(String(a || "").trim()), y = VERSION.exec(String(b || "").trim());
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// The answer, as one of:
//   { state: "newer", latest, url }  a newer release is out (url: its page on this project's releases)
//   { state: "latest", latest }       this is the latest release
//   { state: "ahead", latest }        this build is newer than the latest release (a build from source)
//   { state: "none" }                 no release is published yet
//   { state: "busy" }                 GitHub refused for now (rate limit)
//   { state: "failed" }               no answer, or one that makes no sense
export async function checkForUpdate({ current, fetchFn = globalThis.fetch, timeoutMs = 10000 } = {}) {
  if (compareVersions(current, current) === null) return { state: "failed" };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const r = await fetchFn(LATEST_RELEASE_API, {
      signal: abort.signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
      headers: { Accept: "application/vnd.github+json" },
    });
    if (r.status === 404) return { state: "none" };
    if (r.status === 403 || r.status === 429) return { state: "busy" };
    if (!r.ok) return { state: "failed" };
    const body = await r.json();
    const tag = String(body && body.tag_name || "").trim();
    const order = compareVersions(tag, current);
    if (order === null || body.draft || body.prerelease) return { state: "failed" };
    const latest = tag.replace(/^v/, "");
    if (order > 0) return { state: "newer", latest, url: `${RELEASES_PAGE}/tag/v${latest}` };
    return { state: order === 0 ? "latest" : "ahead", latest };
  } catch {
    return { state: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

// What the About tab says for each answer.
export function updateMessage(result, current) {
  switch (result && result.state) {
    case "newer": return `Version ${result.latest} is available. You have ${current}.`;
    case "latest": return "You have the latest version.";
    case "ahead": return `This build is newer than the latest release (${result.latest}).`;
    case "none": return "No release is published on GitHub yet.";
    case "busy": return "GitHub is not answering checks right now. Try again in a few minutes.";
    default: return "Could not reach GitHub. Check your connection and try again.";
  }
}
