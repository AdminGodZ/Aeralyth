/** Whether this document showed the dashboard. A full load starts it over. */
let showedDashboard = false;

export function rememberDashboard(): void {
  showedDashboard = true;
}

let leaving = false;

/**
 * Leaves the dashboard when its session ends. This loads the sign-in page as a
 * new document, because the router keeps the pages it fetched in memory, and
 * the next person here must not get to see them.
 *
 * Only the first call leaves. Signing out also ends the event stream, which
 * would otherwise load the sign-in page a second time.
 */
export async function leaveSession(
  vault: { lock(): Promise<void> },
  leave: () => void = () => window.location.replace("/login"),
): Promise<void> {
  if (leaving) return;
  leaving = true;
  // The browser may keep this document and show it again.
  window.addEventListener("pagehide", () => (leaving = false), { once: true });
  try {
    // This erases the persisted resume key before the worker closes.
    await vault.lock();
  } finally {
    leave();
  }
}

/**
 * The same for when the router got here first: a page it fetched after the
 * session ended sends it to the sign-in page within the document.
 */
export function leaveDashboardDocument(
  location: Pick<Location, "reload"> = window.location,
): void {
  if (showedDashboard) location.reload();
}
