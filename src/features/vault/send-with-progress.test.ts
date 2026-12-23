import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createFakeXhr,
  type FakeStorageRequest,
} from "@/features/vault/fake-storage-xhr";
import {
  publishVaultInlineUploads,
  VaultApiError,
} from "@/features/vault/vault-api";
import { VAULT_PUBLICATION_CONTENT_TYPE } from "@/features/vault/vault-wire";

const upload = {
  parentId: null,
  chunkCount: 1,
  record: {
    bootstrapCbor: Uint8Array.of(1),
    bootstrapSignature: new Uint8Array(64),
    encryptedManifest: new Uint8Array(16),
    wrappers: [],
  },
  content: new Uint8Array(32),
};

function send(
  onSend: (request: FakeStorageRequest, index: number) => void,
  signal = new AbortController().signal,
) {
  let count = 0;
  const xhr = createFakeXhr((request) => onSend(request, count++));
  vi.stubGlobal("XMLHttpRequest", xhr.XMLHttpRequest);
  const onSent = vi.fn();
  return {
    onSent,
    requests: xhr.requests,
    result: publishVaultInlineUploads("csrf", [upload], signal, onSent),
  };
}

describe("inline uploads with progress", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports the bytes as they leave and returns the decoded response", async () => {
    const { result, requests, onSent } = send((request) => {
      request.progress(20);
      request.respond(200, { body: '{"results":[{"published":{}}]}' });
    });

    await expect(result).resolves.toEqual({ results: [{ published: {} }] });
    expect(onSent).toHaveBeenCalledExactlyOnceWith(20);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/api/vault/uploads/inline",
      requestHeaders: {
        "Content-Type": VAULT_PUBLICATION_CONTENT_TYPE,
        "X-CSRF-Token": "csrf",
      },
    });
  });

  it("rejects a refusal like any other vault request", async () => {
    const { result, requests } = send((request) =>
      request.respond(429, {
        body: "vault mutation capacity is full",
        headers: { "Retry-After": "0" },
      }),
    );

    await expect(result).rejects.toMatchObject({
      message: "vault mutation capacity is full",
      status: 429,
      retryAfter: "0",
    });
    await expect(result).rejects.toBeInstanceOf(VaultApiError);
    expect(requests.length).toBeGreaterThan(0);
  });

  it("repeats a request the network dropped", async () => {
    const { result, requests } = send((request, index) =>
      index === 0
        ? request.fail()
        : request.respond(200, { body: '{"results":[]}' }),
    );

    await expect(result).resolves.toEqual({ results: [] });
    expect(requests).toHaveLength(2);
  });

  it("stops the request when the upload is cancelled", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Upload canceled", "AbortError");
    const { result, requests } = send(
      () => controller.abort(reason),
      controller.signal,
    );

    await expect(result).rejects.toBe(reason);
    expect(requests[0].aborted).toBe(true);
    expect(requests).toHaveLength(1);
  });
});
