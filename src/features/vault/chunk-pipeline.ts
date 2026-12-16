import { detectedCryptoConcurrency } from "@/features/vault/bounded-async";

// Serial reads preserve the stream offset and worker nonce order. WebCrypto
// may finish out of order. The consumer takes results in submission order and
// only replenishes the window when the sink can accept more work.
export class ChunkPipeline<T> {
  private readonly pending: Promise<T>[] = [];
  private reading = Promise.resolve();
  private next = 0;
  private closed = false;

  constructor(
    private readonly count: number,
    private readonly read: (index: number) => Promise<ArrayBuffer>,
    private readonly transform: (
      index: number,
      bytes: ArrayBuffer,
    ) => Promise<T>,
    private readonly discard: (result: T) => void,
    private readonly width = detectedCryptoConcurrency(3),
  ) {}

  take(): Promise<T> {
    while (this.next < this.count && this.pending.length < this.width) {
      const index = this.next++;
      const started = this.reading.then(async () => {
        if (this.closed) throw new DOMException("Closed", "AbortError");
        const bytes = await this.read(index);
        try {
          if (this.closed) throw new DOMException("Closed", "AbortError");
          return { result: this.transform(index, bytes) };
        } catch (error) {
          if (bytes.byteLength) new Uint8Array(bytes).fill(0);
          throw error;
        }
      });
      this.reading = started.then(() => undefined);
      void this.reading.catch(() => undefined);
      const result = started.then(({ result }) => result);
      void result.catch(() => undefined);
      this.pending.push(result);
    }
    const next = this.pending.shift();
    if (!next) throw new Error("Missing transfer chunk.");
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      this.pending
        .splice(0)
        .map((result) => result.then(this.discard, () => undefined)),
    );
  }
}
