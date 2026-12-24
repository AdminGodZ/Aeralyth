import { execFile } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
  scrypt,
} from "node:crypto";
import { link, mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { isRunning } from "@/mcp/temporary-files";

const COMMAND_TIMEOUT_MS = 60_000;
/** A request that got no answer can still change the password this late. */
const LATE_CHANGE_MS = 10 * 60_000;
// No letters or digits that look alike, since somebody may have to type it.
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const PASSWORD_GROUPS = 5;
const PASSWORD_GROUP_LENGTH = 5;

/** Where the account password comes from, as the owner configured it. */
export type PasswordSource = {
  read(): Promise<string>;
  /** Saves a new password where `read` finds it; missing without a way to. */
  save?(password: string): Promise<void>;
};

/** A password of about 124 random bits, such as `k7mqe-…`. */
export function generatePassword(): string {
  return Array.from({ length: PASSWORD_GROUPS }, () =>
    Array.from(
      { length: PASSWORD_GROUP_LENGTH },
      () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)],
    ).join(""),
  ).join("-");
}

export function passwordSourceFrom(
  env: Record<string, string | undefined>,
): PasswordSource {
  const command = env.AERALYTH_PASSWORD_COMMAND?.trim();
  const storeCommand = env.AERALYTH_PASSWORD_STORE_COMMAND?.trim();
  const save = storeCommand
    ? async (password: string) => {
        await runCommand(
          "AERALYTH_PASSWORD_STORE_COMMAND",
          storeCommand,
          password,
        );
      }
    : undefined;
  if (command) {
    return {
      read: async () => {
        const output = await runCommand("AERALYTH_PASSWORD_COMMAND", command);
        const password = output.replace(/\r?\n$/, "");
        if (!password) {
          throw new Error("AERALYTH_PASSWORD_COMMAND printed nothing.");
        }
        return password;
      },
      save,
    };
  }
  const password = env.AERALYTH_PASSWORD;
  if (password) return { read: async () => password, save };
  throw new Error(
    "Set AERALYTH_PASSWORD_COMMAND (preferred) or AERALYTH_PASSWORD in the MCP server's environment.",
  );
}

/** Runs a configured command; a failure never repeats what it printed. */
function runCommand(
  setting: string,
  command: string,
  input?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/bin/sh",
      ["-c", command],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (!error) resolve(stdout);
        else if (error.killed) reject(new Error(`${setting} took too long.`));
        else {
          reject(
            new Error(
              `${setting} failed (${error.code ?? error.signal ?? "no exit code"}).`,
            ),
          );
        }
      },
    );
    // A command that ends without reading its input is judged by its result.
    child.stdin?.on("error", () => undefined);
    if (input !== undefined) child.stdin?.end(input);
  });
}

type KeptPassword = {
  pid: number;
  startedAt: number;
  salt: string;
  iv: string;
  tag: string;
  data: string;
};

/**
 * Replaces the password where the owner keeps it, before the account's own
 * password changes. The one before stays in a file beside it, encrypted with
 * the new one, until the change is known to have happened or not. So whatever
 * is interrupted, what the source gives leads to the right password: either it
 * signs in itself, or it opens the file that holds the one that does.
 */
export class PasswordStore {
  private readonly keptPath: string;
  private replacing = false;

  constructor(
    private readonly source: PasswordSource,
    /** A private folder of this server, and what tells accounts apart. */
    private readonly folder: string,
    account: string,
  ) {
    const name = createHash("sha256").update(account).digest("hex");
    this.keptPath = path.join(
      folder,
      `previous-password-${name.slice(0, 16)}.json`,
    );
  }

  get canSave(): boolean {
    return this.source.save !== undefined;
  }

  read(): Promise<string> {
    return this.source.read();
  }

  async save(password: string): Promise<void> {
    if (!this.source.save) {
      throw new Error("AERALYTH_PASSWORD_STORE_COMMAND is not set.");
    }
    await this.source.save(password);
  }

  /** Saves `next` and checks that it is what the source gives from now on. */
  async replace(current: string, next: string): Promise<void> {
    if (this.replacing || (await this.readKept())) {
      throw new Error(
        "An earlier password change is not finished yet, so nothing was changed. Try again in a few minutes.",
      );
    }
    this.replacing = true;
    try {
      await this.keep(current, next);
    } catch (failure) {
      this.replacing = false;
      throw failure;
    }
    let problem: string;
    try {
      await this.save(next);
      if ((await this.read()) === next) return;
      problem =
        "what AERALYTH_PASSWORD_STORE_COMMAND saves is not what this server reads its password from";
    } catch (failure) {
      problem = (failure as Error).message.replace(/\.$/u, "");
    }
    await this.undo(current);
    throw new Error(
      `The new password could not be saved, so nothing was changed: ${problem}.`,
    );
  }

  /** The new password is the account's now. */
  async finish(): Promise<void> {
    this.replacing = false;
    await rm(this.keptPath, { force: true });
  }

  /** The account still has the password it had before. */
  async undo(previous: string): Promise<void> {
    this.replacing = false;
    if (await this.putBack(previous)) return;
    const file = await writeSecretFile(
      this.folder,
      "current-password",
      previous,
    );
    throw new Error(
      `The account's password was not changed, but it could not be put back where this server reads it. It is in ${file} now: save it there yourself, then delete that file.`,
    );
  }

  /** Saves the password before again, unless it still is what is saved. */
  private async putBack(previous: string): Promise<boolean> {
    const isSaved = () =>
      this.read().then(
        (saved) => saved === previous,
        () => false,
      );
    if (!(await isSaved())) {
      await this.save(previous).catch(() => undefined);
      if (!(await isSaved())) return false;
    }
    await rm(this.keptPath, { force: true });
    return true;
  }

  /** Leaves both passwords in place, as when nobody knows which one is right. */
  leaveOpen(): void {
    this.replacing = false;
  }

  /** The password before an unfinished change, given the one that was saved. */
  async previous(saved: string): Promise<string | null> {
    const kept = await this.readKept();
    if (!kept) return null;
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        await deriveKey(saved, Buffer.from(kept.salt, "base64")),
        Buffer.from(kept.iv, "base64"),
      );
      decipher.setAuthTag(Buffer.from(kept.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(kept.data, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return null;
    }
  }

  /**
   * Finishes a change that was interrupted, once a sign-in showed which
   * password is right. One that is under way in another server is left alone.
   */
  async settle(valid: "saved" | "previous", password: string): Promise<void> {
    const kept = await this.readKept();
    if (!kept || this.replacing) return;
    const isRecent = Date.now() - kept.startedAt < LATE_CHANGE_MS;
    if (isRecent && kept.pid !== process.pid && isRunning(kept.pid)) return;
    if (valid === "saved") await this.finish();
    else if (!isRecent && !(await this.putBack(password))) {
      throw new Error(
        "The last password change did not take place, and the password in use could not be put back where this server reads it. It keeps a copy and goes on working.",
      );
    }
  }

  private async readKept(): Promise<KeptPassword | null> {
    try {
      return JSON.parse(await readFile(this.keptPath, "utf8")) as KeptPassword;
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw failure;
    }
  }

  private async keep(current: string, next: string): Promise<void> {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv(
      "aes-256-gcm",
      await deriveKey(next, salt),
      iv,
    );
    const data = Buffer.concat([
      cipher.update(current, "utf8"),
      cipher.final(),
    ]);
    const kept: KeptPassword = {
      pid: process.pid,
      startedAt: Date.now(),
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    // The file appears complete or not at all, and never replaces another.
    const draft = `${this.keptPath}.${process.pid}`;
    await rm(draft, { force: true });
    try {
      await writeNew(draft, JSON.stringify(kept));
      await link(draft, this.keptPath);
    } finally {
      await rm(draft, { force: true });
    }
    if ((await this.previous(next)) !== current) {
      await rm(this.keptPath, { force: true });
      throw new Error(
        `The password in use could not be kept in ${this.folder}, so nothing was changed.`,
      );
    }
  }
}

const scryptKey = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  length: number,
) => Promise<Buffer>;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return scryptKey(password, salt, 32);
}

/** Writes a file only this user can read, all the way to the disk. */
async function writeNew(file: string, content: string): Promise<void> {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Saves a password in a file of its own and reads it back. A file that is
 * there already is kept: it may hold the only copy of another password.
 */
export async function writeSecretFile(
  folder: string,
  name: string,
  password: string,
): Promise<string> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (let attempt = 1; ; attempt += 1) {
    const file = path.join(
      folder,
      `${name}${attempt > 1 ? `-${attempt}` : ""}.txt`,
    );
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await writeNew(file, `${password}\n`);
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw failure;
    }
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    if ((await readFile(file, "utf8")) !== `${password}\n`) {
      throw new Error(`The password could not be saved in ${file}.`);
    }
    return file;
  }
}
