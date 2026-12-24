import { open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { mapWithConcurrency } from "@/features/vault/bounded-async";
import { type LocalSelection, resolveLocalPath } from "@/mcp/local-files";
import { printablePath } from "@/mcp/printable";

export type LocalAccessOptions = {
  /** From parseLocalFolders. Empty: every folder can be used. */
  folders?: string[];
  /** Folders of this server's own that hold passwords. */
  privateFolders?: string[];
  home?: string;
};

/**
 * Below the home folder: keys, places where programs keep sign-in data, and
 * the configuration of MCP clients, which can hold a server's password.
 */
const PRIVATE_IN_HOME = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".config/gcloud",
  ".config/gh",
  ".docker/config.json",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".config/git/credentials",
  ".npmrc",
  ".pypirc",
  ".password-store",
  ".local/share/keyrings",
  ".mozilla",
  ".config/chromium",
  ".config/google-chrome",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Application Support/Firefox",
  "Library/Application Support/Google/Chrome",
  "AppData/Roaming/Mozilla",
  "AppData/Local/Google/Chrome",
  ".claude.json",
  ".claude/.credentials.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".codex",
  ".gemini",
  ".cursor/mcp.json",
  ".codeium/windsurf/mcp_config.json",
  ".config/Claude",
  "Library/Application Support/Claude",
  "AppData/Roaming/Claude",
];
/** Processes show their environment here, this server's included. */
const PRIVATE_ON_SYSTEM = ["/proc"];
const PRIVATE_NAMES =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|\.mcp\.json)$/iu;
const MAY_HOLD_KEY = /\.(?:pem|key|p8|ppk)$/iu;
const KEY_CONTENT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|^PuTTY-User-Key-File/u;
const KEY_CONTENT_BYTES = 64 * 1024;
const READS_AT_ONCE = 8;

/** Reads the folders in AERALYTH_LOCAL_FOLDERS, separated like PATH. */
export function parseLocalFolders(value: string | undefined): string[] {
  return (value ?? "")
    .split(path.delimiter)
    .map((folder) => folder.trim())
    .filter(Boolean)
    .map((folder) => {
      if (!path.isAbsolute(folder) && !/^~(?:\/|$)/u.test(folder)) {
        throw new Error(
          `AERALYTH_LOCAL_FOLDERS must hold absolute paths, not “${printablePath(folder, path.sep)}”.`,
        );
      }
      return resolveLocalPath(folder);
    });
}

/** Which local files the tools may read and write for an agent. */
export class LocalAccess {
  private readonly folders: string[];
  private readonly privatePlaces: string[];

  constructor({
    folders = [],
    privateFolders = [],
    home = homedir(),
  }: LocalAccessOptions = {}) {
    this.folders = folders;
    this.privatePlaces = [
      ...PRIVATE_IN_HOME.map((place) => path.join(home, place)),
      ...PRIVATE_ON_SYSTEM,
      ...privateFolders,
    ];
  }

  get isLimited(): boolean {
    return this.folders.length > 0;
  }

  /**
   * Refuses a path outside the configured folders. Symbolic links count as
   * where they lead, also above a path that does not exist yet.
   */
  async requireAllowed(target: string): Promise<void> {
    if (!this.isLimited) return;
    const [real, ...folders] = await Promise.all(
      [target, ...this.folders].map(realPathOf),
    );
    if (folders.some((folder) => isWithin(real, folder))) return;
    throw new Error(
      `${printablePath(target, path.sep)} is outside the folders this server may use: ${this.folders.map((folder) => printablePath(folder, path.sep)).join(", ")}. The user sets them with AERALYTH_LOCAL_FOLDERS.`,
    );
  }

  /** Refuses files that hold keys or sign-in data and were not confirmed. */
  async requireNotPrivate(selections: LocalSelection[]): Promise<void> {
    const places = await Promise.all(
      this.privatePlaces.map((place) => realPathOf(place).catch(() => place)),
    );
    const directories = new Map<string, Promise<string>>();
    const found = await mapWithConcurrency(
      selections,
      READS_AT_ONCE,
      async ({ localPath }) => {
        if (localPath === undefined) return [];
        const directory = path.dirname(localPath);
        let real = directories.get(directory);
        if (!real) {
          real = realPathOf(directory);
          directories.set(directory, real);
        }
        const file = path.join(await real, path.basename(localPath));
        const isPrivate =
          PRIVATE_NAMES.test(path.basename(file)) ||
          places.some((place) => isWithin(file, place)) ||
          (MAY_HOLD_KEY.test(file) && (await holdsKey(file)));
        return isPrivate ? [localPath] : [];
      },
    );
    const files = found.flat();
    if (files.length === 0) return;
    const named = files
      .slice(0, 5)
      .map((file) => printablePath(file, path.sep))
      .join(", ");
    throw new Error(
      `Nothing was uploaded: ${files.length} file(s) look like private keys, saved sign-in data or MCP configuration (${named}${files.length > 5 ? ", …" : ""}). Ask the user about them, and set include_private_files only if they agree.`,
    );
  }
}

/** The path without symbolic links, as far as it exists. */
async function realPathOf(target: string): Promise<string> {
  const missing: string[] = [];
  let existing = path.resolve(target);
  for (;;) {
    try {
      // Each step up depends on the one before.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      return path.join(await realpath(existing), ...missing);
    } catch (failure) {
      const { code } = failure as NodeJS.ErrnoException;
      const parent = path.dirname(existing);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === existing) {
        throw failure;
      }
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function isWithin(target: string, folder: string): boolean {
  const relative = path.relative(comparable(folder), comparable(target));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** macOS and Windows find a file whatever the case of its name. */
function comparable(value: string): string {
  const composed = value.normalize("NFC");
  return process.platform === "linux" ? composed : composed.toLowerCase();
}

async function holdsKey(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { bytesRead, buffer } = await handle.read(
      Buffer.alloc(KEY_CONTENT_BYTES),
      0,
      KEY_CONTENT_BYTES,
      0,
    );
    return KEY_CONTENT.test(buffer.toString("latin1", 0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** What Aeralyth accepts as a profile picture. */
export const MAX_PROFILE_IMAGE_BYTES = 2 * 1024 * 1024;

/**
 * Reads a profile picture. The server keeps it unencrypted, so nothing but a
 * picture may get that far, whatever the file is called.
 */
export async function readProfileImage(file: string): Promise<Blob> {
  const info = await stat(file);
  if (!info.isFile()) {
    throw new Error(`${printablePath(file, path.sep)} is not a file.`);
  }
  if (info.size > MAX_PROFILE_IMAGE_BYTES) throw new Error(TOO_LARGE);
  const bytes = await readFile(file);
  if (bytes.byteLength > MAX_PROFILE_IMAGE_BYTES) throw new Error(TOO_LARGE);
  const type = imageTypeOf(bytes);
  if (!type) {
    throw new Error(
      "The profile picture must be a PNG, JPEG, GIF or WebP image. Nothing was sent.",
    );
  }
  return new Blob([bytes], { type });
}

const TOO_LARGE = `The profile picture must not be larger than ${MAX_PROFILE_IMAGE_BYTES / 1024 / 1024} MB. Nothing was sent.`;

/** The type of a complete picture, by its first and last bytes. */
export function imageTypeOf(bytes: Buffer): string | null {
  const text = (start: number, end: number) =>
    bytes.toString("latin1", start, end);
  const { length } = bytes;
  if (
    text(0, 8) === "\x89PNG\r\n\x1a\n" &&
    text(12, 16) === "IHDR" &&
    bytes.subarray(16, 24).some((byte) => byte !== 0) &&
    bytes.lastIndexOf("IEND") > 16
  ) {
    return "image/png";
  }
  if (
    text(0, 3) === "\xff\xd8\xff" &&
    bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > 3
  ) {
    return "image/jpeg";
  }
  if (/^GIF8[79]a$/u.test(text(0, 6)) && length > 13) return "image/gif";
  if (
    text(0, 4) === "RIFF" &&
    text(8, 12) === "WEBP" &&
    /^VP8[ LX]$/u.test(text(12, 16)) &&
    bytes.readUInt32LE(4) + 8 <= length
  ) {
    return "image/webp";
  }
  return null;
}
