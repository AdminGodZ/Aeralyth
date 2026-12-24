import type { PasswordProof } from "@/features/auth/account-credentials";
import type { AccountAuthInfo } from "@/features/auth/auth-api";

/**
 * Prepared account parameters are used only for a short while, so a password
 * changed on another device is not masked by the salt it replaced.
 */
export const PREPARED_ACCOUNT_MAX_AGE_MS = 60_000;

/** Someone who stops typing for this long has probably finished. */
export const TYPING_PAUSE_MS = 300;
/** Nobody has a shorter password, so nothing is prepared for one. */
const SHORTEST_PASSWORD = 8;
/** Each pause that was not the end costs the device one calculation. */
const MAX_TYPING_PAUSES = 3;

type PreparedAccount = {
  username: string;
  startedAt: number;
  info: Promise<AccountAuthInfo | null>;
};

type PreparedProof = {
  username: string;
  password: string;
  derived: Promise<{ info: AccountAuthInfo; proof: PasswordProof } | null>;
};

/**
 * The parts of a sign-in that need no decision from the visitor: which salts
 * the account uses, and what proves the password that is already in the form.
 * Both run while the visitor is still on their way to the button. Nothing
 * derived here leaves the page before the form is submitted, and a preparation
 * that fails is simply done again by the submit.
 */
export class SignInPreparation {
  private account: PreparedAccount | null = null;
  private proof: PreparedProof | null = null;
  private pause: ReturnType<typeof setTimeout> | null = null;
  private pausesLeft = MAX_TYPING_PAUSES;

  constructor(
    private readonly fetchInfo: (username: string) => Promise<AccountAuthInfo>,
    private readonly prove: (
      username: string,
      password: string,
      info: AccountAuthInfo,
    ) => Promise<PasswordProof>,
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

  /** For a password that is being typed: waits until that seems done. */
  prepareAfterPause(username: string, password: string): void {
    this.endPause();
    if (!username || password.length < SHORTEST_PASSWORD) return;
    if (this.pausesLeft === 0) return;
    this.pause = setTimeout(() => {
      this.pausesLeft -= 1;
      this.prepareProof(username, password);
    }, TYPING_PAUSE_MS);
  }

  /** Derives at most once for the same username and password. */
  prepareProof(username: string, password: string): void {
    this.endPause();
    if (!username || !password) return;
    this.prepareAccount(username);
    if (this.proof?.username === username && this.proof.password === password) {
      return;
    }
    const account = this.account;
    const derive = async () => {
      const info = await account?.info;
      // Another password may have been entered while the salt was on its way.
      if (!info || this.proof !== prepared) return null;
      return { info, proof: await this.prove(username, password, info) };
    };
    const prepared: PreparedProof = {
      username,
      password,
      derived: Promise.resolve(null),
    };
    this.proof = prepared;
    prepared.derived = derive().catch(() => null);
  }

  async accountInfo(username: string): Promise<AccountAuthInfo> {
    const prepared = await this.freshAccount(username)?.info;
    return prepared ?? this.fetchInfo(username);
  }

  async accountProof(
    username: string,
    password: string,
    info: AccountAuthInfo,
  ): Promise<PasswordProof> {
    this.endPause();
    const prepared = this.proof;
    if (prepared?.username === username && prepared.password === password) {
      const derived = await prepared.derived;
      if (derived && sameParameters(derived.info, info)) return derived.proof;
    }
    return this.prove(username, password, info);
  }

  /** Forgets everything, so the next attempt starts from the server's state. */
  clear(): void {
    this.endPause();
    this.account = null;
    this.proof = null;
    this.pausesLeft = MAX_TYPING_PAUSES;
  }

  private endPause(): void {
    if (this.pause !== null) clearTimeout(this.pause);
    this.pause = null;
  }

  private freshAccount(username: string): PreparedAccount | null {
    const account = this.account;
    return account?.username === username &&
      this.now() - account.startedAt <= PREPARED_ACCOUNT_MAX_AGE_MS
      ? account
      : null;
  }
}

function sameParameters(a: AccountAuthInfo, b: AccountAuthInfo): boolean {
  return (
    a.authVersion === b.authVersion &&
    a.salt === b.salt &&
    a.passwordSalt === b.passwordSalt
  );
}

/**
 * Whether a field's new value arrived at once, from a password manager or the
 * clipboard, rather than one key at a time. Such a value is complete, while
 * deriving after every typed character would only keep the device busy.
 */
export function arrivedWhole(previous: string, current: string): boolean {
  return current.length - previous.length > 1;
}
