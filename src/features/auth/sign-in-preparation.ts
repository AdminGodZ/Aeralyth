import type { AccountAuthInfo } from "@/features/auth/auth-api";

/**
 * Prepared account parameters are used only for a short while, so a password
 * changed on another device is not masked by the salt it replaced.
 */
export const PREPARED_ACCOUNT_MAX_AGE_MS = 60_000;

type PreparedAccount = {
  username: string;
  startedAt: number;
  info: Promise<AccountAuthInfo | null>;
};

type PreparedCredential = {
  username: string;
  password: string;
  derived: Promise<{ salt: string; credential: string } | null>;
};

/**
 * The parts of a sign-in that need no decision from the visitor: which salt
 * the account uses, and the credential derived from the password that is
 * already in the form. Both run while the visitor is still on their way to the
 * button. Nothing derived here leaves the page before the form is submitted,
 * and a preparation that fails is simply done again by the submit.
 */
export class SignInPreparation {
  private account: PreparedAccount | null = null;
  private credential: PreparedCredential | null = null;

  constructor(
    private readonly fetchInfo: (username: string) => Promise<AccountAuthInfo>,
    private readonly derive: (
      username: string,
      password: string,
      salt: string,
    ) => Promise<string>,
    private readonly now: () => number = Date.now,
  ) {}

  prepareAccount(username: string): void {
    if (!username || this.freshAccount(username)) return;
    this.account = {
      username,
      startedAt: this.now(),
      info: this.fetchInfo(username).catch(() => null),
    };
  }

  /** Derives at most once for the same username and password. */
  prepareCredential(username: string, password: string): void {
    if (!username || !password) return;
    this.prepareAccount(username);
    if (
      this.credential?.username === username &&
      this.credential.password === password
    ) {
      return;
    }
    const account = this.account;
    const derive = async () => {
      const info = await account?.info;
      // Another password may have been entered while the salt was on its way.
      if (!info || this.credential !== prepared) return null;
      const credential = await this.derive(username, password, info.salt);
      return { salt: info.salt, credential };
    };
    const prepared: PreparedCredential = {
      username,
      password,
      derived: Promise.resolve(null),
    };
    this.credential = prepared;
    prepared.derived = derive().catch(() => null);
  }

  async accountInfo(username: string): Promise<AccountAuthInfo> {
    const prepared = await this.freshAccount(username)?.info;
    return prepared ?? this.fetchInfo(username);
  }

  async accountCredential(
    username: string,
    password: string,
    salt: string,
  ): Promise<string> {
    const prepared = this.credential;
    if (prepared?.username === username && prepared.password === password) {
      const derived = await prepared.derived;
      if (derived?.salt === salt) return derived.credential;
    }
    return this.derive(username, password, salt);
  }

  /** Forgets everything, so the next attempt starts from the server's state. */
  clear(): void {
    this.account = null;
    this.credential = null;
  }

  private freshAccount(username: string): PreparedAccount | null {
    const account = this.account;
    return account?.username === username &&
      this.now() - account.startedAt <= PREPARED_ACCOUNT_MAX_AGE_MS
      ? account
      : null;
  }
}

/**
 * Whether a field's new value arrived at once, from a password manager or the
 * clipboard, rather than one key at a time. Such a value is complete; deriving
 * a credential after every typed character would only keep the device busy.
 */
export function arrivedWhole(previous: string, current: string): boolean {
  return current.length - previous.length > 1;
}
