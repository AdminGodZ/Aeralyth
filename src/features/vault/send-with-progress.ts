import { abortReason } from "@/lib/abort";

const ABORT_MESSAGE = "Upload canceled";

/**
 * A same-origin POST that reports how much of its body has left. It resolves
 * to a `Response` and rejects like `fetch`: a `TypeError` when the server could
 * not be reached, and the abort reason once `signal` aborts.
 */
export function sendWithProgress({
  url,
  headers,
  body,
  signal,
  onSent,
}: {
  url: string;
  headers: Record<string, string>;
  body: ArrayBuffer;
  signal?: AbortSignal;
  onSent(sentBytes: number): void;
}): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal, ABORT_MESSAGE));
      return;
    }
    const request = new XMLHttpRequest();
    const abortRequest = () => request.abort();
    const cleanup = () => signal?.removeEventListener("abort", abortRequest);
    request.open("POST", url);
    for (const [name, value] of Object.entries(headers)) {
      request.setRequestHeader(name, value);
    }
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onSent(event.loaded);
    });
    request.addEventListener("load", () => {
      cleanup();
      const retryAfter = request.getResponseHeader("Retry-After");
      resolve(
        new Response(request.status === 204 ? null : request.responseText, {
          status: request.status,
          headers: retryAfter ? { "Retry-After": retryAfter } : {},
        }),
      );
    });
    request.addEventListener("error", () => {
      cleanup();
      reject(new TypeError("The server could not be reached."));
    });
    request.addEventListener("abort", () => {
      cleanup();
      reject(
        signal?.aborted
          ? abortReason(signal, ABORT_MESSAGE)
          : new DOMException(ABORT_MESSAGE, "AbortError"),
      );
    });
    signal?.addEventListener("abort", abortRequest, { once: true });
    request.send(body);
  });
}
