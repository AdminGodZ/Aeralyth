import {
  type CredentialSource,
  createCredential,
  type PasswordProof,
  proofOf,
} from "@/features/auth/account-credentials";
import {
  type AccountLoginResult,
  enrollOnePassword,
  loginAccount,
} from "@/features/auth/auth-api";
import type { SignInPreparation } from "@/features/auth/sign-in-preparation";

export type SignInAttempt = {
  username: string;
  password: string;
  remember: boolean;
  next?: string;
};

/** A session, and what proves the password from here on. */
export type SignedIn = {
  login: AccountLoginResult;
  proof: PasswordProof;
};

/**
 * Signs in with what is derived from the password. The password itself stays
 * in the browser, whatever the API answers about the account.
 */
export async function signIn(
  { username, password, remember, next }: SignInAttempt,
  preparation: Pick<SignInPreparation, "accountInfo" | "accountProof">,
): Promise<SignedIn> {
  const info = await preparation.accountInfo(username);
  const proof = await preparation.accountProof(username, password, info);
  const login = await loginAccount({
    ...proof,
    username,
    remember,
    ...(next ? { next } : {}),
  });
  return { login, proof };
}

/**
 * Signs in to an account from before derived credentials and moves it over.
 * This is the only place that sends a password, so it runs only after the
 * visitor has confirmed exactly that. The account is enrolled before anything
 * else happens, with a salt made here, and every later step uses the
 * credential.
 */
export async function signInWithOlderAccount(
  { username, password, remember, next }: SignInAttempt,
  client: CredentialSource,
): Promise<SignedIn> {
  const created = await createCredential(client, username, password, {
    keep: true,
  });
  const login = await loginAccount({
    username,
    legacyPassword: password,
    remember,
    ...(next ? { next } : {}),
  });
  await enrollOnePassword(login.csrfToken, {
    ...created,
    currentPassword: password,
  });
  return { login, proof: proofOf(created) };
}
