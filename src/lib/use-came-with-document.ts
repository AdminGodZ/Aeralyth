import { useState, useSyncExternalStore } from "react";

/**
 * True for a component that was part of the HTML this document loaded with,
 * false for one a client navigation rendered later. React only reads the
 * server snapshot on the server and while it hydrates.
 */
export function useCameWithDocument(): boolean {
  const hydrating = useSyncExternalStore(
    subscribeToNothing,
    () => false,
    () => true,
  );
  const [cameWithDocument] = useState(hydrating);
  return cameWithDocument;
}

function subscribeToNothing() {
  return () => undefined;
}
