import { beforeEach, describe, expect, it, vi } from "vitest";

import { readEncryptedFileBlob } from "@/features/vault/encrypted-download";
import {
  cachedPreviewForDownload,
  clearPreviewCache,
  MAX_PREVIEW_REST_BYTES,
  type PreviewTarget,
  type PreviewVault,
  prefetchPreview,
  readPreview,
  warmPreview,
} from "@/features/vault/file-preview";
import type {
  VaultDownloadPlan,
  VaultManifest,
} from "@/features/vault/protocol";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";

vi.mock("@/features/vault/vault-api", () => ({
  getVaultDownloadPlan: vi.fn(),
}));
vi.mock("@/features/vault/encrypted-download", () => ({
  readEncryptedFileBlob: vi.fn(),
}));

const planOf = vi.mocked(getVaultDownloadPlan);
const readBlob = vi.mocked(readEncryptedFileBlob);

function target(id: string, recordHash = "hash-1"): PreviewTarget {
  return { id, e2eeState: "encrypted", vaultRecordHash: recordHash };
}

function vault(): PreviewVault {
  return {
    client: {} as VaultCryptoClient,
    openNode: vi.fn(async () => ({ mimeType: "text/plain" }) as VaultManifest),
  };
}

/** A read that stays in flight until the test finishes it. */
function heldRead() {
  const reads: Array<{
    signal?: AbortSignal;
    finish(text: string): void;
  }> = [];
  readBlob.mockImplementation(
    ({ signal }) =>
      new Promise<Blob>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        reads.push({ signal, finish: (text) => resolve(new Blob([text])) });
      }),
  );
  return reads;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  clearPreviewCache();
  planOf.mockReset();
  readBlob.mockReset();
  planOf.mockImplementation(
    async (nodeId) =>
      ({ nodeId, recordHash: "hash-1" }) as unknown as VaultDownloadPlan,
  );
  readBlob.mockImplementation(async () => new Blob(["contents"]));
});

describe("readPreview", () => {
  it("reads a file once and serves it from memory afterwards", async () => {
    const first = await readPreview(target("fil_a"), vault());
    const second = await readPreview(target("fil_a"), vault());

    expect(await first.blob.text()).toBe("contents");
    expect(second).toBe(first);
    const fresh = {
      nodeId: "fil_a",
      recordHash: "hash-1",
    } as VaultDownloadPlan;
    expect(cachedPreviewForDownload(target("fil_a"), fresh)).toBe(first.blob);
    expect(
      cachedPreviewForDownload(target("fil_a"), {
        ...fresh,
        recordHash: "replaced",
      }),
    ).toBeUndefined();
    expect(planOf).toHaveBeenCalledTimes(1);
    expect(readBlob).toHaveBeenCalledTimes(1);
  });

  it("reads a changed file again", async () => {
    await readPreview(target("fil_a", "hash-1"), vault());
    await readPreview(target("fil_a", "hash-2"), vault());

    expect(readBlob).toHaveBeenCalledTimes(2);
  });

  it("shares one download between callers and stops it once nobody waits", async () => {
    const reads = heldRead();
    const one = new AbortController();
    const two = new AbortController();
    const first = readPreview(target("fil_a"), vault(), { signal: one.signal });
    const second = readPreview(target("fil_a"), vault(), {
      signal: two.signal,
    });
    await settle();
    expect(reads).toHaveLength(1);

    one.abort();
    await expect(first).rejects.toBeDefined();
    expect(reads[0].signal?.aborted).toBe(false);

    two.abort();
    await expect(second).rejects.toBeDefined();
    expect(reads[0].signal?.aborted).toBe(true);
  });

  it("joins a read that was started ahead of the click", async () => {
    const reads = heldRead();
    prefetchPreview(target("fil_a"), vault());
    await settle();
    const opened = readPreview(target("fil_a"), vault());
    await settle();
    expect(reads).toHaveLength(1);

    reads[0].finish("early");
    expect(await (await opened).blob.text()).toBe("early");
    expect(planOf).toHaveBeenCalledTimes(1);
  });

  it("uses the plan a resting pointer fetched", async () => {
    const opening = vault();
    warmPreview(target("fil_a"), opening, MAX_PREVIEW_REST_BYTES + 1);
    await settle();
    expect(opening.openNode).toHaveBeenCalledTimes(1);
    expect(readBlob).not.toHaveBeenCalled();

    await readPreview(target("fil_a"), opening);
    expect(planOf).toHaveBeenCalledTimes(1);
  });

  it("reads a small file whole while the pointer rests on it", async () => {
    warmPreview(target("fil_a"), vault(), MAX_PREVIEW_REST_BYTES);
    await settle();
    expect(readBlob).toHaveBeenCalledTimes(1);

    const opened = await readPreview(target("fil_a"), vault());
    expect(await opened.blob.text()).toBe("contents");
    expect(planOf).toHaveBeenCalledTimes(1);
    expect(readBlob).toHaveBeenCalledTimes(1);
  });

  it("reads through a share link when it is given one", async () => {
    const getPlan = vi.fn(
      async (nodeId: string) =>
        ({ nodeId, recordHash: "hash-1" }) as unknown as VaultDownloadPlan,
    );
    const link = { ...vault(), getPlan };
    await readPreview(target("fil_a"), link);

    expect(getPlan).toHaveBeenCalledTimes(1);
    expect(planOf).not.toHaveBeenCalled();
    expect(readBlob.mock.calls[0][0].renewPlan).toBe(getPlan);
  });

  it("holds only the two newest reads started ahead of a click", async () => {
    const reads = heldRead();
    for (const id of ["fil_a", "fil_b", "fil_c"]) {
      prefetchPreview(target(id), vault());
    }
    await settle();

    // The oldest was stopped before it downloaded anything.
    expect(reads.map((read) => read.signal?.aborted)).toEqual([false, false]);
    expect(planOf.mock.calls.map(([nodeId]) => nodeId)).toEqual([
      "fil_a",
      "fil_b",
      "fil_c",
    ]);
  });

  it("forgets everything when the vault locks", async () => {
    await readPreview(target("fil_a"), vault());
    const reads = heldRead();
    const pending = readPreview(target("fil_b"), vault());
    await settle();

    clearPreviewCache();
    await expect(pending).rejects.toBeDefined();
    expect(reads[0].signal?.aborted).toBe(true);

    readBlob.mockImplementation(async () => new Blob(["again"]));
    const reread = await readPreview(target("fil_a"), vault());
    expect(await reread.blob.text()).toBe("again");
  });

  it("does not keep a read that finishes after the vault locked", async () => {
    let finish: (blob: Blob) => void = () => {};
    // This read ignores its abort signal, as a decrypt already under way does.
    readBlob.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = readPreview(target("fil_a"), vault());
    await settle();
    clearPreviewCache();
    finish(new Blob(["late"]));
    await pending.catch(() => undefined);

    readBlob.mockImplementation(async () => new Blob(["fresh"]));
    const reread = await readPreview(target("fil_a"), vault());
    expect(await reread.blob.text()).toBe("fresh");
  });

  it("leaves unencrypted files out of the cache", async () => {
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("plain"));
    const legacy: PreviewTarget = {
      id: "fil_l",
      e2eeState: "legacy",
      vaultRecordHash: null,
    };
    await readPreview(legacy, vault());
    await readPreview(legacy, vault());

    expect(fetched).toHaveBeenCalledTimes(2);
    fetched.mockRestore();
  });
});
