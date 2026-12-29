/** The signal's own abort reason, or an `AbortError` carrying `message`. */
export function abortReason(
  signal: AbortSignal | undefined,
  message = "The operation was aborted.",
): unknown {
  return signal?.reason ?? new DOMException(message, "AbortError");
}

export function throwIfAborted(
  signal: AbortSignal | undefined,
  message?: string,
): void {
  if (signal?.aborted) throw abortReason(signal, message);
}

export function isAbortError(value: unknown): boolean {
  return value instanceof DOMException && value.name === "AbortError";
}

/** Resolves after a while, or rejects with the signal's reason if that aborts. */
export function abortableDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
