"use client";

import { LoaderCircle } from "lucide-react";
import Link, { useLinkStatus } from "next/link";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

/**
 * How long a mouse must rest on a link before its page is fetched. Sweeping
 * the pointer across a list of folders must not fetch every one of them.
 */
const HOVER_INTENT_MS = 50;

type IntentLinkProps = Omit<ComponentProps<typeof Link>, "prefetch"> & {
  /**
   * What is fetched before any sign of intent: nothing (`false`, the default,
   * for lists of links) or the route's loading shell (`null`).
   */
  idlePrefetch?: false | null;
};

/**
 * A link that fetches its whole page as soon as the visitor shows intent
 * (rests the pointer on it, focuses it, or presses down), so the click that
 * follows renders from memory instead of waiting on the server.
 *
 * Every dashboard page is rendered per request, and a default link only
 * prefetches such a page up to its loading boundary. The full payload is kept
 * for `staleTimes.static`; the realtime snapshot fence replays any change
 * newer than a payload when it commits, so a cached page cannot stay stale.
 */
export function IntentLink({
  idlePrefetch = false,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onFocus,
  ...props
}: IntentLinkProps) {
  const [intent, setIntent] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  return (
    <Link
      {...props}
      prefetch={intent ? true : idlePrefetch}
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        if (intent) return;
        if (event.pointerType !== "mouse") {
          setIntent(true);
          return;
        }
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setIntent(true), HOVER_INTENT_MS);
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        clearTimeout(timerRef.current);
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        setIntent(true);
      }}
      onFocus={(event) => {
        onFocus?.(event);
        setIntent(true);
      }}
    />
  );
}

/**
 * A spinner for the inside of a link whose navigation is still waiting on the
 * server. It fades in after a short delay, so a navigation served from memory
 * or answered quickly never flashes it.
 */
export function LinkPendingIndicator({ className }: { className?: string }) {
  const { pending } = useLinkStatus();
  if (!pending) return null;
  return (
    <span
      role="status"
      aria-label="Loading"
      className={cn(
        "inline-flex shrink-0 animate-in fade-in fill-mode-backwards delay-150 duration-200",
        className,
      )}
    >
      <LoaderCircle
        className="size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none"
        aria-hidden="true"
      />
    </span>
  );
}
