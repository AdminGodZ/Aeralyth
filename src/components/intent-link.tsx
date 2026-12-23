"use client";

import { LoaderCircle } from "lucide-react";
import Link, { useLinkStatus } from "next/link";
import {
  type ComponentProps,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { RouteSettledContext } from "@/features/realtime/route-settled";
import { cn } from "@/lib/utils";

/**
 * How long a mouse must rest on a link before its page is fetched. Sweeping
 * the pointer across a list of folders must not fetch every one of them.
 */
const HOVER_INTENT_MS = 50;

type IntentLinkProps = Omit<ComponentProps<typeof Link>, "prefetch"> & {
  /**
   * What is fetched before any sign of intent: nothing (`false`, the default,
   * for lists of links), the route's loading shell (`null`), or the whole page
   * (`true`, for the one or two links a visitor is most likely to follow next).
   * A route refresh empties the router's cache, after which visible links fetch
   * theirs again, so a `true` link stays instant after a change too. While one
   * refresh follows another, nothing is fetched without a sign of intent.
   */
  idlePrefetch?: boolean | null;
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
  const settled = useContext(RouteSettledContext);
  const [intent, setIntent] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  // Otherwise every link hovered earlier fetches its page on every refresh.
  useEffect(() => {
    if (!settled) setIntent(false);
  }, [settled]);

  return (
    <Link
      {...props}
      prefetch={intent || (settled && idlePrefetch)}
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
        if (!settled) setIntent(false);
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
