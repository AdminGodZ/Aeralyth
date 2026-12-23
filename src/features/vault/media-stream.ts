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
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import { abortReason } from "@/lib/abort";

const CIPHERTEXT_CHUNK_BYTES = VAULT_CRYPTO_CHUNK_BYTES + 16;
/** Loaded chunks handed to a player that asks for everything from a position. */
const MAX_READ_CHUNKS = 8;

export type MediaRead = {
  /** Plaintext starting exactly at the position that was asked for. */
  blob: Blob;
  start: number;
};

type Waiter = {
  readers: number;
  ready: PromiseWithResolvers<void>;
};

type Run = {
  /** The chunk whose bytes are arriving. */
  next: number;
  end: number;
  controller: AbortController;
};

/**
 * An encrypted video or audio file a player can read at any position while the
 * rest is still downloading. The chunk a reader waits for is fetched first;
 * otherwise the file fills in from the last position read, over one request.
 *
 * Each chunk is authenticated for its position in this generation before it is
 * handed out. The signed Merkle root covers the whole file, so it is checked
 * once every chunk has arrived, as for a download streamed to disk: `verified`
 * resolves with the complete file then, and rejects if anything is wrong.
 */
export class EncryptedMediaFile {
  readonly size: number;
  readonly verified: Promise<Blob>;

  private readonly chunks: Array<Blob | undefined>;
  private readonly waiting = new Map<number, Waiter>();
  /** Chunks whose bytes have arrived; a wait for one needs no request. */
  private readonly decrypting = new Set<number>();
  private readonly operation = new AbortController();
  private missing: number;
  private position = 0;
  private run: Run | null = null;

  constructor(
    private readonly source: {
      plan: VaultDownloadPlan;
      manifest: VaultManifest;
      client: VaultCryptoClient;
      renewPlan?: RenewDownloadPlan;
    },
  ) {
    const { plan, manifest } = source;
    if (!plan.downloadUrl || manifest.entryType !== "file") {
      throw new Error("This vault node does not contain readable file data.");
    }
    this.size = manifest.plaintextBytes;
    this.chunks = new Array(plan.chunkCount).fill(undefined);
    this.missing = plan.chunkCount;
    this.verified = this.load();
    // Readers and the owner of `verified` report failures.
    this.verified.catch(() => undefined);
  }

  /**
   * Resolves with the plaintext from `start` up to `end` (exclusive), or less:
   * it stops at the first chunk that has not arrived. Never empty.
   */
  async read(
    start: number,
    end = this.size,
    signal?: AbortSignal,
  ): Promise<MediaRead> {
    const stop = Math.min(end, this.size);
    if (!Number.isSafeInteger(start) || start < 0 || start >= stop) {
      throw new RangeError("The requested range is outside the file.");
    }
    const first = Math.floor(start / VAULT_CRYPTO_CHUNK_BYTES);
    this.position = first;
    if (!this.chunks[first]) await this.waitFor(first, signal);
    const parts: Blob[] = [];
    for (
      let index = first;
      index < first + MAX_READ_CHUNKS &&
      index * VAULT_CRYPTO_CHUNK_BYTES < stop;
      index += 1
    ) {
      const chunk = this.chunks[index];
      if (!chunk) break;
      const offset = index * VAULT_CRYPTO_CHUNK_BYTES;
      parts.push(chunk.slice(Math.max(0, start - offset), stop - offset));
    }
    return { blob: new Blob(parts), start };
  }

  /** Stops downloading and fails every reader still waiting. */
  close(): void {
    this.operation.abort();
  }

  private async waitFor(index: number, signal?: AbortSignal): Promise<void> {
    this.operation.signal.throwIfAborted();
    signal?.throwIfAborted();
    const waiter = this.waiting.get(index) ?? {
      readers: 0,
      ready: Promise.withResolvers<void>(),
    };
    waiter.readers += 1;
    // Map order is recency: the newest position a player asked for comes first.
    this.waiting.delete(index);
    this.waiting.set(index, waiter);
    this.redirect();
    let leave: (() => void) | undefined;
    try {
      await Promise.race([
        waiter.ready.promise,
        ...(signal
          ? [
              new Promise<never>((_resolve, reject) => {
                leave = () => reject(abortReason(signal));
                signal.addEventListener("abort", leave, { once: true });
              }),
            ]
          : []),
      ]);
    } finally {
      if (leave) signal?.removeEventListener("abort", leave);
      waiter.readers -= 1;
      if (waiter.readers === 0 && this.waiting.get(index) === waiter) {
        this.waiting.delete(index);
        this.redirect();
      }
    }
  }

  /**
   * Ends the current request when it is fetching bytes nobody waits for while
   * a reader waits for others. A chunk someone waits for always completes, so
   * readers at two positions cannot keep canceling one another.
   */
  private redirect(): void {
    const run = this.run;
    const wanted = this.wantedChunks();
    if (!run || wanted.length === 0 || wanted.includes(run.next)) return;
    const arrivesNext = run.next + 1 < run.end && wanted.includes(run.next + 1);
    if (!arrivesNext) run.controller.abort();
  }

  /** Chunks readers wait for that still have to be fetched, newest last. */
  private wantedChunks(): number[] {
    return [...this.waiting.keys()].filter(
      (index) => !this.decrypting.has(index),
    );
  }

  private nextMissing(): number {
    const wanted = this.wantedChunks().at(-1);
    if (wanted !== undefined) return wanted;
    const ahead = this.chunks.indexOf(undefined, this.position);
    return ahead === -1 ? this.chunks.indexOf(undefined) : ahead;
  }

  private async load(): Promise<Blob> {
    const { client, plan, manifest } = this.source;
    const session = client.startDecryption(plan, { anyOrder: true });
    session.catch(() => undefined);
    try {
      while (this.missing > 0) {
        this.operation.signal.throwIfAborted();
        const first = this.nextMissing();
        let end = first + 1;
        while (end < this.chunks.length && !this.chunks[end]) end += 1;
        // One request at a time gives the wanted chunk the whole connection.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await this.loadRun(session, first, end);
      }
      await client.finalizeDecryption((await session).sessionId);
      return new Blob(this.chunks as Blob[], {
        type: manifest.mimeType ?? "application/octet-stream",
      });
    } catch (error) {
      const opened = await session.catch(() => null);
      if (opened) {
        await client.abortDecryption(opened.sessionId).catch(() => undefined);
      }
      for (const waiter of this.waiting.values()) {
        waiter.ready.promise.catch(() => undefined);
        waiter.ready.reject(error);
      }
      this.waiting.clear();
      // A later read must fail as well instead of waiting for nothing.
      this.operation.abort(error);
      throw error;
    }
  }

  private async loadRun(
    session: Promise<{ sessionId: string }>,
    first: number,
    end: number,
  ): Promise<void> {
    const { client, plan } = this.source;
    const run: Run = { next: first, end, controller: new AbortController() };
    const signal = AbortSignal.any([
      run.controller.signal,
      this.operation.signal,
    ]);
    const network = new ResumableDownload(
      plan,
      end === plan.chunkCount
        ? plan.ciphertextLength
        : end * CIPHERTEXT_CHUNK_BYTES,
      signal,
      undefined,
      {
        start: first * CIPHERTEXT_CHUNK_BYTES,
        renewPlan: this.source.renewPlan,
      },
    );
    const chunks = new ChunkPipeline<void>(
      end - first,
      async (offset) => {
        const index = first + offset;
        run.next = index;
        if (offset > 0) this.redirect();
        const bytes = await network.readChunk(
          ciphertextChunkLength(plan.ciphertextLength, plan.chunkCount, index),
        );
        return bytes.buffer;
      },
      // A chunk is submitted once per session, so one that was submitted is
      // always kept, even when its run has been redirected in the meantime.
      async (offset, ciphertext) => {
        const index = first + offset;
        this.decrypting.add(index);
        const { sessionId } = await session;
        const { plaintext } = await client
          .decryptChunk(sessionId, index, ciphertext)
          .catch((error: unknown) => {
            // The worker ends the session, so nothing later can succeed.
            this.operation.abort(error);
            throw error;
          });
        this.chunks[index] = new Blob([plaintext]);
        this.decrypting.delete(index);
        new Uint8Array(plaintext).fill(0);
        this.missing -= 1;
        const waiter = this.waiting.get(index);
        this.waiting.delete(index);
        waiter?.ready.resolve();
      },
      () => undefined,
    );
    this.run = run;
    let failure: unknown;
    try {
      for (let index = first; index < end; index += 1) await chunks.take();
      await network.finish();
    } catch (error) {
      failure = error;
    } finally {
      this.run = null;
      await network.cancel();
      await chunks.close();
    }
    this.operation.signal.throwIfAborted();
    if (failure && !run.controller.signal.aborted) throw failure;
  }
}
