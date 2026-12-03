// The #gpu-status panel's stories: what the page says when the GPU can't search (no WebGPU, a refused or lost device,
// a failed check, the desktop engine not starting), and setGpuStatus, which shows one. Copy only: main.js decides
// which story fits.

const $ = (id) => document.getElementById(id);

// The #gpu-status panel is shown for TWO different failures and its copy is hardcoded for only
// one of them. Reusing it for a capability failure told @Lokuyow "Your browser can't reach
// WebGPU" while the adapter line directly beneath said nvidia / lovelace / chrome, and then
// advised him to use Chrome on a desktop, which is what he was already on. Wrong panel, wrong
// advice, and it made a real bug report harder to act on rather than easier.
//
// So the story is set explicitly on both paths. Never rely on the markup default: a session can
// hit one failure and then the other, and stale copy is how this happened in the first place.
// Null-safe on purpose. These three ids are NEW, so a cached index.html lacking them paired with
// a fresh main.js would throw a TypeError inside the very failure path that exists to explain the
// failure, turning a diagnosable refusal into a blank panel. Degrading to the markup's built-in
// copy is worse than the right copy and far better than that. Fourth time this session that
// reading tolerantly across a cache boundary has been the difference.
export const setGpuStatus = ({ title, lede, help }) => {
  const set = (id, text) => {
    const el = $(id);
    if (el && text !== undefined) el.textContent = text;
  };
  set("gpu-status-title", title);
  set("gpu-status-lede", lede);
  set("gpu-status-help", help);
};

// Desktop app only: its own GPU engines (native CUDA or Vulkan) did not start. Not a browser problem, so no browser advice.
export const GPU_STATUS_NATIVE_FAILED = {
  title: "The GPU engine didn't start",
  lede: "BTC Puzzle Box searches on your graphics card, and its engine could not start on this computer. " +
        "Nothing can be searched until it does.",
  help: "Install or update the graphics driver (on Ubuntu: sudo ubuntu-drivers install for an NVIDIA card; AMD and Intel " +
        "drivers come with Ubuntu), restart the computer, then press the button below.",
};
// Desktop app, running its fallback engine (WebGPU) because the native engine failed at start, and that failed too.
export const GPU_STATUS_DESKTOP_NO_GPU = {
  title: "No usable graphics card was found",
  lede: "The native GPU engine did not start on this computer, and the fallback engine could not use the graphics card either.",
  help: "BTC Puzzle Box needs a graphics card with its driver installed (on Ubuntu: sudo ubuntu-drivers install for an NVIDIA card). " +
        "After installing it, restart the computer and press the button below.",
};

export const GPU_STATUS_NO_WEBGPU = {
  title: "Your browser can't reach WebGPU",
  lede: "The search runs on your GPU through WebGPU, and this browser or device can't get to it " +
        "right now. It's not you, and there's often a quick fix.",
  help: "Chrome or Edge on a desktop give the smoothest run. Either way, you can still read how " +
        "BTC Puzzle Box works below.",
};

// An adapter that WAS returned and then refused requestDevice is not "can't reach WebGPU": the
// browser reached it and found the card. An Intel Xe-LP ran the search for 38 minutes, lost its
// D3D12 device, and after a reload was told its browser could not reach WebGPU, with the footer
// about Chrome 113+ and https. Fourth time a distinct failure has worn copy written for a
// different one. Selected by PHASE (isDeviceRefusal reads the tag initWebGPU puts on the error),
// never by matching the driver's text.
//
// The copy is cause-neutral and platform-neutral ON PURPOSE. With no requiredLimits and no
// requiredFeatures the request cannot fail validation, but it can still be refused for a reset
// driver, a crashed browser GPU process, a stale adapter (Safari reclaims idle devices readily),
// out-of-memory or too many live devices. All share one property, found the card and could not
// open it, and one piece of advice, restart the browser. Naming Windows or a driver reset as THE
// cause would be wrong on macOS and Linux and wrong for half that list. "Quit" rather than "close
// every window", because on macOS closing windows does not quit.
export const GPU_STATUS_DEVICE_REFUSED = {
  title: "Your GPU was found, but the browser couldn't open it",
  lede:
    "WebGPU is working and your graphics card was detected. When the browser asked for a device " +
    "on it, the request was refused. That happens after the graphics driver has been reset or the " +
    "browser's own GPU process has crashed, and the browser can keep hold of the dead device " +
    "until it is restarted.",
  help:
    "Quit the browser completely and open it again. A reload is often not enough. If it still " +
    "fails after that, check for system and graphics driver updates. Please press Copy full " +
    "report and send me what it copies.",
};

// A driver crash is not a maths failure, and the panel used to claim it was. The banner below
// already says "GPU DRIVER CRASHED", so a title reading "your GPU works, but it failed the maths
// check" directly contradicted it. Different cause, different action, so different copy.
export const GPU_STATUS_DEVICE_LOST = {
  title: "Your GPU driver crashed during the check",
  lede:
    "WebGPU started and your card was detected, then the driver stopped responding and the " +
    "device was lost. That points at a driver or system fault rather than anything wrong with " +
    "your hardware.",
  help:
    "Reloading often works. So can updating the graphics driver, or closing other GPU-heavy " +
    "apps and trying again.",
};

// A driver that could not BUILD the shader is not a GPU that computed the wrong answer, and the
// maths copy told the first person it happened to exactly that. The Adreno 740 in the first
// production diagnostics report failed test 1 with `CreateComputePipelines failed with
// VK_ERROR_UNKNOWN`: the pipeline never existed, so nothing ran and nothing was computed. Third
// time a distinct failure has worn copy written for a different one, after the no-WebGPU panel
// being reused for a capability failure and the device-lost case claiming broken maths.
//
// The action differs too, which is the real argument for splitting it. A driver update fixes this
// class and cannot fix wrong arithmetic.
export const GPU_STATUS_COMPILE_FAILED = {
  title: "Your GPU driver could not build the search code",
  lede:
    "WebGPU started and your card was detected. Your graphics driver then failed to compile one " +
    "of the programs the check needs, so that program never ran and never produced a wrong " +
    "answer. This is a driver problem rather than a sign that your hardware is broken or too slow.",
  help:
    "This happens on some Android and some Windows graphics drivers. Updating the driver is the " +
    "fix that works most often. If it says a test timed out rather than failed, reload and try " +
    "again a couple of times, because some drivers are slow to compile this the first time and " +
    "then keep the result. Please press Copy full report and send me what it copies.",
};

// A GPU that never answered did not answer wrongly, and the catch-all copy told an RTX 4060 owner
// it had failed a maths check when the truth was that a trivial 256-bit add was sent to the card
// and never came back. Reported by @Lokuyow 2026-08-29, with the diagnostics naming the phase as
// mapAsync, which is what made the distinction visible at all.
//
// The browser suggestion is evidence-backed rather than a shrug: on the RX 7800 XT, Brave passed
// after two reloads while Chrome stayed stuck and Firefox got further before stopping. The engines
// use different graphics backends, so the same card genuinely gets different distances.
export const GPU_STATUS_TIMED_OUT = {
  title: "Your GPU stopped responding during the check",
  lede:
    "WebGPU started and your card was detected, then one of the checks was sent to your GPU and " +
    "never came back, so the check gave up waiting. Nothing here gave a wrong answer. The answer " +
    "never arrived at all. The search stays locked because a card that stalls on a check this " +
    "small would stall on the real search too.",
  help:
    "Reload and run it again first, because this does not always happen twice. If it keeps " +
    "happening, try a different browser: Chrome, Firefox, Brave and Edge each talk to your " +
    "graphics card differently, and the same card often gets further on one than on another. " +
    "Your card can also stay busy until the browser is closed completely, so close it fully " +
    "before the next try. If none of that helps, please press Copy full report and send me what " +
    "it copies.",
};

// ?diag=1 renders the report on a device that is working perfectly.
//
// WHY IT EXISTS. The collector only ever ran from a failure path, so it had never executed on
// WebKit or Gecko at all: every real report so far has been Chromium, on Windows or Android.
// Safari has no userAgentData, no getHighEntropyValues and no deviceMemory, and its Cache API
// throws in Private Browsing. Those are exactly the branches written defensively and never met by
// a real browser. The structural problem is that a report only exists when a device FAILS, while
// the devices worth verifying on are the ones that pass.
export const GPU_STATUS_DIAGNOSTIC = {
  title: "Diagnostics",
  lede:
    "Nothing is wrong. You asked for this report, so it describes your browser, your machine and " +
    "your graphics card. None of it is sent anywhere. Copy full report puts it on your clipboard " +
    "and nowhere else.",
  help: "Remove ?diag=1 from the address to go back to the search.",
};

// Adreno gets its own copy, because the generic compile story above gives it three pieces of
// advice that are all now known to be false for it. "Updating the driver is the fix that works
// most often" is wrong across three devices on two driver lines; "reload and try again" is wrong
// because the failure is deterministic across four reports and three of our builds; and the
// neighbouring timeout copy's "try a different browser" is wrong because Android is Chromium-only
// in practice. Every flag combination has been tried too (#enable-unsafe-webgpu widened the
// feature set, #enable-vulkan flipped Chrome's Vulkan line) and neither changed a thing.
//
// So the honest thing is to stop these users spending time on fixes that cannot work. It says
// "how the browser builds GPU code" rather than "browser bug" ON PURPOSE: three drivers and two
// GPU generations point at Dawn, but a Qualcomm driver bug that Dawn trips over fits the evidence
// equally well, and we do not know which. Naming where it fails is checkable from the error;
// naming whose fault it is would not be.
export const GPU_STATUS_ADRENO = {
  title: "Android phones can't run this yet",
  lede:
    "WebGPU started and your GPU was detected, then the browser could not build the search code " +
    "for it. Nothing was computed, so nothing gave a wrong answer. Every Qualcomm Adreno phone " +
    "reported so far fails at exactly this point, which makes it a known problem rather than " +
    "something particular to your phone.",
  help:
    "It's a known problem in how the browser builds GPU code, and nothing you change on your " +
    "phone will fix it. Driver updates, reloading and browser flags have all been tried on the " +
    "affected phones and none of them helped, so please don't spend time on those. A desktop or " +
    "laptop will work. If you'd like to help me chase it, press Copy full report and send me " +
    "what it copies.",
};

export const GPU_STATUS_CHECK_FAILED = {
  title: "Your GPU works, but it failed the maths check",
  lede:
    "WebGPU started fine and your card was detected, so this is not a browser or hardware " +
    "support problem. One of the correctness checks did not give the answer it should, and the " +
    "search stays locked because a GPU that computes the wrong answer would burn electricity " +
    "forever without ever finding anything.",
  // Reloading is real advice here, not a shrug. Some drivers need longer than our budget to
  // compile this shader the first time, and because a WebGPU compile cannot be cancelled the
  // driver finishes and caches it anyway, so the next attempt gets further. One reporter's card
  // passed on the third try for exactly this reason.
  help:
    "If this says a test timed out, try reloading and running it again, up to a couple of times. " +
    "Some graphics drivers are slow to compile this shader the first time and then keep the " +
    "result, so a second or third attempt often gets through. This is more likely my bug than " +
    "yours, so if it keeps failing, please press Copy full report and send me what it copies.",
};
