/** React's client holds content it had to wait for back until this moment. */
const CLIENT_HOLD_ENDS_MS = 300;

/**
 * Resolves once the page that streams into this document has arrived, or when
 * waiting for it stops paying off. A context change above a page still on its
 * way makes React drop the server's loading state and wait for the page in the
 * browser, and what it waited for shows no sooner than 300 ms after the
 * navigation started. With the page there, the same change shows it at once.
 */
export function documentStreamed(): Promise<void> {
  const remaining = CLIENT_HOLD_ENDS_MS - performance.now();
  if (document.readyState !== "loading" || remaining <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      document.removeEventListener("DOMContentLoaded", streamed);
      resolve();
    };
    // Before the first paint the page's last script reveals it on the next
    // frame, so leave it that one. A hidden tab gets none; the timer ends the
    // wait there.
    const streamed = () => requestAnimationFrame(finish);
    const timer = setTimeout(finish, remaining);
    document.addEventListener("DOMContentLoaded", streamed);
  });
}
