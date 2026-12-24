import { useSyncExternalStore } from "react";

/**
 * False in the HTML the server renders and while React takes that HTML over,
 * true from then on. A component first rendered in the browser starts true.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );
}

function subscribeToNothing() {
  return () => undefined;
}
