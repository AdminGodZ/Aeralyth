export class SessionOperationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  private readonly active = new Map<string, Set<Promise<void>>>();

  // Reserve indices in message order. Chunk operations do their validation
  // and nonce reservation synchronously, before the first WebCrypto await.
  async runChunk<Result>(
    sessionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const started = await this.enqueue(sessionId, async () => {
      const active = this.active.get(sessionId) ?? new Set<Promise<void>>();
      if (active.size >= 3) await Promise.race(active);
      const result = operation();
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      active.add(settled);
      this.active.set(sessionId, active);
      void settled.then(() => {
        active.delete(settled);
        if (!active.size) this.active.delete(sessionId);
      });
      return { result };
    });
    return started.result;
  }

  run<Result>(
    sessionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    return this.enqueue(sessionId, async () => {
      const active = this.active.get(sessionId);
      if (active) await Promise.all(active);
      return operation();
    });
  }

  private enqueue<Result>(
    sessionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const previous = this.tails.get(sessionId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(sessionId, tail);
    void tail.then(() => {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId);
    });
    return result;
  }
}
