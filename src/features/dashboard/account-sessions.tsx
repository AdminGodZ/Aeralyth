"use client";

import { LoaderCircle, LogOut } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { leaveSession } from "@/features/auth/leave-session";
import {
  type AccountSession,
  endAccountSession,
  getAccountSessions,
} from "@/features/dashboard/account-sessions-api";
import { useVault } from "@/features/vault/vault-provider";

const SESSIONS_SHOWN = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const dateFormatter = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** Where this account is signed in, and signing out there. */
export function AccountSessions({ csrfToken }: { csrfToken: string }) {
  const vault = useVault();
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const loading = new AbortController();
    getAccountSessions(loading.signal).then(setSessions, (failure) => {
      if (!loading.signal.aborted) setError(messageOf(failure));
    });
    return () => loading.abort();
  }, []);

  async function end(target: AccountSession | "others") {
    if (ending) return;
    setEnding(target === "others" ? "others" : target.id);
    setError(null);
    try {
      await endAccountSession(csrfToken, target);
      if (target !== "others" && target.current) {
        await leaveSession(vault);
        return;
      }
      setSessions(await getAccountSessions());
    } catch (failure) {
      setError(messageOf(failure));
    }
    setEnding(null);
  }

  return (
    <AccountSessionList
      sessions={sessions}
      ending={ending}
      error={error}
      onEnd={(target) => void end(target)}
    />
  );
}

export function AccountSessionList({
  sessions,
  ending,
  error,
  onEnd,
}: {
  sessions: AccountSession[] | null;
  ending: string | null;
  error: string | null;
  onEnd(target: AccountSession | "others"): void;
}) {
  const labelId = useId();
  const [showsAll, setShowsAll] = useState(false);
  const shown = showsAll ? sessions : sessions?.slice(0, SESSIONS_SHOWN);
  const hasOthers = sessions?.some(({ current }) => !current);

  return (
    <div className="min-w-0">
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
        <div className="min-w-0">
          <Label id={labelId}>Where you are signed in</Label>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Sign out anything you no longer use or do not recognize. Pages that
            are open there lock within seconds.
          </p>
        </div>
        {hasOthers ? (
          <Button
            type="button"
            variant="outline"
            disabled={ending !== null}
            onClick={() => onEnd("others")}
          >
            {ending === "others" ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <LogOut className="size-4" aria-hidden="true" />
            )}
            Sign out everywhere else
          </Button>
        ) : null}
      </div>
      {shown ? (
        <ul aria-labelledby={labelId} className="mt-3 divide-y">
          {shown.map((session) => {
            const device = session.device ?? "Unknown device";
            return (
              <li
                key={session.id}
                className="flex min-h-14 items-center justify-between gap-4 py-2"
              >
                <div className="min-w-0">
                  <p className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="truncate">{device}</span>
                    {session.current ? (
                      <Badge variant="outline">This device</Badge>
                    ) : null}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Signed in {formatDay(session.createdAt)}, last used{" "}
                    {formatDay(session.lastUsedAt)}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={ending !== null}
                  aria-label={`Sign out ${session.current ? "this device" : device}`}
                  onClick={() => onEnd(session)}
                >
                  {ending === session.id ? "Signing out..." : "Sign out"}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {sessions && sessions.length > SESSIONS_SHOWN && !showsAll ? (
        <Button
          type="button"
          variant="link"
          className="h-auto px-0 text-xs"
          onClick={() => setShowsAll(true)}
        >
          Show all {sessions.length}
        </Button>
      ) : null}
      {error ? (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A day the way people say it. The time of the last use is not exact. */
export function formatDay(value: string, now = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "at an unknown time";
  if (date.toDateString() === now.toDateString()) return "today";
  if (date.toDateString() === new Date(now.getTime() - DAY_MS).toDateString())
    return "yesterday";
  return `on ${dateFormatter.format(date)}`;
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : "Something went wrong.";
}
