import { ZipWriter } from "@/features/archive/zip";
import {
  canStreamDownloads,
  getDownloadWorker,
  streamDownload,
} from "@/lib/stream-download";

type Output = {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
};

type SavePicker = (options: {
  suggestedName: string;
}) => Promise<{ createWritable(): Promise<Output> }>;

// Ask while the initiating click still has transient user activation. A
// canceled picker must never silently start a second browser download.
export function pickArchiveFile(fileName: string) {
  const picker = (
    globalThis as typeof globalThis & { showSaveFilePicker?: SavePicker }
  ).showSaveFilePicker;
  if (
    !picker ||
    (typeof navigator !== "undefined" &&
      navigator.userActivation?.isActive === false)
  )
    return undefined;
  return picker.call(globalThis, { suggestedName: fileName });
}

export async function openDirectZip(
  fileName: string,
  handle: Awaited<ReturnType<typeof pickArchiveFile>>,
  signal?: AbortSignal,
) {
  if (handle) return directZip(await handle.createWritable(), signal);
  if (!canStreamDownloads()) return null;
  const worker = await getDownloadWorker().catch(() => null);
  if (!worker) return null;
  signal?.throwIfAborted();
  const stream = new TransformStream<
    Uint8Array<ArrayBuffer>,
    Uint8Array<ArrayBuffer>
  >();
  const writer = stream.writable.getWriter();
  const finished = streamDownload({
    worker,
    stream: stream.readable,
    fileName,
    size: null,
    signal,
  });
  // Surface a rejected download on the next write or close, even when the
  // browser cancels before the first file is available.
  void finished.catch(() => undefined);
  return directZip(
    {
      write: (bytes) => writer.write(bytes),
      async close() {
        await writer.close();
        await finished;
      },
      async abort(reason) {
        await writer.abort(reason).catch(() => undefined);
        await finished.catch(() => undefined);
      },
    },
    signal,
  );
}

// Coalesce the numerous short ZIP headers and data descriptors. Flush the
// first header immediately, then keep at most one 256 KiB output block.
export function directZip(output: Output, signal?: AbortSignal) {
  const capacity = 256 * 1024;
  let block = new Uint8Array(capacity);
  let used = 0;
  let first = true;
  let aborted: Promise<void> | undefined;
  const discard = (reason?: unknown) => {
    signal?.removeEventListener("abort", cancel);
    aborted ??= output.abort(reason).catch(() => undefined);
    return aborted;
  };
  const cancel = () => {
    void discard(signal?.reason);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const flush = async () => {
    if (!used) return;
    const bytes = block.subarray(0, used);
    block = new Uint8Array(capacity);
    used = 0;
    await output.write(bytes);
  };
  const sink = new WritableStream<Uint8Array>({
    async write(bytes) {
      signal?.throwIfAborted();
      if (first || bytes.byteLength >= capacity) {
        first = false;
        await flush();
        // The codec can recycle its buffer after the write returns, while
        // a transferred stream may still be waiting for its reader.
        await output.write(Uint8Array.from(bytes));
        return;
      }
      if (used + bytes.length > capacity) await flush();
      block.set(bytes, used);
      used += bytes.length;
    },
    close: flush,
    abort: discard,
  });
  const zipWriter = new ZipWriter<unknown>(sink, {
    useWebWorkers: typeof Worker !== "undefined",
    bufferedWrite: false,
    dataDescriptor: true,
    dataDescriptorSignature: true,
  });
  return {
    zipWriter,
    discard,
    async close() {
      await zipWriter.close();
      signal?.throwIfAborted();
      await output.close();
      signal?.removeEventListener("abort", cancel);
      return null;
    },
    async release() {},
  };
}
