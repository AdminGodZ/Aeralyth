import { beforeEach, describe, expect, it, vi } from "vitest";

import type { VaultShareSyncJob } from "@/features/vault/vault-api";
import {
  type VaultCryptoClient,
  VaultWorkerError,
} from "@/features/vault/vault-client";

const api = vi.hoisted(() => ({
  getActiveShareContexts: vi.fn(),
  getShareSyncJobs: vi.fn(),
  getUnboundShareKeys: vi.fn(),
  getVaultDownloadPlan: vi.fn(),
  publishBoundShareKey: vi.fn(),
  publishShareDirectory: vi.fn(),
}));

vi.mock("@/features/vault/vault-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/vault/vault-api")>()),
  ...api,
}));

import {
  beginShareDirectorySyncBatch,
  cancelShareDirectorySyncForLock,
  enqueueShareDirectorySync,
  finishShareDirectorySyncBatch,
} from "@/features/vault/share-directory-sync";
import {
  rememberEndedShare,
  rememberShareEpoch,
} from "@/features/vault/share-epoch-memory";

const contexts = [
  {
    shareId: "shr_example",
    epoch: 1,
    rootNodeId: "shared-folder",
    wrapperId: "wrapper",
    ciphertext: "ciphertext",
  },
];

const ownerKey = {
  wrapperId: Uint8Array.of(1),
  ciphertext: Uint8Array.of(2),
};
const parents: Record<string, string | null> = {
  "file-one": "inner-folder",
  "inner-folder": "shared-folder",
  "shared-folder": null,
};

function unboundKey(shareId: string) {
  return {
    ...contexts[0],
    shareId,
    rootPlan: { nodeId: "shared-folder" },
    rootWrapper: "root-wrapper",
  };
}

function missing(code: string, nodeId: string): VaultWorkerError {
  return new VaultWorkerError(`Open this item first:${nodeId}`, code);
}

function job(nodeId: string): VaultShareSyncJob {
  return {
    nodeId,
    contextCacheKey: "parent-folder",
    entryType: "file",
    generationNumber: 1,
    generationId: "generation",
    recordVersion: 1,
    recordHash: "record",
  };
}

function client() {
  return {
    createShareDirectory: vi.fn(async () => ({
      directoryCbor: new Uint8Array(),
      directorySignature: new Uint8Array(),
      wrappers: [],
    })),
    clearShareContextCache: vi.fn(async () => undefined),
    bindShareKey: vi.fn(async () => ownerKey),
    openPlan: vi.fn(async (plan: { nodeId: string }) => ({
      manifest: { parentId: parents[plan.nodeId] ?? null },
    })),
  } as unknown as VaultCryptoClient;
}

describe("batch-scoped share-directory sync", () => {
  beforeEach(() => {
    cancelShareDirectorySyncForLock();
    vi.clearAllMocks();
    api.getActiveShareContexts.mockResolvedValue(contexts);
    api.publishShareDirectory.mockResolvedValue(undefined);
    api.publishBoundShareKey.mockResolvedValue(undefined);
    api.getVaultDownloadPlan.mockImplementation(async (nodeId: string) => ({
      nodeId,
      share: null,
    }));
  });

  it("fetches sibling contexts once and reuses one worker cache key", async () => {
    const cryptoClient = client();
    const batchId = beginShareDirectorySyncBatch();

    await enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      batchId,
      job: job("file-one"),
    });
    await enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      batchId,
      job: job("file-two"),
    });
    await finishShareDirectorySyncBatch({ batchId, client: cryptoClient });

    expect(api.getActiveShareContexts).toHaveBeenCalledOnce();
    expect(cryptoClient.createShareDirectory).toHaveBeenCalledTimes(2);
    const inputs = vi.mocked(cryptoClient.createShareDirectory).mock.calls;
    expect(inputs[0]?.[0].shareContextCacheKey).toBe(
      `${batchId}:parent-folder`,
    );
    expect(inputs[1]?.[0].shareContextCacheKey).toBe(
      `${batchId}:parent-folder`,
    );
    expect(cryptoClient.clearShareContextCache).toHaveBeenCalledOnce();
  });

  it("invalidates fetched and decrypted contexts after a fence error", async () => {
    const cryptoClient = client();
    const batchId = beginShareDirectorySyncBatch();
    api.publishShareDirectory
      .mockRejectedValueOnce(new Error("active shares changed"))
      .mockResolvedValueOnce(undefined);

    await enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      batchId,
      job: job("file-one"),
    });
    await enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      batchId,
      job: job("file-two"),
    });
    await finishShareDirectorySyncBatch({ batchId, client: cryptoClient });

    expect(api.getActiveShareContexts).toHaveBeenCalledTimes(2);
    expect(cryptoClient.clearShareContextCache).toHaveBeenCalledTimes(2);
  });

  it("cancels an in-flight directory build before it can publish after lock", async () => {
    const cryptoClient = client();
    const batchId = beginShareDirectorySyncBatch();
    let resolveDirectory: (() => void) | undefined;
    vi.mocked(cryptoClient.createShareDirectory).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDirectory = () =>
            resolve({
              directoryCbor: new Uint8Array(),
              directorySignature: new Uint8Array(),
              wrappers: [],
            });
        }),
    );

    const pending = enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      batchId,
      job: job("file-one"),
    });
    await vi.waitFor(() => {
      expect(cryptoClient.createShareDirectory).toHaveBeenCalledOnce();
    });

    cancelShareDirectorySyncForLock();
    resolveDirectory?.();
    await pending;
    await finishShareDirectorySyncBatch({ batchId, client: cryptoClient });

    expect(api.publishShareDirectory).not.toHaveBeenCalled();
    expect(cryptoClient.clearShareContextCache).toHaveBeenCalled();
  });
});

describe("what a share-directory sync needs first", () => {
  beforeEach(() => {
    cancelShareDirectorySyncForLock();
    vi.clearAllMocks();
    api.getActiveShareContexts.mockResolvedValue(contexts);
    api.publishShareDirectory.mockResolvedValue(undefined);
    api.publishBoundShareKey.mockResolvedValue(undefined);
    api.getVaultDownloadPlan.mockImplementation(async (nodeId: string) => ({
      nodeId,
      share: null,
    }));
  });

  const sync = (cryptoClient: VaultCryptoClient, nodeId?: string) =>
    enqueueShareDirectorySync({
      csrfToken: "csrf",
      client: cryptoClient,
      ...(nodeId && { job: job(nodeId) }),
    });
  const openedNodes = (cryptoClient: VaultCryptoClient) =>
    vi
      .mocked(cryptoClient.openPlan)
      .mock.calls.map(([plan]) => (plan as { nodeId: string }).nodeId);

  it("opens the folders between an item and the shared one", async () => {
    const cryptoClient = client();
    vi.mocked(cryptoClient.createShareDirectory)
      .mockRejectedValueOnce(missing("NODE_KEY_REQUIRED", "file-one"))
      .mockRejectedValueOnce(missing("PLACEMENT_REQUIRED", "inner-folder"));

    await sync(cryptoClient, "file-one");

    expect(openedNodes(cryptoClient)).toEqual(["file-one", "inner-folder"]);
    expect(api.getActiveShareContexts).toHaveBeenCalledOnce();
    expect(api.publishShareDirectory).toHaveBeenCalledOnce();
  });

  it("adds nothing under a share key that is over", async () => {
    const cryptoClient = client();
    rememberShareEpoch("shr_rotated", 2);
    rememberEndedShare("shr_ended");
    for (const [shareId, epoch] of [
      ["shr_rotated", 1],
      ["shr_ended", 1],
    ] as const) {
      api.getActiveShareContexts.mockResolvedValueOnce([
        contexts[0],
        { ...contexts[0], shareId, epoch },
      ]);
      await sync(cryptoClient, "file-one");
    }
    expect(cryptoClient.createShareDirectory).not.toHaveBeenCalled();
    expect(api.publishShareDirectory).not.toHaveBeenCalled();
  });

  it("reads the path again before it leaves an item out", async () => {
    const cryptoClient = client();
    vi.mocked(cryptoClient.createShareDirectory).mockRejectedValue(
      missing("OUTSIDE_SHARE", "file-one"),
    );

    await sync(cryptoClient, "file-one");

    expect(openedNodes(cryptoClient)).toEqual([
      "file-one",
      "inner-folder",
      "shared-folder",
    ]);
    expect(cryptoClient.createShareDirectory).toHaveBeenCalledTimes(2);
    expect(api.publishShareDirectory).not.toHaveBeenCalled();
  });

  it("opens only the account's own items on the way", async () => {
    const cryptoClient = client();
    api.getVaultDownloadPlan.mockResolvedValue({
      nodeId: "file-one",
      share: { shareId: "shr_other" },
    });
    vi.mocked(cryptoClient.createShareDirectory).mockRejectedValue(
      missing("NODE_KEY_REQUIRED", "file-one"),
    );

    await sync(cryptoClient, "file-one");

    expect(cryptoClient.openPlan).not.toHaveBeenCalled();
    expect(api.publishShareDirectory).not.toHaveBeenCalled();
  });

  it("completes earlier owner keys, and does not let one hold up the rest", async () => {
    const cryptoClient = client();
    api.getShareSyncJobs.mockResolvedValue({
      jobs: [],
      unboundShareKeys: true,
    });
    api.getUnboundShareKeys
      .mockResolvedValueOnce({
        shareKeys: [unboundKey("shr_a"), unboundKey("shr_b")],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        shareKeys: [unboundKey("shr_c")],
        hasMore: false,
      });
    vi.mocked(cryptoClient.bindShareKey)
      .mockRejectedValueOnce(new Error("no evidence"))
      .mockRejectedValueOnce(missing("PARENT_KEY_REQUIRED", "shared-folder"));

    await sync(cryptoClient);

    expect(api.getUnboundShareKeys.mock.calls.map(([after]) => after)).toEqual([
      null,
      "shr_b",
    ]);
    expect(openedNodes(cryptoClient)).toEqual(["shared-folder"]);
    expect(
      api.publishBoundShareKey.mock.calls.map(([, previous, key]) => [
        previous.shareId,
        key,
      ]),
    ).toEqual([
      ["shr_b", ownerKey],
      ["shr_c", ownerKey],
    ]);
  });

  it("completes an owner key when a sync comes across it", async () => {
    const cryptoClient = client();
    api.getUnboundShareKeys.mockResolvedValue({
      shareKeys: [unboundKey("shr_example")],
      hasMore: false,
    });
    vi.mocked(cryptoClient.createShareDirectory).mockRejectedValueOnce(
      new VaultWorkerError("Not bound yet.", "SHARE_KEY_UNBOUND"),
    );

    await sync(cryptoClient, "file-one");

    expect(api.publishBoundShareKey).toHaveBeenCalledOnce();
    expect(api.getActiveShareContexts).toHaveBeenCalledTimes(2);
    expect(api.publishShareDirectory).toHaveBeenCalledOnce();
  });
});
