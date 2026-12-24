import { ExactStreamReader } from "@/features/vault/buffered-bytes";
import type { VaultDownloadPlan } from "@/features/vault/protocol";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";

export const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
export const MAX_DOWNLOAD_RECOVERIES = 3;

/** Requests a fresh download plan for the same file, rechecking access. */
export type RenewDownloadPlan = (
  nodeId: string,
  signal: AbortSignal,
) => Promise<VaultDownloadPlan>;

class RecoverableDownloadError extends Error {}

/** An address this close to its end is renewed instead of used. */
const ADDRESS_MARGIN_MS = 10_000;

/** What a plan was last renewed to, for the next reader of the same file. */
const renewedPlans = new WeakMap<VaultDownloadPlan, VaultDownloadPlan>();
/** How far this device's clock is ahead of the one that signs addresses. */
let clockAheadMs = 0;

/**
 * Keeps completed chunks in the crypto session and retries only incomplete
 * reads. A storage address is valid for a short time and only matters when a
 * request starts, so each later request first gets a new one if needed.
 */
export class ResumableDownload {
  private reader: ExactStreamReader | null = null;
  private request: AbortController | null = null;
  private readonly start: number;
  private readonly renewPlan: RenewDownloadPlan;
  private offset: number;
  private recoveries = 0;
  private etag: string | null = null;
  private readonly operation = new AbortController();
  private readonly abortFromParent = () =>
    this.operation.abort(this.signal?.reason);

  constructor(
    private readonly plan: VaultDownloadPlan,
    private readonly endExclusive: number,
    private readonly signal?: AbortSignal,
    private readonly onBytes?: (bytes: number) => void,
    {
      start = 0,
      renewPlan = getVaultDownloadPlan,
    }: {
      /** Where to begin reading, on a chunk boundary. */
      start?: number;
      renewPlan?: RenewDownloadPlan;
    } = {},
  ) {
    this.start = start;
    this.offset = start;
    this.renewPlan = renewPlan;
    if (signal?.aborted) this.abortFromParent();
    else
      signal?.addEventListener("abort", this.abortFromParent, { once: true });
  }

  async open(): Promise<void> {
    await this.retry(async () => undefined);
  }

  async readChunk(length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.retry(async () => {
      if (!this.reader)
        throw new Error("The download response is unavailable.");
      const chunk = await this.reader.readExactly(length);
      if (!chunk) {
        throw new RecoverableDownloadError(
          "The encrypted download ended before all chunks arrived.",
        );
      }
      this.offset += length;
      return chunk;
    });
  }

  async finish(): Promise<void> {
    if (this.offset !== this.endExclusive || !this.reader) {
      throw new Error("The encrypted download is incomplete.");
    }
    try {
      if (!(await this.reader.isAtEnd())) {
        throw new Error(
          "The encrypted download contains unexpected trailing data.",
        );
      }
    } catch (error) {
      this.operation.signal.throwIfAborted();
      // Every byte in the signed ciphertext length is already present. A lost
      // EOF notification cannot invalidate those bytes; the caller still must
      // authenticate the final chunk and verify the complete Merkle root.
      if (!isRecoverable(error)) throw error;
    }
  }

  async cancel(reason?: unknown): Promise<void> {
    this.operation.abort(reason);
    this.signal?.removeEventListener("abort", this.abortFromParent);
    await this.closeResponse();
  }

  private async retry<T>(action: () => Promise<T>): Promise<T> {
    while (true) {
      this.operation.signal.throwIfAborted();
      try {
        if (!this.reader) {
          let currentPlan = renewedPlans.get(this.plan) ?? this.plan;
          if (this.recoveries > 0 || addressHasExpired(currentPlan)) {
            // Renewal rechecks current authorization without changing the
            // immutable content authenticated by the existing worker session.
            const renewal = new AbortController();
            const abort = () => renewal.abort(this.operation.signal.reason);
            this.operation.signal.addEventListener("abort", abort, {
              once: true,
            });
            try {
              currentPlan = await waitForProgress(
                () => this.renewPlan(this.plan.nodeId, renewal.signal),
                renewal.signal,
                () =>
                  renewal.abort(
                    new RecoverableDownloadError("The download stalled."),
                  ),
              );
            } finally {
              this.operation.signal.removeEventListener("abort", abort);
            }
            assertSameGeneration(this.plan, currentPlan);
            rememberRenewal(this.plan, currentPlan);
          }
          await this.openResponse(currentPlan, this.recoveries > 0);
        }
        return await action();
      } catch (error) {
        this.operation.signal.throwIfAborted();
        if (
          !isRecoverable(error) ||
          this.recoveries >= MAX_DOWNLOAD_RECOVERIES
        ) {
          throw error;
        }
        await this.closeResponse();
        this.recoveries += 1;
        await delay(
          Math.min(2_000, 200 * 2 ** (this.recoveries - 1)) *
            (0.75 + Math.random() * 0.5),
          this.operation.signal,
        );
      }
    }
  }

  private async openResponse(
    plan: VaultDownloadPlan,
    recovering = false,
  ): Promise<void> {
    if (!plan.downloadUrl) throw new Error("The download URL is unavailable.");
    this.operation.signal.throwIfAborted();
    const request = new AbortController();
    this.request = request;
    const abort = () => request.abort(this.operation.signal.reason);
    this.operation.signal.addEventListener("abort", abort, { once: true });
    const range =
      recovering ||
      this.start > 0 ||
      this.endExclusive < this.plan.ciphertextLength;
    let response: Response | null = null;
    try {
      response = await waitForProgress(
        () =>
          fetch(plan.downloadUrl as string, {
            signal: request.signal,
            cache: "no-store",
            ...(range
              ? {
                  headers: {
                    Range: `bytes=${this.offset}-${this.endExclusive - 1}`,
                  },
                }
              : {}),
          }),
        request.signal,
        () =>
          request.abort(new RecoverableDownloadError("The download stalled.")),
      );
      if (
        [401, 403, 408, 429].includes(response.status) ||
        response.status >= 500
      ) {
        throw new RecoverableDownloadError(
          `Encrypted download failed with status ${response.status}.`,
        );
      }
      if (!response.ok || !response.body) {
        throw new Error(
          `Encrypted download failed with status ${response.status}.`,
        );
      }
      if (range) {
        const expected = `bytes ${this.offset}-${this.endExclusive - 1}/${this.plan.ciphertextLength}`;
        if (
          response.status !== 206 ||
          response.headers.get("Content-Range") !== expected
        ) {
          throw new Error(
            "The encrypted download returned an invalid byte range.",
          );
        }
      } else if (response.status !== 200) {
        throw new Error(
          "The encrypted download returned an unexpected partial response.",
        );
      }
      const length = response.headers.get("Content-Length");
      if (
        length !== null &&
        Number(length) !== this.endExclusive - this.offset
      ) {
        throw new Error(
          "The encrypted download returned an invalid content length.",
        );
      }
      const etag = response.headers.get("ETag");
      if (this.etag !== null && etag !== this.etag) {
        throw new Error("The encrypted object changed during the download.");
      }
      this.etag = etag;
      const raw = response.body.getReader();
      // One watchdog per response. Only an outstanding network read has
      // a deadline: a full sink, archive lookahead or slow crypto is idle.
      let deadline = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const checkProgress = () => {
        timer = undefined;
        if (!deadline) return;
        const remaining = deadline - performance.now();
        if (remaining > 0) timer = setTimeout(checkProgress, remaining);
        else
          request.abort(new RecoverableDownloadError("The download stalled."));
      };
      const stop = () => {
        clearTimeout(timer);
        void raw.cancel(request.signal.reason).catch(() => undefined);
      };
      request.signal.addEventListener("abort", stop, { once: true });
      this.reader = new ExactStreamReader({
        read: async () => {
          request.signal.throwIfAborted();
          deadline = performance.now() + DOWNLOAD_STALL_TIMEOUT_MS;
          timer ??= setTimeout(checkProgress, DOWNLOAD_STALL_TIMEOUT_MS);
          try {
            while (true) {
              const result = await raw.read();
              request.signal.throwIfAborted();
              if (result.done) return result;
              if (result.value.byteLength === 0) continue;
              this.onBytes?.(result.value.byteLength);
              return result;
            }
          } catch (error) {
            request.signal.throwIfAborted();
            throw error;
          } finally {
            deadline = 0;
          }
        },
        cancel: async () => {
          this.operation.signal.removeEventListener("abort", abort);
          request.signal.removeEventListener("abort", stop);
          clearTimeout(timer);
          await raw.cancel().catch(() => undefined);
        },
      });
    } catch (error) {
      this.operation.signal.removeEventListener("abort", abort);
      request.abort(error);
      await response?.body?.cancel(error).catch(() => undefined);
      throw error;
    }
  }

  private async closeResponse(): Promise<void> {
    this.request?.abort();
    this.request = null;
    const reader = this.reader;
    this.reader = null;
    await reader?.cancel();
  }
}

/** When storage signed a plan's address and how long it accepts it. */
function addressLifetime(
  plan: VaultDownloadPlan,
): { signedAt: number; milliseconds: number } | null {
  if (!plan.downloadUrl || !URL.canParse(plan.downloadUrl)) return null;
  const { searchParams } = new URL(plan.downloadUrl);
  const date = searchParams
    .get("X-Amz-Date")
    ?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  const milliseconds = Number(searchParams.get("X-Amz-Expires")) * 1_000;
  if (!date || !(milliseconds > 0)) return null;
  const [year, month, ...rest] = date.slice(1).map(Number);
  return { signedAt: Date.UTC(year, month - 1, ...rest), milliseconds };
}

function addressHasExpired(plan: VaultDownloadPlan): boolean {
  const lifetime = addressLifetime(plan);
  return (
    lifetime !== null &&
    Date.now() - clockAheadMs >
      lifetime.signedAt + lifetime.milliseconds - ADDRESS_MARGIN_MS
  );
}

function rememberRenewal(
  original: VaultDownloadPlan,
  renewed: VaultDownloadPlan,
): void {
  renewedPlans.set(original, renewed);
  // It was signed a moment ago, which shows how far the two clocks differ. A
  // wrong clock here would otherwise ask for every address twice.
  const lifetime = addressLifetime(renewed);
  if (lifetime) clockAheadMs = Date.now() - lifetime.signedAt;
}

function assertSameGeneration(
  original: VaultDownloadPlan,
  renewed: VaultDownloadPlan,
): void {
  const fields = [
    "nodeId",
    "entryType",
    "generationNumber",
    "generationId",
    "ciphertextLength",
    "cryptoChunkBytes",
    "chunkCount",
    "ciphertextMerkleRoot",
  ] as const;
  if (fields.some((field) => original[field] !== renewed[field])) {
    throw new Error(
      "The encrypted file generation changed during the download.",
    );
  }
}

function isRecoverable(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    error instanceof RecoverableDownloadError ||
    (error instanceof Error &&
      "status" in error &&
      typeof error.status === "number" &&
      (error.status === 408 || error.status === 429 || error.status >= 500))
  );
}

async function waitForProgress<T>(
  action: () => Promise<T>,
  signal: AbortSignal,
  onStall?: () => void,
): Promise<T> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      action(),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => {
          const error = new RecoverableDownloadError("The download stalled.");
          reject(error);
          onStall?.();
        }, DOWNLOAD_STALL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}
