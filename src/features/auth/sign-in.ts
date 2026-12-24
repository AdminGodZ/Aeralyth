import {
  type AccountLoginResult,
  enrollOnePassword,
  loginAccount,
} from "@/features/auth/auth-api";
import type { SignInPreparation } from "@/features/auth/sign-in-preparation";
import { randomBytes, toBase64Url } from "@/features/vault/protocol";

export type SignInAttempt = {
  username: string;
  password: string;
  remember: boolean;
  next?: string;
};

/** A session, and the credential that proves the password from here on. */
export type SignedIn = {
  login: AccountLoginResult;
  credential: string;
};

/**
 * Signs in with the credential derived from the password. The password itself
 * stays in the browser, whatever the API answers about the account.
 */
export async function signIn(
  { username, password, remember, next }: SignInAttempt,
  preparation: Pick<SignInPreparation, "accountInfo" | "accountCredential">,
): Promise<SignedIn> {
  const { salt } = await preparation.accountInfo(username);
  const credential = await preparation.accountCredential(
    username,
    password,
    salt,
  );
  const login = await loginAccount({
    username,
    credential,
    remember,
    ...(next ? { next } : {}),
  });
  return { login, credential };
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
  derive: (username: string, password: string, salt: string) => Promise<string>,
): Promise<SignedIn> {
  const salt = toBase64Url(randomBytes(16));
  const credential = await derive(username, password, salt);
  const login = await loginAccount({
    username,
    legacyPassword: password,
    remember,
    ...(next ? { next } : {}),
  });
  await enrollOnePassword(login.csrfToken, {
    currentPassword: password,
    credential,
    salt,
  });
  return { login, credential };
}
