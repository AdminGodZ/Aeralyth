import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import type { CurrentUser } from "@/lib/api";

export const INVALID_CREDENTIALS_MESSAGE = "Invalid username or password.";

/** What deriving a credential needs. Nothing else in the answer is used. */
export type AccountAuthInfo = {
  salt: string;
};

export type AccountLoginResult = {
  user: CurrentUser;
  csrfToken: string;
  next: string;
  /** Absent without a vault, and from an API that predates the field. */
  unlockMaterial?: VaultUnlockMaterial;
};

export async function getAccountAuthInfo(
  username: string,
  signal?: AbortSignal,
): Promise<AccountAuthInfo> {
  const response = await fetch(
    `/api/auth/info?username=${encodeURIComponent(username)}`,
    { credentials: "same-origin", signal },
  );
  if (!response.ok) {
    throw new Error("Account authentication is unavailable.");
  }
  return response.json();
}

export async function loginAccount(
  input: {
    username: string;
    credential?: string;
    /** Only for a sign-in the visitor confirmed; see signInWithOlderAccount. */
    legacyPassword?: string;
    remember: boolean;
    next?: string;
  },
  signal?: AbortSignal,
): Promise<AccountLoginResult> {
  const response = await fetch("/api/auth/login-json", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 401) {
      throw new Error(INVALID_CREDENTIALS_MESSAGE);
    }
    if (response.status === 429) {
      throw new Error("Too many login attempts. Wait a moment and try again.");
    }
    throw new Error(detail || "Sign in failed.");
  }
  return response.json();
}

export async function enrollOnePassword(
  csrfToken: string,
  input: {
    currentPassword: string;
    credential: string;
    salt: string;
  },
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch("/api/auth/enroll-one-password", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) {
    throw new Error((await response.text()) || "Account migration failed.");
  }
}
