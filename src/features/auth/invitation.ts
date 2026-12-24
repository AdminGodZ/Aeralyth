import type { NewCredential } from "@/features/auth/account-credentials";

export type InvitationDetails = {
  username: string;
  role: "admin" | "user";
  expiresAt: string;
};

export type InvitationState =
  | {
      status: "ready";
      invitation: InvitationDetails;
    }
  | {
      status: "invalid";
    }
  | {
      status: "unavailable";
    };

/**
 * Where an invitation is accepted. The token follows the `#`, a part of the
 * address that browsers keep to themselves, so no server or log on the way
 * gets to see it.
 */
export function invitationPath(token: string): string {
  return `/invite#${token}`;
}

/** The token from the fragment of an invitation address. */
export function invitationTokenFromAddress(fragment: string): string | null {
  const token = fragment.replace(/^#/, "").trim();
  return /^[A-Za-z0-9_-]{32,128}$/.test(token) ? token : null;
}

export async function getInvitationState(
  token: string,
  signal?: AbortSignal,
): Promise<InvitationState> {
  try {
    const response = await fetch("/api/invitations/details", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal,
    });
    if (response.status === 404 || response.status === 410) {
      return { status: "invalid" };
    }
    if (!response.ok) return { status: "unavailable" };
    const { invitation }: { invitation: InvitationDetails } =
      await response.json();
    return { status: "ready", invitation };
  } catch {
    return { status: "unavailable" };
  }
}

/** Creates the invited account and returns its username. */
export async function acceptInvitation(
  input: NewCredential & { token: string },
): Promise<string> {
  const response = await fetch("/api/invitations/accept-one-password", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      response.status === 409
        ? "This invitation can no longer be accepted."
        : detail || "The account could not be created.",
    );
  }
  const { username }: { username: string } = await response.json();
  return username;
}
