import { ChunkPipeline } from "@/features/vault/chunk-pipeline";
import {
  ciphertextChunkLength,
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultManifest,
} from "@/features/vault/protocol";
import {
  type RenewDownloadPlan,
  ResumableDownload,
} from "@/features/vault/resumable-download";
import { createTransferMetrics } from "@/features/vault/transfer-metrics";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import type { VaultDecryptionStart } from "@/features/vault/vault-messages";
import { abortReason } from "@/lib/abort";
import { randomFileToken, triggerBlobDownload } from "@/lib/browser-download";
import { formatBytes } from "@/lib/format";
import {
  canStreamDownloads,
  getDownloadWorker,
  streamDownload,
} from "@/lib/stream-download";

type SaveFilePicker = (options: {
  suggestedName: string;
}) => Promise<FileSystemFileHandle>;

type FileSystemFileHandle = {
  createWritable(): Promise<FileSystemWritableFileStream>;
};

type OriginPrivateFileSystemHandle = FileSystemFileHandle & {
  getFile(): Promise<File>;
};

type OriginPrivateFileSystemDirectory = {
  getFileHandle(
    name: string,
    options: { create: true },
  ): Promise<OriginPrivateFileSystemHandle>;
  removeEntry(name: string): Promise<void>;
};

type OriginPrivateDownload = {
  directory: OriginPrivateFileSystemDirectory;
  fileHandle: OriginPrivateFileSystemHandle;
  fileName: string;
  writable: FileSystemWritableFileStream;
};

type FileSystemWritableFileStream = {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
};

export const MAX_IN_MEMORY_DOWNLOAD_BYTES = 128 * 1024 * 1024;

export async function downloadEncryptedFile({
  plan,
  manifest,
  client,
  renewPlan,
  signal,
  onProgress,
}: {
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  renewPlan?: RenewDownloadPlan;
  signal?: AbortSignal;
  onProgress?(value: number): void;
}): Promise<void> {
  if (!plan.downloadUrl || manifest.entryType !== "file") {
    throw new Error("This vault node does not contain downloadable file data.");
  }
  const savePicker = getSaveFilePicker();
  let writable: FileSystemWritableFileStream | null = null;
  let originPrivateDownload: OriginPrivateDownload | null = null;
  let streamUnavailable = "this browser cannot stream downloads";
  if (savePicker) {
    const handle = await savePicker({
      suggestedName: safeDownloadName(manifest.name),
    });
    writable = await handle.createWritable();
  } else {
    // Streaming through the download worker needs no site storage, so it is
    // not limited by the storage quota the staging fallback below runs into.
    const worker = canStreamDownloads()
      ? await getDownloadWorker().catch((error: unknown) => {
          console.warn("The download worker could not start.", error);
          streamUnavailable = `the download worker could not start (${
            error instanceof Error ? error.message : String(error)
          })`;
          return null;
        })
      : null;
    if (worker) {
      await streamDownload({
        worker,
        stream: readEncryptedFileStream({
          immediate: true,
          plan,
          manifest,
          client,
          renewPlan,
          signal,
          onProgress,
        }),
        fileName: safeDownloadName(manifest.name),
        size: manifest.plaintextBytes,
        signal,
      });
      onProgress?.(100);
      return;
    }
    // Staging needs the whole file in site storage. Fail before downloading
    // anything when the browser's quota for the site cannot hold it.
    const available = await availableSiteStorageBytes();
    if (available !== null && available < manifest.plaintextBytes) {
      throw new Error(
        `This ${formatBytes(manifest.plaintextBytes)} file cannot be saved here: ${streamUnavailable}, and the browser only lets this site keep ${formatBytes(available)} of temporary storage. Reload the page and try again, or use Chrome or Edge.`,
      );
    }
    originPrivateDownload = await createOriginPrivateDownload();
    writable = originPrivateDownload?.writable ?? null;
    if (!writable && manifest.plaintextBytes > MAX_IN_MEMORY_DOWNLOAD_BYTES) {
      throw new Error(
        "This browser cannot stream this large download to disk. Use a browser with the File System Access API or download a file no larger than 128 MiB.",
      );
    }
  }
  const plaintextParts: ArrayBuffer[] = [];
  const metrics = createTransferMetrics();

  try {
    await decryptEncryptedFile({
      plan,
      manifest,
      client,
      renewPlan,
      signal,
      onProgress,
      metrics,
      async write(plaintext) {
        if (writable) {
          await writable.write(plaintext);
        } else {
          plaintextParts.push(plaintext);
        }
      },
    });
    signal?.throwIfAborted();
    if (writable) {
      await metrics.measure(
        "sink",
        () => writable?.close() ?? Promise.resolve(),
      );
      signal?.throwIfAborted();
      writable = null;
      if (originPrivateDownload) {
        const completed = await originPrivateDownload.fileHandle.getFile();
        signal?.throwIfAborted();
        const cleanup = originPrivateDownload;
        triggerBlobDownload(completed, safeDownloadName(manifest.name), () =>
          cleanup.directory.removeEntry(cleanup.fileName),
        );
        originPrivateDownload = null;
      }
    } else {
      triggerBlobDownload(
        new Blob(plaintextParts),
        safeDownloadName(manifest.name),
      );
    }
    metrics.finish("completed");
    onProgress?.(100);
  } catch (error) {
    await writable?.abort(error).catch(() => undefined);
    if (originPrivateDownload) {
      await originPrivateDownload.directory
        .removeEntry(originPrivateDownload.fileName)
        .catch(() => undefined);
    }
    metrics.finish(signal?.aborted ? "canceled" : "failed");
    // Some browsers (Brave) report a larger quota than they enforce, so the
    // up-front check can pass and staging still runs out of room.
    if (error instanceof DOMException && error.name === "QuotaExceededError") {
      throw new Error(
        `This ${formatBytes(manifest.plaintextBytes)} file did not fit in the storage this browser allows the site: ${streamUnavailable}. Reload the page and try again, or use Chrome or Edge.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    for (const plaintext of plaintextParts) new Uint8Array(plaintext).fill(0);
  }
}

export async function readEncryptedFileBlob({
  plan,
  manifest,
  client,
  renewPlan,
  signal,
  onProgress,
}: {
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  renewPlan?: RenewDownloadPlan;
  signal?: AbortSignal;
  onProgress?(value: number): void;
}): Promise<Blob> {
  const plaintextParts: ArrayBuffer[] = [];
  try {
    await decryptEncryptedFile({
      plan,
      manifest,
      client,
      renewPlan,
      signal,
      onProgress,
      write(plaintext) {
        plaintextParts.push(plaintext);
      },
    });
    signal?.throwIfAborted();
    return new Blob(plaintextParts, {
      type: manifest.mimeType ?? "application/octet-stream",
    });
  } finally {
    for (const plaintext of plaintextParts) new Uint8Array(plaintext).fill(0);
  }
}

/** A prefix authenticates complete AEAD chunks, but does not verify the full Merkle root. */
export async function readEncryptedFilePrefix({
  plan,
  manifest,
  client,
  maxPlaintextBytes,
  signal,
  onProgress,
}: {
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  maxPlaintextBytes: number;
  signal?: AbortSignal;
  onProgress?(value: number): void;
}): Promise<{ blob: Blob; verification: "full" | "partial" }> {
  if (!Number.isSafeInteger(maxPlaintextBytes) || maxPlaintextBytes < 1) {
    throw new Error("The preview byte limit must be a positive integer.");
  }
  const selectedChunks =
    maxPlaintextBytes >= manifest.plaintextBytes
      ? plan.chunkCount
      : Math.min(
          plan.chunkCount,
          Math.ceil(maxPlaintextBytes / VAULT_CRYPTO_CHUNK_BYTES),
        );
  const parts: BlobPart[] = [];
  let remaining = maxPlaintextBytes;
  await decryptEncryptedFile({
    plan,
    manifest,
    client,
    signal,
    onProgress,
    selectedChunks,
    write(plaintext) {
      // Blob snapshots just the displayed bytes and releases the rest of the
      // authenticated crypto chunk before the next one is consumed.
      const bytes = new Uint8Array(plaintext);
      const selected = Math.min(bytes.length, remaining);
      parts.push(new Blob([bytes.subarray(0, selected)]));
      remaining -= selected;
      bytes.fill(0);
    },
  });
  signal?.throwIfAborted();
  return {
    blob: new Blob(parts, {
      type: manifest.mimeType ?? "application/octet-stream",
    }),
    verification: selectedChunks === plan.chunkCount ? "full" : "partial",
  };
}

export function readEncryptedFileStream({
  immediate = false,
  plan,
  manifest,
  client,
  renewPlan,
  signal,
  onProgress,
}: {
  immediate?: boolean;
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  renewPlan?: RenewDownloadPlan;
  signal?: AbortSignal;
  onProgress?(value: number): void;
}): ReadableStream<Uint8Array> {
  const operation = new AbortController();
  let demand = Promise.withResolvers<void>();
  // A stream opened ahead of its reader holds only its first chunk: the
  // request, decryption session and first chunk are ready when the reader
  // arrives, and fetching resumes once that chunk is taken.
  const firstChunkTaken = Promise.withResolvers<void>();
  let enqueued = false;
  const abortFromParent = () => {
    operation.abort(signal?.reason);
    demand.resolve();
    firstChunkTaken.resolve();
  };
  if (signal?.aborted) abortFromParent();
  else signal?.addEventListener("abort", abortFromParent, { once: true });

  let producer: Promise<void> | null = null;
  let canceled = false;

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        producer = decryptEncryptedFile({
          plan,
          manifest,
          client,
          renewPlan,
          signal: operation.signal,
          onProgress,
          firstChunkTaken: immediate ? undefined : firstChunkTaken.promise,
          async write(plaintext) {
            if (operation.signal.aborted) {
              throw abortReason(operation.signal);
            }
            demand = Promise.withResolvers<void>();
            enqueued = true;
            controller.enqueue(new Uint8Array(plaintext));
            await demand.promise;
            if (operation.signal.aborted) {
              throw abortReason(operation.signal);
            }
          },
        })
          .then(() => {
            if (!canceled) controller.close();
          })
          .catch((error: unknown) => {
            if (!canceled) controller.error(error);
          })
          .finally(() => {
            signal?.removeEventListener("abort", abortFromParent);
          });
      },
      pull() {
        // With one queued chunk, a pull after an enqueue means it was read.
        if (enqueued) firstChunkTaken.resolve();
        demand.resolve();
      },
      async cancel(reason) {
        canceled = true;
        operation.abort(reason);
        demand.resolve();
        firstChunkTaken.resolve();
        await producer?.catch(() => undefined);
      },
    },
    { highWaterMark: 1 },
  );
}

async function decryptEncryptedFile({
  plan,
  manifest,
  client,
  renewPlan,
  signal,
  onProgress,
  write,
  selectedChunks = plan.chunkCount,
  metrics: providedMetrics,
  firstChunkTaken,
}: {
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  renewPlan?: RenewDownloadPlan;
  signal?: AbortSignal;
  onProgress?(value: number): void;
  write(plaintext: ArrayBuffer): void | Promise<void>;
  selectedChunks?: number;
  metrics?: ReturnType<typeof createTransferMetrics>;
  /** When given, nothing past the first chunk is fetched until it settles. */
  firstChunkTaken?: Promise<void>;
}): Promise<void> {
  if (!plan.downloadUrl || manifest.entryType !== "file") {
    throw new Error("This vault node does not contain downloadable file data.");
  }
  const metrics = providedMetrics ?? createTransferMetrics();
  let outcome: "completed" | "failed" | "canceled" = "failed";
  const endExclusive =
    selectedChunks === plan.chunkCount
      ? plan.ciphertextLength
      : selectedChunks * (VAULT_CRYPTO_CHUNK_BYTES + 16);
  const network = new ResumableDownload(
    plan,
    endExclusive,
    signal,
    (bytes) => metrics.addBytes(bytes),
    { renewPlan },
  );
  const startedPromise = client.startDecryption(plan);
  const responsePromise = metrics.measure("network", () => network.open());
  let sessionId: string | null = null;

  let pendingWrite: Promise<void> | null = null;
  let unconsumedPlaintext: ArrayBuffer | null = null;
  let received = 0;

  const chunks = new ChunkPipeline(
    selectedChunks,
    async (index) =>
      (
        await metrics.measure("network", () =>
          network.readChunk(
            ciphertextChunkLength(
              plan.ciphertextLength,
              plan.chunkCount,
              index,
            ),
          ),
        )
      ).buffer,
    (index, ciphertext) => {
      signal?.throwIfAborted();
      if (!sessionId) throw new Error("Missing decryption session.");
      const activeId = sessionId;
      return metrics.measure("decrypt", () =>
        client.decryptChunk(activeId, index, ciphertext),
      );
    },
    (decrypted) => new Uint8Array(decrypted.plaintext).fill(0),
    firstChunkTaken ? 1 : undefined,
  );

  try {
    let started: VaultDecryptionStart;
    try {
      [started] = await Promise.all([startedPromise, responsePromise]);
    } catch (error) {
      await network.cancel(error);
      await responsePromise.catch(() => undefined);
      const lateSession = await startedPromise.catch(() => null);
      if (lateSession) {
        await client
          .abortDecryption(lateSession.sessionId)
          .catch(() => undefined);
      }
      throw error;
    }
    sessionId = started.sessionId;
    for (let index = 0; index < selectedChunks; index += 1) {
      const ciphertextBytes = ciphertextChunkLength(
        plan.ciphertextLength,
        plan.chunkCount,
        index,
      );
      const decrypted = await chunks.take();
      unconsumedPlaintext = decrypted.plaintext;
      await pendingWrite;
      signal?.throwIfAborted();
      const plaintext = unconsumedPlaintext;
      unconsumedPlaintext = null;
      pendingWrite = metrics.measure("sink", async () => {
        try {
          await write(plaintext);
        } catch (error) {
          new Uint8Array(plaintext).fill(0);
          throw error;
        }
        received += ciphertextBytes;
        metrics.addBytes(0, plaintext.byteLength);
        onProgress?.(Math.min(99, (received / endExclusive) * 100));
      });
      void pendingWrite.catch(() => undefined);
      if (index === 0 && firstChunkTaken && selectedChunks > 1) {
        await firstChunkTaken;
        signal?.throwIfAborted();
      }
    }
    await pendingWrite;
    await metrics.measure("network", () => network.finish());
    if (selectedChunks === plan.chunkCount) {
      await metrics.measure("decrypt", () =>
        client.finalizeDecryption(sessionId as string),
      );
    } else {
      await client.abortDecryption(sessionId);
    }
    signal?.throwIfAborted();
    sessionId = null;
    outcome = "completed";
    if (!providedMetrics) onProgress?.(100);
  } catch (error) {
    outcome = signal?.aborted ? "canceled" : "failed";
    await network.cancel(error);
    if (sessionId) {
      await client.abortDecryption(sessionId).catch(() => undefined);
      sessionId = null;
    }
    throw error;
  } finally {
    await network.cancel();
    await chunks.close();
    if (unconsumedPlaintext) new Uint8Array(unconsumedPlaintext).fill(0);
    await pendingWrite?.catch(() => undefined);
    if (!providedMetrics)
      metrics.finish(signal?.aborted ? "canceled" : outcome);
  }
  signal?.throwIfAborted();
}

async function availableSiteStorageBytes(): Promise<number | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (
      typeof estimate?.quota !== "number" ||
      typeof estimate.usage !== "number"
    ) {
      return null;
    }
    return Math.max(0, estimate.quota - estimate.usage);
  } catch {
    return null;
  }
}

function getSaveFilePicker(): SaveFilePicker | null {
  const candidate = (
    globalThis as typeof globalThis & {
      showSaveFilePicker?: SaveFilePicker;
    }
  ).showSaveFilePicker;
  return typeof candidate === "function" ? candidate.bind(globalThis) : null;
}

async function createOriginPrivateDownload(): Promise<OriginPrivateDownload | null> {
  if (typeof navigator === "undefined") return null;
  const storage = navigator.storage as
    | (StorageManager & {
        getDirectory?: () => Promise<OriginPrivateFileSystemDirectory>;
      })
    | undefined;
  const getDirectory = storage?.getDirectory;
  if (typeof getDirectory !== "function") return null;

  let directory: OriginPrivateFileSystemDirectory | null = null;
  let fileName: string | null = null;
  try {
    directory = await getDirectory.call(storage);
    fileName = `aeralyth-download-${randomFileToken()}.tmp`;
    const fileHandle = await directory.getFileHandle(fileName, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    return { directory, fileHandle, fileName, writable };
  } catch {
    if (directory && fileName) {
      await directory.removeEntry(fileName).catch(() => undefined);
    }
    return null;
  }
}

export function safeDownloadName(name: string): string {
  const forbidden = new Set(["\\", "/", ":", "*", "?", '"', "<", ">", "|"]);
  const safe = Array.from(name, (character) =>
    character.charCodeAt(0) < 32 || forbidden.has(character) ? "_" : character,
  ).join("");
  return safe.slice(0, 240) || "download";
}
