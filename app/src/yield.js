// Yield to the event loop between dispatches and tests.
//
// This used to be a bare requestAnimationFrame. Chrome does not run animation frames for a window
// that is minimized, fully covered, on another workspace, or otherwise hidden, so the awaiting loop
// simply stopped until the window came back. The GPU work itself keeps running in the background;
// only the loop's yield was stalling.
//
//   visible: wait for a frame (keeps paints smooth), but never longer than FRAME_FALLBACK_MS, so a
//            window that gets hidden while we are waiting cannot strand the loop.
//   hidden:  a MessageChannel hop. It is a plain task, not tied to rendering, and is not throttled
//            the way background timers are.
const FRAME_FALLBACK_MS = 100;

// A plain task yield, independent of rendering and of window visibility. Use this inside the
// search loop; use yieldToEventLoop() where waiting for a paint is actually wanted.
export const yieldTask = () => new Promise((resolve) => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
  ch.port2.postMessage(0);
});

export const yieldToEventLoop = () => {
  if (document.visibilityState === "visible") {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(finish);
      setTimeout(finish, FRAME_FALLBACK_MS);
    });
  }
  return yieldTask();
};
