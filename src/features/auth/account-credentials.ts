import type { AccountAuthInfo } from "@/features/auth/auth-api";
import {
  randomBytes,
  toBase64Url,
  type VaultPasswordRewrapPayload,
  type VaultUnlockMaterial,
} from "@/features/vault/protocol";
import type { VaultCryptoClient } from "@/features/vault/vault-client";

/**
 * The sign-in version new passwords are stored with. Everything that reads
 * already understands the second one, whose credential comes from the
 * calculation that also opens the vault.
 */
export const ACCOUNT_CREDENTIAL_VERSION: 1 | 2 = 1;

export type CredentialSource = Pick<
  VaultCryptoClient,
  "deriveAuthCredential" | "derivePasswordCredential"
>;

/**
 * Proves a password without naming it. While accounts of both versions exist,
 * the server says so for every name alike instead of telling which one an
 * account has, and gets the proof for both; it uses the one that applies.
 */
export type PasswordProof = {
  /** For an account with the first version. */
  credential?: string;
  /** For the second version, and the salt it was made with. */
  passwordCredential?: string;
  passwordSalt?: string;
};

/** The salt the vault key and the second version's credential come from. */
export function vaultPasswordSalt(info: AccountAuthInfo): string | undefined {
  return info.authVersion === 2 ? info.salt : info.passwordSalt;
}

/**
 * Derives what proves `password` for the account. The worker keeps the
 * calculation behind it, so opening the vault next does not repeat it; say
 * `keep: false` when nothing follows.
 */
export async function provePassword(
  client: CredentialSource,
  username: string,
  password: string,
  info: AccountAuthInfo,
  { keep = true }: { keep?: boolean } = {},
): Promise<PasswordProof> {
  const passwordSalt = vaultPasswordSalt(info);
  const [credential, passwordCredential] = await Promise.all([
    info.authVersion === 2
      ? undefined
      : client.deriveAuthCredential(username, password, info.salt),
    passwordSalt
      ? client.derivePasswordCredential(password, passwordSalt, { keep })
      : undefined,
  ]);
  return {
    ...(credential ? { credential } : {}),
    ...(passwordCredential ? { passwordCredential, passwordSalt } : {}),
  };
}

/** What the server stores for a new password. */
export type NewCredential = {
  authVersion: 1 | 2;
  credential: string;
  salt: string;
};

export async function createCredential(
  client: CredentialSource,
  username: string,
  password: string,
  {
    version = ACCOUNT_CREDENTIAL_VERSION,
    keep = false,
  }: { version?: 1 | 2; keep?: boolean } = {},
): Promise<NewCredential> {
  const salt = toBase64Url(randomBytes(16));
  const credential =
    version === 2
      ? await client.derivePasswordCredential(password, salt, { keep })
      : await client.deriveAuthCredential(username, password, salt);
  return { authVersion: version, credential, salt };
}

/** The proof that signs in with a password that was just stored. */
export function proofOf({
  authVersion,
  credential,
  salt,
}: NewCredential): PasswordProof {
  return authVersion === 2
    ? { passwordCredential: credential, passwordSalt: salt }
    : { credential };
}

/** What `/api/vault/change-one-password` takes. */
export type PasswordChange = {
  currentCredential?: string;
  currentPasswordCredential?: string;
  newAuthVersion: 1 | 2;
  newCredential: string;
  newSalt: string;
  vault?: VaultPasswordRewrapPayload;
};

/**
 * Prepares a new password for the account and, with `vault`, for the key of
 * its vault. Each of the two passwords is calculated once for both.
 */
export async function preparePasswordChange(
  client: CredentialSource & Pick<VaultCryptoClient, "rewrapPassword">,
  {
    username,
    currentPassword,
    newPassword,
    info,
    vault,
  }: {
    username: string;
    currentPassword: string;
    newPassword: string;
    info: AccountAuthInfo;
    vault: VaultUnlockMaterial | null;
  },
): Promise<{ change: PasswordChange; created: NewCredential }> {
  const current = await provePassword(client, username, currentPassword, info, {
    keep: vault !== null,
  });
  const created = await createCredential(client, username, newPassword, {
    keep: vault !== null,
  });
  const rewrapped = vault
    ? await client.rewrapPassword(
        currentPassword,
        newPassword,
        vault,
        created.authVersion === 2 ? created.salt : undefined,
      )
    : undefined;
  return {
    change: {
      currentCredential: current.credential,
      currentPasswordCredential: current.passwordCredential,
      newAuthVersion: created.authVersion,
      newCredential: created.credential,
      newSalt: created.salt,
      vault: rewrapped,
    },
    created,
  };
}
