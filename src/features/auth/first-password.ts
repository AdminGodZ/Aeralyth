import {
  type CredentialSource,
  createCredential,
  proofOf,
} from "@/features/auth/account-credentials";
import {
  hasPasswordLength,
  PASSWORD_LENGTH,
} from "@/features/auth/account-password";
import {
  type AccountLoginResult,
  changeAccountPassword,
  loginAccount,
} from "@/features/auth/auth-api";
import type { SignedIn, SignInAttempt } from "@/features/auth/sign-in";
import type { CurrentUser } from "@/lib/api";

/**
 * Whether somebody else chose the password of this account. Its files are
 * encrypted with the password, so its owner picks their own before the vault
 * is created. An account that has a vault keeps the password it has.
 */
export function needsFirstPassword(
  user: Pick<CurrentUser, "passwordChangeRequired" | "vaultConfigured">,
): boolean {
  return Boolean(user.passwordChangeRequired) && !user.vaultConfigured;
}

/** Why a password cannot be the new one, or null. */
export function firstPasswordProblem(
  password: string,
  confirmation: string,
  temporaryPassword: string,
): string | null {
  if (password !== confirmation) return "The passwords do not match.";
  if (!hasPasswordLength(password)) return `Use a password ${PASSWORD_LENGTH}.`;
  if (password === temporaryPassword)
    return "Choose a password different from the temporary one.";
  return null;
}

/**
 * Replaces the temporary password of an account that just signed in, then
 * signs in with the new one: changing a password ends every session.
 */
export async function chooseFirstPassword(
  { username, remember, next }: SignInAttempt,
  { login, proof: current }: SignedIn,
  password: string,
  client: CredentialSource,
): Promise<SignedIn> {
  const created = await createCredential(client, username, password, {
    keep: true,
  });
  await changeAccountPassword(login.csrfToken, {
    currentCredential: current.credential,
    currentPasswordCredential: current.passwordCredential,
    newAuthVersion: created.authVersion,
    newCredential: created.credential,
    newSalt: created.salt,
  });
  const proof = proofOf(created);
  let renewed: AccountLoginResult;
  try {
    renewed = await loginAccount({
      ...proof,
      username,
      remember,
      ...(next ? { next } : {}),
    });
  } catch {
    throw new FirstPasswordSavedError();
  }
  return { login: renewed, proof };
}

/** The new password counts, but signing in with it did not work yet. */
export class FirstPasswordSavedError extends Error {
  constructor() {
    super("Your new password is saved. Sign in with it to continue.");
    this.name = "FirstPasswordSavedError";
  }
}
