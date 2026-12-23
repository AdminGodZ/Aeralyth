import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeInlineEncryption } from "@/features/vault/fake-inline-encryption";

import { createFetchBackedXhr } from "@/features/vault/fake-storage-xhr";
import {
  type VaultCryptoClient,
  VaultWorkerError,
} from "@/features/vault/vault-client";
import type { VaultEncryptionInput } from "@/features/vault/vault-messages";
import type { InlineUploadEntry } from "@/features/vault/vault-wire";

const vaultApi = vi.hoisted(() => ({
  abortVaultUpload: vi.fn(),
  getVaultContentUrl: vi.fn(),
  initVaultUpload: vi.fn(),
  publishVaultFoldersBatch: vi.fn(),
  publishVaultInlineUploads: vi.fn(),
  publishVaultUpload: vi.fn(),
}));

vi.mock("@/features/vault/vault-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/vault/vault-api")>()),
  ...vaultApi,
}));

import {
  uploadEncryptedSelections,
  VAULT_INLINE_FILE_MAX_BYTES,
  VAULT_INLINE_LARGE_FILE_MAX_BYTES,
} from "@/features/vault/encrypted-upload";
import { encryptedLength, padmeLength } from "@/features/vault/protocol";
import { VaultApiError } from "@/features/vault/vault-api";
import { VAULT_INLINE_UPLOAD_MAX_BYTES } from "@/features/vault/vault-wire";

const CIPHERTEXT_LENGTH = 24;
const MEBIBYTE = 1024 * 1024;

function paddedCiphertextLength(plaintextBytes: number) {
  return encryptedLength(padmeLength(plaintextBytes)).ciphertextBytes;
}

function publishedFor(entry: InlineUploadEntry) {
  const name = new TextDecoder().decode(entry.record.bootstrapCbor);
  return {
    published: {
      nodeId: `node-${name}`,
      generationNumber: 1,
      generationId: `generation-${name}`,
      recordVersion: 1,
      recordHash: `hash-${name}`,
      shareSyncRequired: false,
    },
  };
}

describe("inline small-file uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("XMLHttpRequest", createFetchBackedXhr().XMLHttpRequest);
    vaultApi.abortVaultUpload.mockResolvedValue(undefined);
    vaultApi.publishVaultFoldersBatch.mockResolvedValue({ folders: [] });
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => ({
        results: uploads.map(publishedFor),
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes small files without init, storage or publish requests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const sent: Array<{ parentId: string | null; content: number[] }> = [];
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => {
        for (const upload of uploads) {
          sent.push({
            parentId: upload.parentId,
            content: Array.from(upload.content),
          });
        }
        return { results: uploads.map(publishedFor) };
      },
    );
    const onProgress = vi.fn();
    const completed: number[] = [];

    await runUpload({
      names: ["one.txt", "two.txt", "three.txt"],
      parentFolderId: "fil_parent",
      onProgress,
      onFileComplete: (index) => completed.push(index),
    });

    expect(sent).toHaveLength(3);
    expect(sent.every((upload) => upload.parentId === "fil_parent")).toBe(true);
    expect(sent[0].content).toEqual(Array(CIPHERTEXT_LENGTH).fill(7));
    expect(vaultApi.initVaultUpload).not.toHaveBeenCalled();
    expect(vaultApi.publishVaultUpload).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(completed.sort()).toEqual([0, 1, 2]);
    expect(onProgress).toHaveBeenLastCalledWith(9, 9, expect.any(Number), 3);
  });

  it("coalesces a folder of small files into a few batch requests", async () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
    let activeRequests = 0;
    let peakRequests = 0;
    const batchSizes: number[] = [];
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => {
        activeRequests += 1;
        peakRequests = Math.max(peakRequests, activeRequests);
        batchSizes.push(uploads.length);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeRequests -= 1;
        return { results: uploads.map(publishedFor) };
      },
    );

    await runUpload({
      names: Array.from({ length: 200 }, (_, index) => `file-${index}.txt`),
    });

    expect(batchSizes.reduce((total, size) => total + size, 0)).toBe(200);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(32);
    expect(batchSizes.length).toBeLessThan(40);
    expect(peakRequests).toBeLessThanOrEqual(3);
  });

  it("fails the upload and releases the node key when the server rejects a file", async () => {
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => ({
        results: uploads.map(() => ({
          failed: { status: 409, message: "node head changed" },
        })),
      }),
    );
    const client = createCryptoClient();
    const failed: number[] = [];

    await expect(
      runUpload({
        names: ["conflict.txt"],
        client,
        onFileError: (index) => failed.push(index),
      }),
    ).rejects.toThrow("node head changed");

    expect(failed).toEqual([0]);
    expect(client.abortEncryption).toHaveBeenCalledWith(
      "session-conflict.txt",
      "node-conflict.txt",
    );
  });

  it("asks for the parent key only when the worker does not hold it", async () => {
    const openNode = vi.fn(async () => undefined);
    await runUpload({
      names: ["held.txt"],
      parentFolderId: "fil_parent",
      openNode,
    });
    expect(openNode).not.toHaveBeenCalled();

    const client = createCryptoClient();
    const startEncryption = client.startEncryption.bind(client);
    client.startEncryption = vi.fn(async (input: VaultEncryptionInput) => {
      if (openNode.mock.calls.length === 0) {
        throw new VaultWorkerError(
          "The parent folder is locked.",
          "PARENT_KEY_REQUIRED",
        );
      }
      return startEncryption(input);
    });
    await runUpload({
      names: ["missing.txt"],
      parentFolderId: "fil_parent",
      client,
      openNode,
    });

    expect(openNode).toHaveBeenCalledOnce();
    expect(openNode).toHaveBeenCalledWith(
      "fil_parent",
      undefined,
      expect.any(AbortSignal),
    );
    expect(client.startEncryption).toHaveBeenCalledTimes(2);
    expect(vaultApi.publishVaultInlineUploads).toHaveBeenCalledTimes(2);
  });

  it("does not repeat an encryption that failed for another reason", async () => {
    const openNode = vi.fn(async () => undefined);
    const client = createCryptoClient();
    client.startEncryption = vi.fn(async () => {
      throw new VaultWorkerError("The vault is locked.", "VAULT_LOCKED");
    });

    await expect(
      runUpload({
        names: ["locked.txt"],
        parentFolderId: "fil_parent",
        client,
        openNode,
      }),
    ).rejects.toThrow("The vault is locked.");
    expect(openNode).not.toHaveBeenCalled();
    expect(client.startEncryption).toHaveBeenCalledOnce();
  });

  it("rejects a publication that names a different record", async () => {
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => ({
        results: uploads.map((upload) => ({
          published: {
            ...publishedFor(upload).published,
            nodeId: "node-other",
          },
        })),
      }),
    );

    await expect(runUpload({ names: ["swapped.txt"] })).rejects.toThrow(
      "The encrypted upload publication response is invalid.",
    );
  });

  it("re-encrypts through the client-driven path on an API without inline uploads", async () => {
    vaultApi.publishVaultInlineUploads.mockRejectedValue(
      new VaultApiError("not found", 404),
    );
    vaultApi.initVaultUpload.mockImplementation(
      async (_csrfToken: string, payload: { nodeId: string }) => ({
        uploadId: `upload-${payload.nodeId}`,
        nodeId: payload.nodeId,
        mode: "single",
        partSizeBytes: null,
        contentUrl: {
          url: `https://storage.invalid/${payload.nodeId}`,
          contentLength: CIPHERTEXT_LENGTH,
        },
      }),
    );
    vaultApi.publishVaultUpload.mockResolvedValue({
      nodeId: "node",
      generationNumber: 1,
      generationId: "generation",
      recordVersion: 1,
      recordHash: "hash",
      shareSyncRequired: false,
    });
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createCryptoClient();

    await runUpload({ names: ["a.txt", "b.txt", "c.txt", "d.txt"], client });

    // Only the first batch probes the route; later files skip the inline lane.
    expect(vaultApi.publishVaultInlineUploads).toHaveBeenCalledTimes(1);
    expect(vaultApi.publishVaultUpload).toHaveBeenCalledTimes(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // The abandoned inline attempts released their node keys.
    expect(client.abortEncryption).toHaveBeenCalled();
  });

  it("falls back without holding more pending uploads than the API keeps per owner", async () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
    vaultApi.publishVaultInlineUploads.mockRejectedValue(
      new VaultApiError("not found", 404),
    );
    // An upload is pending on the server from its init until its publication.
    let pendingUploads = 0;
    let peakPendingUploads = 0;
    vaultApi.initVaultUpload.mockImplementation(
      async (_csrfToken: string, payload: { nodeId: string }) => {
        pendingUploads += 1;
        peakPendingUploads = Math.max(peakPendingUploads, pendingUploads);
        return {
          uploadId: `upload-${payload.nodeId}`,
          nodeId: payload.nodeId,
          mode: "single",
          partSizeBytes: null,
          contentUrl: {
            url: `https://storage.invalid/${payload.nodeId}`,
            contentLength: CIPHERTEXT_LENGTH,
          },
        };
      },
    );
    vaultApi.publishVaultUpload.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      pendingUploads -= 1;
      return {
        nodeId: "node",
        generationNumber: 1,
        generationId: "generation",
        recordVersion: 1,
        recordHash: "hash",
        shareSyncRequired: false,
      };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 200 })),
    );

    await runUpload({
      names: Array.from({ length: 60 }, (_, index) => `file-${index}.txt`),
    });

    expect(vaultApi.publishVaultUpload).toHaveBeenCalledTimes(60);
    // Two uploads side by side still fit the twenty the API allows.
    expect(peakPendingUploads).toBe(8);
  });

  it("leaves pending uploads to inline files while both lanes are busy", async () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
    const directBytes = VAULT_INLINE_LARGE_FILE_MAX_BYTES + 1;
    let releaseInline: () => void = () => undefined;
    const inlineAnswer = new Promise<void>((resolve) => {
      releaseInline = resolve;
    });
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (_csrfToken: string, uploads: InlineUploadEntry[]) => {
        await inlineAnswer;
        return { results: uploads.map(publishedFor) };
      },
    );
    const running = runSizedUpload([
      ["note.txt", 10],
      ...Array.from({ length: 12 }, (_, index): [string, number] => [
        `photo-${index}.jpg`,
        directBytes,
      ]),
    ]);
    // Hold every storage plan open, so the files in flight can be counted.
    const plans = vaultApi.initVaultUpload.getMockImplementation();
    let releasePlans: () => void = () => undefined;
    const plansHeld = new Promise<void>((resolve) => {
      releasePlans = resolve;
    });
    vaultApi.initVaultUpload.mockImplementation(async (...values) => {
      await plansHeld;
      return plans?.(...values);
    });

    await vi.waitFor(() =>
      expect(vaultApi.initVaultUpload).toHaveBeenCalledTimes(4),
    );
    releaseInline();
    await vi.waitFor(() =>
      expect(vaultApi.initVaultUpload).toHaveBeenCalledTimes(8),
    );
    releasePlans();
    expect((await running).storagePuts).toBe(12);
  });

  it("sends the largest inline files within the wire limit", () => {
    // Padding and one chunk tag never push either size over the limit, and
    // the larger one still encrypts as a single chunk.
    expect(paddedCiphertextLength(VAULT_INLINE_FILE_MAX_BYTES)).toBe(
      VAULT_INLINE_FILE_MAX_BYTES + 16,
    );
    expect(paddedCiphertextLength(VAULT_INLINE_LARGE_FILE_MAX_BYTES)).toBe(
      VAULT_INLINE_LARGE_FILE_MAX_BYTES + 16,
    );
    expect(VAULT_INLINE_LARGE_FILE_MAX_BYTES + 16).toBeLessThanOrEqual(
      VAULT_INLINE_UPLOAD_MAX_BYTES,
    );
    expect(encryptedLength(VAULT_INLINE_LARGE_FILE_MAX_BYTES).chunkCount).toBe(
      1,
    );
  });

  it("sends a photo or two inline and larger files directly", async () => {
    const { names, storagePuts } = await runSizedUpload([
      ["photo.jpg", 3 * MEBIBYTE],
      ["chunk.bin", VAULT_INLINE_LARGE_FILE_MAX_BYTES + 1],
      ["note.txt", 10],
    ]);

    expect(names.sort()).toEqual(["note.txt", "photo.jpg"]);
    expect(storagePuts).toBe(1);
  });

  it("sends larger files directly once a selection holds many of them", async () => {
    const { names, storagePuts } = await runSizedUpload([
      ["one.jpg", 3 * MEBIBYTE],
      ["two.jpg", 3 * MEBIBYTE],
      ["three.jpg", 3 * MEBIBYTE],
      ["small.bin", VAULT_INLINE_FILE_MAX_BYTES],
    ]);

    expect(names).toEqual(["small.bin"]);
    expect(storagePuts).toBe(3);
  });

  it("counts a file once when it moves to the client-driven path", async () => {
    vaultApi.publishVaultInlineUploads.mockImplementation(
      async (
        _csrfToken: string,
        _uploads: InlineUploadEntry[],
        _signal: AbortSignal,
        onSent?: (sentBytes: number) => void,
      ) => {
        onSent?.(2 * MEBIBYTE);
        throw new VaultApiError("control body deadline exceeded", 408);
      },
    );
    const progress: number[] = [];
    const { storagePuts } = await runSizedUpload(
      [["photo.jpg", 3 * MEBIBYTE]],
      (processedBytes) => progress.push(processedBytes),
    );

    expect(storagePuts).toBe(1);
    expect(progress[0]).toBeGreaterThan(MEBIBYTE);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(3 * MEBIBYTE);
  });
});

/** Uploads files of the given sizes; `names` are the ones sent inline. */
async function runSizedUpload(
  files: Array<[name: string, bytes: number]>,
  onProgress: (processedBytes: number) => void = () => undefined,
) {
  vaultApi.initVaultUpload.mockImplementation(
    async (
      _csrfToken: string,
      payload: { nodeId: string; ciphertextLength: number },
    ) => ({
      uploadId: payload.nodeId,
      nodeId: payload.nodeId,
      mode: "single",
      partSizeBytes: null,
      contentUrl: {
        url: `https://storage.invalid/${payload.nodeId}`,
        contentLength: payload.ciphertextLength,
      },
    }),
  );
  vaultApi.publishVaultUpload.mockImplementation(
    async (_csrfToken: string, uploadId: string) => ({
      nodeId: uploadId,
      generationNumber: 1,
      generationId: uploadId.replace("node-", "generation-"),
      recordVersion: 1,
      recordHash: "hash",
      shareSyncRequired: false,
    }),
  );
  const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await uploadEncryptedSelections({
    selections: files.map(([name, bytes]) => ({
      file: new File([new Uint8Array(bytes)], name),
      relativePath: name,
    })),
    parentFolderId: null,
    csrfToken: "csrf",
    client: createCryptoClient(paddedCiphertextLength),
    signal: new AbortController().signal,
    onProgress,
    onFileStart: () => undefined,
    onFileComplete: () => undefined,
  });
  const inline: InlineUploadEntry[] =
    vaultApi.publishVaultInlineUploads.mock.calls.flatMap(
      ([, uploads]) => uploads,
    );
  return {
    names: inline.map(({ record }) =>
      new TextDecoder().decode(record.bootstrapCbor),
    ),
    storagePuts: fetchMock.mock.calls.length,
  };
}

function runUpload({
  names,
  parentFolderId = null,
  client = createCryptoClient(),
  openNode,
  onProgress = () => undefined,
  onFileComplete = () => undefined,
  onFileError,
}: {
  names: string[];
  parentFolderId?: string | null;
  client?: VaultCryptoClient;
  openNode?: Parameters<typeof uploadEncryptedSelections>[0]["openNode"];
  onProgress?: (...values: number[]) => void;
  onFileComplete?: (index: number) => void;
  onFileError?: (index: number) => void;
}) {
  return uploadEncryptedSelections({
    selections: names.map((name) => ({
      file: new File([Uint8Array.of(1, 2, 3)], name),
      relativePath: name,
    })),
    parentFolderId,
    csrfToken: "csrf",
    client,
    openNode,
    signal: new AbortController().signal,
    onProgress,
    onFileStart: () => undefined,
    onFileComplete,
    onFileError,
  });
}

function createCryptoClient(
  ciphertextLength: (plaintextBytes: number) => number = () =>
    CIPHERTEXT_LENGTH,
): VaultCryptoClient {
  const lengths = new Map<string, number>();
  return {
    encryptInline: fakeInlineEncryption,
    async startEncryption(input: VaultEncryptionInput) {
      const length = ciphertextLength(input.plaintextBytes);
      lengths.set(`session-${input.name}`, length);
      return {
        sessionId: `session-${input.name}`,
        nodeId: `node-${input.name}`,
        generationNumber: 1,
        generationId: `generation-${input.name}`,
        recordVersion: 1,
        paddedBytes: length,
        ciphertextLength: length,
        chunkCount: 1,
      };
    },
    async encryptChunk(sessionId: string) {
      const length = lengths.get(sessionId) ?? CIPHERTEXT_LENGTH;
      return {
        ciphertext: new Uint8Array(length).fill(7).buffer,
        ciphertextBytes: length,
      };
    },
    async finalizeEncryption(sessionId: string) {
      const name = sessionId.replace("session-", "");
      return {
        nodeId: `node-${name}`,
        generationNumber: 1,
        generationId: `generation-${name}`,
        recordVersion: 1,
        ciphertextLength: lengths.get(sessionId) ?? CIPHERTEXT_LENGTH,
        chunkCount: 1,
        record: {
          // The test server reads the file name back out of the record.
          bootstrapCbor: new TextEncoder().encode(name),
          bootstrapSignature: new Uint8Array(64),
          encryptedManifest: new Uint8Array(16),
          wrappers: [],
        },
      };
    },
    abortEncryption: vi.fn(async () => undefined),
  } as unknown as VaultCryptoClient;
}
