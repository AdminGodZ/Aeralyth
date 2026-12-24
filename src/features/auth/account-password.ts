/** The first sign-in version: a calculation of its own over name and password. */
export const ACCOUNT_AUTH_KDF = Object.freeze({
  algorithm: "argon2id13",
  operations: 3,
  memoryBytes: 64 * 1024 * 1024,
  outputBytes: 32,
});

/** The second one takes its credential from the calculation the vault uses. */
export const PASSWORD_CREDENTIAL_INFO = "aeralyth/account-auth/v2";

/** What a new password may be, in UTF-8 bytes. */
export const MIN_PASSWORD_BYTES = 12;
export const MAX_PASSWORD_BYTES = 128;
/** The same for a person: "between 12 and 128 bytes". */
export const PASSWORD_LENGTH = `between ${MIN_PASSWORD_BYTES} and ${MAX_PASSWORD_BYTES} bytes`;

export function hasPasswordLength(password: string): boolean {
  const bytes = new TextEncoder().encode(password).byteLength;
  return bytes >= MIN_PASSWORD_BYTES && bytes <= MAX_PASSWORD_BYTES;
}

export function normalizeAccountUsername(username: string): string {
  return username.trim().toLocaleLowerCase("en-US");
}
