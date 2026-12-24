import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { lstat, readdir, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** `aeralyth-mcp-<process id>-<process id namespace>-<random>` */
const FOLDER_NAME = /^aeralyth-mcp-(\d+)-(\d+)-[A-Za-z0-9]{6}$/u;
/** The name earlier versions gave a copy's folder, without its process. */
const EARLIER_FOLDER_NAME = /^aeralyth-copy-[A-Za-z0-9]{6}$/u;
const EARLIER_FOLDER_UNUSED_MS = 2 * 24 * 60 * 60_000;
const PARTIAL_NAME = /^\.aeralyth-(\d+)-[0-9a-f]{16}\.partial$/u;
const PARTIALS_LIST = "partial-downloads";

/**
 * Decrypted content that is on disk only while a call runs: the files of a
 * copy, and downloads that are not complete yet. Everything here can be
 * removed at once when the process ends. What a killed process left behind is
 * found by its process id, which is why partial downloads, kept beside their
 * destination, are also listed in the process's temporary folder.
 */
export class TemporaryFiles {
  private folder: string | null = null;
  private readonly partials = new Set<string>();
  private closed = false;

  constructor(private readonly root: string = tmpdir()) {}

  /** Creates a private folder; remove it with `removeFolder`. */
  createFolder(): string {
    return mkdtempSync(path.join(this.ownFolder(), "copy-"));
  }

  async removeFolder(folder: string): Promise<void> {
    await rm(folder, { recursive: true, force: true });
  }

  /** Names a file for a download on its way into `directory`. */
  startPartial(directory: string): string {
    const partial = path.join(
      directory,
      `.aeralyth-${process.pid}-${randomBytes(8).toString("hex")}.partial`,
    );
    appendFileSync(
      path.join(this.ownFolder(), PARTIALS_LIST),
      `${JSON.stringify(partial)}\n`,
      { mode: 0o600 },
    );
    this.partials.add(partial);
    return partial;
  }

  /** The download is complete under its own name, or its file was removed. */
  endPartial(partial: string): void {
    this.partials.delete(partial);
    if (this.partials.size === 0 && this.folder) {
      rmSync(path.join(this.folder, PARTIALS_LIST), { force: true });
    }
  }

  /**
   * Removes everything before it returns, for a process about to end. Nothing
   * can be created afterwards, and calling it again removes what a write
   * still under way has added.
   */
  removeAllNow(): void {
    this.closed = true;
    for (const partial of this.partials) removeNow(partial);
    if (this.folder) removeNow(this.folder);
  }

  private ownFolder(): string {
    if (this.closed) throw new Error("The server is stopping.");
    // Systems clear their temporary folder of what was not used for days.
    if (this.folder && !existsSync(this.folder)) this.folder = null;
    this.folder ??= mkdtempSync(
      path.join(
        this.root,
        `aeralyth-mcp-${process.pid}-${processNamespace()}-`,
      ),
    );
    return this.folder;
  }
}

/** The files of this process. */
export const temporaryFiles = new TemporaryFiles();

/**
 * Removes what earlier processes of this user left behind when they were
 * killed. Call it before this process creates anything: a folder with the
 * same process id can only be an earlier one's then.
 */
export async function removeLeftovers(root: string = tmpdir()): Promise<void> {
  for (const name of await readdir(root)) {
    const owner = FOLDER_NAME.exec(name);
    if (!owner && !EARLIER_FOLDER_NAME.test(name)) continue;
    const folder = path.join(root, name);
    // One folder after the other; there is rarely more than one.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const info = await lstat(folder).catch(() => null);
    if (!info?.isDirectory() || !isOwn(info.uid)) continue;
    if (owner) {
      const pid = Number(owner[1]);
      // The process ids of another container say nothing here.
      if (owner[2] !== processNamespace()) continue;
      if (pid !== process.pid && isRunning(pid)) continue;
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await removeListedPartials(path.join(folder, PARTIALS_LIST), pid);
    } else if (Date.now() - info.mtimeMs < EARLIER_FOLDER_UNUSED_MS) continue;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    await rm(folder, { recursive: true, force: true });
  }
}

async function removeListedPartials(list: string, pid: number): Promise<void> {
  const lines = (await readFile(list, "utf8").catch(() => "")).split("\n");
  for (const line of lines) {
    let partial: unknown;
    try {
      partial = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof partial !== "string" || !path.isAbsolute(partial)) continue;
    const owner = PARTIAL_NAME.exec(path.basename(partial));
    if (Number(owner?.[1]) !== pid) continue;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const info = await lstat(partial).catch(() => null);
    if (info?.isFile() && isOwn(info.uid)) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await unlink(partial).catch(() => undefined);
    }
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isOwn(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

/** Tells apart Linux containers that share a temporary folder. */
function processNamespace(): string {
  if (process.platform !== "linux") return "0";
  try {
    return /\d+/u.exec(readlinkSync("/proc/self/ns/pid"))?.[0] ?? "0";
  } catch {
    return "0";
  }
}

function removeNow(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    // The rest is still removed, and the next start tries this one again.
  }
}
