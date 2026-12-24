import { execFile } from "node:child_process";
import { createWriteStream, openAsBlob } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  opendir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { printablePath } from "@/mcp/printable";
import { type TemporaryFiles, temporaryFiles } from "@/mcp/temporary-files";

const MIME_TYPES: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  css: "text/css",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  gif: "image/gif",
  gz: "application/gzip",
  heic: "image/heic",
  htm: "text/html",
  html: "text/html",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  md: "text/markdown",
  mjs: "text/javascript",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  pdf: "application/pdf",
  png: "image/png",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  svg: "image/svg+xml",
  tar: "application/x-tar",
  tif: "image/tiff",
  tiff: "image/tiff",
  ts: "text/plain",
  tsx: "text/plain",
  txt: "text/plain",
  wav: "audio/wav",
  webm: "video/webm",
  webp: "image/webp",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  zip: "application/zip",
};

export function guessMimeType(name: string): string {
  const extension = path.extname(name).slice(1).toLowerCase();
  return MIME_TYPES[extension] ?? "";
}

/** Makes a vault name safe to use as one local path segment. */
export function pathSegmentFor(name: string): string {
  const cleaned = name.replace(/[/\\\0]/g, "_").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

export type LocalNaming = {
  /** Says which vault names the caller asked to keep as they are. */
  keeps?(name: string): boolean;
  platform?: NodeJS.Platform;
};

// Some file systems compare names without the characters nobody can see.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const WINDOWS_CHARACTERS = /[<>:"|?*]/gu;
const WINDOWS_NAMES =
  /^(?:(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(?:\.|$)|(?:desktop\.ini|autorun\.inf)$)/iu;

/**
 * The name a downloaded item gets on this computer. Whoever named it in the
 * vault may not be its reader, so a name that hides the file or that the
 * system gives a meaning of its own gets an underscore in front.
 */
export function localNameFor(
  name: string,
  { keeps, platform = process.platform }: LocalNaming = {},
): string {
  const segment = pathSegmentFor(name);
  if (keeps?.(name)) return segment;
  let local = segment.replace(/\p{Cc}/gu, "_");
  let isSpecial = local.replace(UNSEEN, "").trim().startsWith(".");
  if (platform === "win32") {
    local = local.replace(WINDOWS_CHARACTERS, "_").replace(/[. ]+$/u, "_");
    isSpecial ||= WINDOWS_NAMES.test(local);
  }
  return isSpecial ? `_${local}` : local;
}

/** Names for a folder's items; one that had to change never takes another's. */
export function localNamesFor(
  names: string[],
  naming: LocalNaming = {},
): string[] {
  const local = names.map((name) => localNameFor(name, naming));
  const taken = new Set(
    local.filter((name, index) => name === names[index]).map(localNameKey),
  );
  return local.map((name, index) => {
    if (name === names[index]) return name;
    let free = name;
    while (taken.has(localNameKey(free))) free = `_${free}`;
    taken.add(localNameKey(free));
    return free;
  });
}

/** Equal for names that many file systems take for the same. */
export function localNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Expands a leading `~` the way a shell would, then makes the path absolute. */
export function resolveLocalPath(value: string): string {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  const expanded =
    home && (value === "~" || value.startsWith("~/"))
      ? path.join(home, value.slice(1))
      : value;
  return path.resolve(expanded);
}

export type LocalSelection = {
  file: File;
  relativePath: string;
  /** Where the file is on this computer, if it was read from there. */
  localPath?: string;
};

/**
 * Reads a local file or folder into upload selections. Files are opened
 * lazily, so a large folder costs file handles, not memory. Symbolic links
 * are skipped rather than followed.
 */
export async function collectLocalSelections(
  source: string,
  { maxFiles }: { maxFiles: number },
): Promise<{ selections: LocalSelection[]; isDirectory: boolean }> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    throw new Error(`${source} is a symbolic link; upload its target instead.`);
  }
  if (info.isFile()) {
    return {
      selections: [
        {
          file: await openLocalFile(
            source,
            path.basename(source),
            info.mtimeMs,
          ),
          relativePath: path.basename(source),
          localPath: source,
        },
      ],
      isDirectory: false,
    };
  }
  if (!info.isDirectory()) {
    throw new Error(`${source} is neither a file nor a folder.`);
  }
  const root = path.basename(source);
  const selections: LocalSelection[] = [];
  const walk = async (directory: string, relative: string): Promise<void> => {
    const handle = await opendir(directory);
    for await (const child of handle) {
      const childPath = path.join(directory, child.name);
      const childRelative = `${relative}/${child.name}`;
      if (child.isDirectory()) {
        // A repository's history is never part of an upload.
        if (child.name === ".git") continue;
        await walk(childPath, childRelative);
      } else if (child.isFile()) {
        if (selections.length >= maxFiles) {
          throw new Error(
            `${source} holds more than ${maxFiles} files. Upload a smaller folder.`,
          );
        }
        const childInfo = await stat(childPath);
        selections.push({
          file: await openLocalFile(childPath, child.name, childInfo.mtimeMs),
          relativePath: childRelative,
          localPath: childPath,
        });
      }
    }
  };
  await walk(source, root);
  return { selections, isDirectory: true };
}

async function openLocalFile(
  filePath: string,
  name: string,
  lastModified: number,
): Promise<File> {
  const blob = await openAsBlob(filePath);
  return new File([blob], name, {
    type: guessMimeType(name),
    lastModified: Math.trunc(lastModified),
  });
}

export async function pathKind(
  target: string,
): Promise<"file" | "directory" | "other" | null> {
  try {
    const info = await stat(target);
    if (info.isDirectory()) return "directory";
    return info.isFile() ? "file" : "other";
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw failure;
  }
}

/** Creates a folder, and missing ones above it, for this user only. */
export async function createLocalFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
}

/**
 * Writes a stream to `destination` through a temporary file beside it, so a
 * failed or canceled download never leaves a partial file under that name. A
 * new file is readable by this user only; a replaced one keeps its mode.
 */
export async function writeStreamAtomically(
  destination: string,
  stream: ReadableStream<Uint8Array>,
  {
    overwrite,
    markAsDownload = false,
    temporary = temporaryFiles,
  }: {
    overwrite: boolean;
    /** Tells macOS that the file came from elsewhere, as browsers do. */
    markAsDownload?: boolean;
    temporary?: TemporaryFiles;
  },
): Promise<void> {
  await createLocalFolder(path.dirname(destination));
  if (!overwrite && (await pathKind(destination)) !== null) {
    throw new Error(
      `${printablePath(destination, path.sep)} already exists. Pass overwrite to replace it.`,
    );
  }
  const partial = temporary.startPartial(path.dirname(destination));
  try {
    await pipeline(
      Readable.fromWeb(stream as import("node:stream/web").ReadableStream),
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    if (markAsDownload) await quarantine(partial);
    const replaced = await stat(destination).catch(() => null);
    if (!overwrite && replaced) {
      throw new Error(
        `${printablePath(destination, path.sep)} appeared while downloading. Pass overwrite to replace it.`,
      );
    }
    if (replaced?.isFile()) await chmod(partial, replaced.mode & 0o777);
    await rename(partial, destination);
  } catch (failure) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw failure;
  } finally {
    temporary.endPartial(partial);
  }
}

let waiting: Array<{ file: string; done(): void }> = [];
let marking = false;

/**
 * Adds the mark macOS puts on downloads, so that it checks the file before it
 * opens it. Files that finish while others are being marked share one call.
 * Not every volume can hold the mark; the download counts without it then.
 */
function quarantine(file: string): Promise<void> {
  if (process.platform !== "darwin") return Promise.resolve();
  return new Promise((resolve) => {
    waiting.push({ file, done: resolve });
    if (!marking) markWaiting();
  });
}

function markWaiting(): void {
  const batch = waiting;
  waiting = [];
  marking = batch.length > 0;
  if (!marking) return;
  const time = Math.floor(Date.now() / 1000).toString(16);
  execFile(
    "/usr/bin/xattr",
    [
      "-w",
      "com.apple.quarantine",
      `0081;${time};Aeralyth;`,
      ...batch.map((item) => item.file),
    ],
    () => {
      for (const item of batch) item.done();
      markWaiting();
    },
  );
}
