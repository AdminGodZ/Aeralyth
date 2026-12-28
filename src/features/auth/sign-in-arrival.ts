/** After this long the dashboard opens with its skeleton instead. */
export const ARRIVAL_PATIENCE_MS = 2_000;

let arrival: { patience: Promise<void>; end: () => void } | null = null;

/**
 * Says that a sign-in is about to open the dashboard within this document. The
 * sign-in page then stays until the dashboard has its content: React holds back
 * whatever arrives during a view transition, so a transition to the skeleton
 * would keep the content waiting until it is over.
 */
export function expectDashboard(patienceMs = ARRIVAL_PATIENCE_MS): void {
  endArrival();
  let end = () => {};
  const patience = new Promise<void>((resolve) => {
    end = resolve;
  });
  const timer = setTimeout(endArrival, patienceMs);
  arrival = {
    patience,
    end: () => {
      clearTimeout(timer);
      end();
    },
  };
}

/** The dashboard is there, or the visitor has waited long enough for it. */
export function endArrival(): void {
  arrival?.end();
  arrival = null;
}

/**
 * What the dashboard's skeleton waits for before it shows. A fallback that
 * suspends leaves the page before it in place.
 */
export function dashboardPatience(): Promise<void> | null {
  return arrival?.patience ?? null;
}
