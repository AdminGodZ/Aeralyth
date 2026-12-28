"use client";

import { type CSSProperties, useEffect, useState } from "react";
import { StorageMatrix } from "@/features/dashboard/storage-matrix";
import {
  formatStorageBytes,
  isStorageOverview,
  type StorageOverview,
  type StorageOverviewState,
  storagePercentage,
} from "@/features/dashboard/storage-overview";

const QUICK_STALE_CHECKS = 3;

export function StorageContent({
  initialState,
}: {
  initialState: StorageOverviewState;
}) {
  const [state, setState] = useState(initialState);
  const [refreshFailed, setRefreshFailed] = useState(false);

  useEffect(() => {
    setState(initialState);
    setRefreshFailed(false);
    let current = initialState;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    let staleChecks = 0;

    function schedule() {
      if (
        disposed ||
        current.status === "unauthorized" ||
        current.status === "forbidden"
      )
        return;
      const bucket =
        current.status === "ready" ? current.data.bucketUsage : null;
      // Reading an old measurement is what starts a new one, which is usually
      // done within seconds. One that keeps failing is not asked for as often.
      const stale = bucket?.status === "ready" && bucket.stale;
      staleChecks = stale ? staleChecks + 1 : 0;
      const pending =
        bucket?.status === "loading" ||
        (bucket?.status === "ready" && bucket.refreshing) ||
        (stale && staleChecks <= QUICK_STALE_CHECKS);
      timer = setTimeout(refresh, pending ? 3_000 : 60_000);
    }

    async function refresh() {
      clearTimeout(timer);
      if (document.hidden) return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch("/api/admin/storage", {
          cache: "no-store",
          credentials: "same-origin",
          signal: request.signal,
        });
        if (disposed || request.signal.aborted) return;
        if (response.status === 401) {
          window.location.assign("/login");
          return;
        }
        if (response.status === 403) {
          current = { status: "forbidden" };
          setState(current);
          return;
        }
        if (!response.ok) throw new Error("Storage refresh failed");
        const data: unknown = await response.json();
        if (!isStorageOverview(data))
          throw new Error("Invalid storage response");
        if (disposed || request.signal.aborted) return;
        current = { status: "ready", data };
        setState(current);
        setRefreshFailed(false);
      } catch {
        if (!disposed && !request.signal.aborted) setRefreshFailed(true);
      } finally {
        if (!disposed && !request.signal.aborted) schedule();
      }
    }

    function onVisibilityChange() {
      if (document.hidden) {
        clearTimeout(timer);
        controller?.abort();
      } else {
        void refresh();
      }
    }

    if (!document.hidden) schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [initialState]);

  if (state.status !== "ready") {
    return (
      <div className="storage-overview">
        <div className="storage-stage">
          <section className="storage-card">
            <h2 className="font-medium">Storage unavailable</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {state.status === "forbidden"
                ? "Storage details are available to administrators."
                : "Storage details could not be loaded. We’ll try again shortly."}
            </p>
          </section>
        </div>
      </div>
    );
  }

  const { account, bucketUsage } = state.data;
  const used = formatStorageBytes(account.aeralythUsedBytes);
  const quotaKnown = account.totalBytes > 0;
  const percent = storagePercentage(
    account.aeralythUsedBytes,
    account.totalBytes,
  );
  const percentLabel = `${percent.toFixed(1)}%`;
  const share = Math.min(1, percent / 100);

  return (
    <div className="storage-overview">
      <div
        className="storage-stage"
        style={{ "--storage-share": share } as CSSProperties}
      >
        <div className="storage-glow" aria-hidden="true" />
        <section
          className="storage-card"
          aria-labelledby="account-storage-title"
        >
          <div className="flex items-center gap-3.5 sm:gap-4">
            <StorageGlyph />
            <div className="min-w-0 flex-1">
              <h2
                id="account-storage-title"
                className="truncate leading-6 font-medium"
              >
                Your storage
              </h2>
              <p className="truncate text-sm text-muted-foreground">
                Files and trash
              </p>
            </div>
            <p className="shrink-0 font-mono text-2xl font-medium tracking-tight tabular-nums sm:text-3xl">
              {quotaKnown ? percentLabel : used}
            </p>
          </div>
          {quotaKnown ? (
            <>
              <StorageMatrix share={share} />
              <progress
                className="sr-only"
                value={Math.min(100, percent)}
                max={100}
                aria-label="Account quota used"
                aria-valuetext={`${percentLabel} of your account quota used`}
              />
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 font-mono text-[13px] tabular-nums">
                <p>
                  {used}{" "}
                  <span className="text-muted-foreground">
                    / {formatStorageBytes(account.totalBytes)}
                  </span>
                </p>
                <p className="text-muted-foreground">
                  {formatStorageBytes(account.availableBytes)} free
                </p>
              </div>
            </>
          ) : null}
        </section>
        <BucketTotal bucketUsage={bucketUsage} />
        {refreshFailed ? (
          <p
            className="px-1 text-center text-[13px] text-muted-foreground"
            role="status"
          >
            The latest refresh failed. These figures are from the last one that
            worked.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** What every account together keeps in the bucket, in one line. */
function BucketTotal({
  bucketUsage,
}: {
  bucketUsage: StorageOverview["bucketUsage"];
}) {
  if (bucketUsage.status === "notConfigured") return null;
  const note =
    bucketUsage.status === "loading"
      ? "Measuring…"
      : bucketUsage.status === "unavailable"
        ? "Not available right now"
        : bucketUsage.status === "ready" && bucketUsage.stale
          ? "Updating…"
          : null;
  return (
    <section
      className="storage-card storage-card-row"
      aria-labelledby="bucket-storage-title"
    >
      <h2 id="bucket-storage-title" className="text-sm font-medium">
        All accounts together
      </h2>
      <p className="flex flex-wrap items-baseline justify-end gap-x-3 font-mono text-[13px] tabular-nums">
        <span className="font-sans text-muted-foreground" role="status">
          {note}
        </span>
        {bucketUsage.status === "ready"
          ? formatStorageBytes(bucketUsage.usage.usedBytes)
          : null}
      </p>
    </section>
  );
}

const GLYPH_PATH = [
  "...###....",
  "..#...##..",
  ".#......#.",
  "##.......#",
  "#........#",
  "#........#",
  ".########.",
]
  .flatMap((row, y) =>
    [...row].map((cell, x) =>
      cell === "#" ? `M${x + 0.12} ${y + 0.12}h.76v.76h-.76z` : "",
    ),
  )
  .join("");

/** A cloud drawn in the same pixels as the bar. */
function StorageGlyph() {
  return (
    <span className="storage-glyph" aria-hidden="true">
      <svg viewBox="0 0 10 7" className="w-7" role="presentation">
        <path d={GLYPH_PATH} />
      </svg>
    </span>
  );
}
