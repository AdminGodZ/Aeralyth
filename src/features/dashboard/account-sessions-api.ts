export type AccountSession = {
  id: string;
  current: boolean;
  /** Such as "Firefox on Linux". Unknown for sign-ins from before it was kept. */
  device: string | null;
  createdAt: string;
  /** Up to about an hour behind. */
  lastUsedAt: string;
};

export async function getAccountSessions(
  signal?: AbortSignal,
): Promise<AccountSession[]> {
  const response = await fetch("/api/auth/sessions", {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error("Your sign-ins could not be loaded.");
  const { sessions }: { sessions: AccountSession[] } = await response.json();
  return sessions;
}

/** Ends one session, or all but this one. Its open pages lock by themselves. */
export async function endAccountSession(
  csrfToken: string,
  target: { id: string } | "others",
): Promise<void> {
  const response = await fetch(
    target === "others"
      ? "/api/auth/sessions/end-others"
      : `/api/auth/sessions/${encodeURIComponent(target.id)}`,
    {
      method: target === "others" ? "POST" : "DELETE",
      credentials: "same-origin",
      headers: { "X-CSRF-Token": csrfToken },
    },
  );
  if (!response.ok) throw new Error("Signing out there did not work.");
}
