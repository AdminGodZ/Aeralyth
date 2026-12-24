import { Writer, ZipWriter } from "@/features/archive/zip";

import { BoundedBlobWriter } from "@/features/dashboard/bounded-blob-writer";
import type {
  FolderZipCompressionMode,
  FolderZipSource,
  FolderZipWorkerResponse,
} from "@/features/dashboard/folder-zip-messages";
import { safeFileName, splitExtension } from "@/features/vault/file-names";
import { FOLDER_ZIP_WORKER_URL } from "@/generated/worker-assets";
import { abortReason } from "@/lib/abort";
import { randomFileToken } from "@/lib/browser-download";

export { triggerBlobDownload } from "@/lib/browser-download";

const ABORT_MESSAGE = "The ZIP download was canceled.";

export type BrowserArchiveProgress = Extract<
  FolderZipWorkerResponse,
  { type: "progress" }
>;

export const MAX_IN_MEMORY_ARCHIVE_SOURCE_BYTES = 32 * 1024 * 1024;
export const MAX_IN_MEMORY_ARCHIVE_OUTPUT_BYTES = 48 * 1024 * 1024;

type ArchiveFileSystemWritable = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
};

type ArchiveFileSystemHandle = {
  createWritable(): Promise<ArchiveFileSystemWritable>;
  getFile(): Promise<File>;
};

type ArchiveFileSystemDirectory = {
  getFileHandle(
    name: string,
    options: { create: true },
  ): Promise<ArchiveFileSystemHandle>;
  removeEntry(name: string): Promise<void>;
};

export type StreamingZipDestination = {
  zipWriter: ZipWriter<Blob>;
  diskBacked: boolean;
  close(): Promise<Blob>;
  discard(reason?: unknown): Promise<void>;
  release(): Promise<void>;
};

export async function createStreamingZipDestination({
  totalSourceBytes,
  maxMemorySourceBytes = MAX_IN_MEMORY_ARCHIVE_SOURCE_BYTES,
  maxMemoryOutputBytes = MAX_IN_MEMORY_ARCHIVE_OUTPUT_BYTES,
}: {
  totalSourceBytes: number;
  maxMemorySourceBytes?: number;
  maxMemoryOutputBytes?: number;
}): Promise<StreamingZipDestination> {
  if (!Number.isSafeInteger(totalSourceBytes) || totalSourceBytes < 0) {
    throw new Error("The ZIP archive source size is invalid.");
  }
  const originPrivate = await createOriginPrivateArchiveWriter();
  if (originPrivate) {
    const zipWriter = new ZipWriter<Blob>(originPrivate.writer, {
      useWebWorkers: typeof Worker !== "undefined",
    });
    let closed = false;
    let released = false;
    return {
      zipWriter,
      diskBacked: true,
      async close() {
        const archive = await zipWriter.close();
        closed = true;
        return archive;
      },
      async discard(reason) {
        if (!closed) await originPrivate.writer.abort(reason);
        if (!released) {
          released = true;
          await originPrivate.directory
            .removeEntry(originPrivate.fileName)
            .catch(() => undefined);
        }
      },
      async release() {
        if (released) return;
        released = true;
        await originPrivate.directory.removeEntry(originPrivate.fileName);
      },
    };
  }

  if (totalSourceBytes > maxMemorySourceBytes) {
    throw new Error(
      "This browser cannot stream this ZIP archive to disk. Choose a folder no larger than 32 MiB or use a browser with OPFS support.",
    );
  }
  const blobWriter = new BoundedBlobWriter(maxMemoryOutputBytes);
  const zipWriter = new ZipWriter<Blob>(blobWriter, {
    useWebWorkers: typeof Worker !== "undefined",
  });
  return {
    zipWriter,
    diskBacked: false,
    close: () => zipWriter.close(),
    async discard() {},
    async release() {},
  };
}

export function createBrowserZip({
  sources,
  signal,
  workerName,
  errorMessage,
  onProgress,
  maxOutputBytes,
  compressionMode,
}: {
  sources: FolderZipSource[];
  signal?: AbortSignal;
  workerName: string;
  errorMessage: string;
  onProgress(progress: BrowserArchiveProgress): void;
  maxOutputBytes?: number;
  compressionMode?: FolderZipCompressionMode;
}): Promise<Blob> {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal, ABORT_MESSAGE));
  }
  if (typeof Worker === "undefined") {
    return Promise.reject(
      new Error("This browser cannot create ZIP archives in the background."),
    );
  }
  if (
    maxOutputBytes !== undefined &&
    (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0)
  ) {
    return Promise.reject(
      new Error("The ZIP archive output limit is invalid."),
    );
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(FOLDER_ZIP_WORKER_URL, {
      type: "module",
      name: workerName,
    });
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", abort);
      worker.terminate();
    };
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete();
    };
    const abort = () => {
      // Termination below cancels work even if the worker failed to deserialize
      // a message or stopped before it could acknowledge cancellation.
      try {
        worker.postMessage({ type: "cancel" });
      } catch {
        // A failed worker must not prevent the caller's abort from settling.
      }
      settle(() => reject(abortReason(signal, ABORT_MESSAGE)));
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.addEventListener(
      "message",
      (event: MessageEvent<FolderZipWorkerResponse>) => {
        if (settled) return;
        const message = event.data;
        if (message.type === "progress") {
          onProgress(message);
          return;
        }
        if (message.type === "complete") {
          const archive = message.archive;
          settle(() => resolve(archive));
        } else if (message.type === "canceled") {
          settle(() =>
            reject(
              new DOMException("The ZIP download was canceled.", "AbortError"),
            ),
          );
        } else {
          const workerMessage = message.message;
          settle(() => reject(new Error(workerMessage)));
        }
      },
    );
    const failWorker = () => {
      settle(() =>
        reject(
          new Error(
            `${errorMessage} Reload the application, then retry the archive.`,
          ),
        ),
      );
    };
    worker.addEventListener("error", failWorker);
    worker.addEventListener("messageerror", failWorker);
    try {
      worker.postMessage({
        type: "compress",
        sources,
        ...(compressionMode ? { compressionMode } : {}),
        ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
      });
    } catch (failure) {
      settle(() => reject(failure));
    }
  });
}

export function normalizeArchiveSegment(value: string): string {
  return safeFileName(value, { maximum: 180, fallback: "unnamed" });
}

/**
 * Hands out the paths of one ZIP file. Two names that a system would unpack to
 * the same file, such as "a.txt" and "A.txt", get different ones.
 */
export class ArchivePaths {
  private readonly claimed = new Set<string>();
  /** The last number tried for a path, so many equal names stay fast. */
  private readonly suffixes = new Map<string, number>();

  claim(parentPath: string | null, name: string): string {
    const segment = normalizeArchiveSegment(name);
    const pathOf = (value: string) =>
      parentPath === null ? value : `${parentPath}/${value}`;
    const path = pathOf(segment);
    if (this.add(path)) return path;
    const { stem, extension } = splitExtension(segment);
    const key = canonicalPath(path);
    let suffix = this.suffixes.get(key) ?? 1;
    let next: string;
    do {
      suffix += 1;
      next = pathOf(`${stem} (${suffix})${extension}`);
    } while (!this.add(next));
    this.suffixes.set(key, suffix);
    return next;
  }

  private add(path: string): boolean {
    const canonical = canonicalPath(path);
    if (this.claimed.has(canonical)) return false;
    this.claimed.add(canonical);
    return true;
  }
}

function canonicalPath(path: string): string {
  return path.normalize("NFC").toLocaleLowerCase("en-US");
}

export function parseArchiveTimestamp(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

class OriginPrivateArchiveWriter extends Writer<Blob> {
  private closed = false;

  constructor(
    private readonly fileWritable: ArchiveFileSystemWritable,
    private readonly fileHandle: ArchiveFileSystemHandle,
  ) {
    super();
  }

  override async writeUint8Array(array: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("The ZIP archive output is closed.");
    await this.fileWritable.write(array);
  }

  override async getData(): Promise<Blob> {
    if (!this.closed) {
      await this.fileWritable.close();
      this.closed = true;
    }
    return this.fileHandle.getFile();
  }

  async abort(reason?: unknown): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.fileWritable.abort(reason).catch(() => undefined);
  }
}

async function createOriginPrivateArchiveWriter(): Promise<{
  directory: ArchiveFileSystemDirectory;
  fileName: string;
  writer: OriginPrivateArchiveWriter;
} | null> {
  if (typeof navigator === "undefined") return null;
  const storage = navigator.storage as
    | (StorageManager & {
        getDirectory?: () => Promise<ArchiveFileSystemDirectory>;
      })
    | undefined;
  const getDirectory = storage?.getDirectory;
  if (typeof getDirectory !== "function") return null;

  let directory: ArchiveFileSystemDirectory | null = null;
  let fileName: string | null = null;
  try {
    directory = await getDirectory.call(storage);
    fileName = `aeralyth-archive-${randomFileToken()}.zip`;
    const fileHandle = await directory.getFileHandle(fileName, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    return {
      directory,
      fileName,
      writer: new OriginPrivateArchiveWriter(writable, fileHandle),
    };
  } catch {
    if (directory && fileName) {
      await directory.removeEntry(fileName).catch(() => undefined);
    }
    return null;
  }
}
