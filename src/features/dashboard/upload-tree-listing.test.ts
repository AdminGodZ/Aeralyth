import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadUploadTreeChildren } from "@/features/dashboard/upload-tree-listing";
import type {
  VaultMetadataPlan,
  VaultMetadataReference,
} from "@/features/vault/protocol";
import type { VaultMetadataOpenResult } from "@/features/vault/vault-messages";

function listedFile(id: string) {
  return {
    id,
    name: "Encrypted item",
    entryType: "file",
    e2eeState: "encrypted",
    parentId: "fil_parent",
    vaultRecordVersion: 3,
    vaultRecordHash: `hash-${id}`,
    vaultGenerationId: `generation-${id}`,
  };
}

function planFor(id: string, overrides: Partial<VaultMetadataPlan> = {}) {
  return {
    nodeId: id,
    recordVersion: 3,
    recordHash: `hash-${id}`,
    generationNumber: 7,
    ...overrides,
  } as VaultMetadataPlan;
}

const resolveMetadata = vi.fn(async (references: VaultMetadataReference[]) =>
  references.map(
    (reference) =>
      ({
        status: "ready",
        nodeId: reference.nodeId,
        recordHash: reference.recordHash,
        manifest: { name: `${reference.nodeId}.txt`, entryType: "file" },
      }) as VaultMetadataOpenResult,
  ),
);
const fetchMock = vi.fn<typeof fetch>();
const client = { openPlan: vi.fn() };

function load(signal = new AbortController().signal) {
  return loadUploadTreeChildren("fil_parent", {
    client,
    resolveMetadata,
    signal,
  });
}

describe("loadUploadTreeChildren", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens names and generations from the plans its pages carry", async () => {
    const plans = [planFor("one"), planFor("two")];
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          entries: [listedFile("one")],
          nextCursor: "next",
          hasMore: true,
          metadataPlans: [plans[0]],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          entries: [listedFile("two")],
          nextCursor: null,
          hasMore: false,
          metadataPlans: [plans[1]],
        }),
      );

    const children = await load();

    expect(children).toEqual([
      expect.objectContaining({
        id: "one",
        name: "one.txt",
        generationNumber: 7,
        recordVersion: 3,
        recordHash: "hash-one",
      }),
      expect.objectContaining({ id: "two", generationNumber: 7 }),
    ]);
    const urls = fetchMock.mock.calls.map(
      ([url]) => new URL(String(url), "https://app.test").searchParams,
    );
    expect(urls.map((search) => search.get("includePlans"))).toEqual([
      "true",
      "true",
    ]);
    expect(urls[1]?.get("cursor")).toBe("next");
    expect(resolveMetadata).toHaveBeenCalledOnce();
    expect(resolveMetadata).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ plans }),
    );
  });

  it("leaves the generation open when no plan describes the same record", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        entries: [listedFile("stale"), listedFile("missing")],
        nextCursor: null,
        hasMore: false,
        metadataPlans: [planFor("stale", { recordHash: "hash-older" })],
      }),
    );

    const children = await load();

    expect(children.map(({ name }) => name)).toEqual([
      "stale.txt",
      "missing.txt",
    ]);
    expect(
      children.every(({ generationNumber }) => generationNumber === undefined),
    ).toBe(true);
  });

  it("works with an API that does not embed plans", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        entries: [listedFile("one")],
        nextCursor: null,
        hasMore: false,
      }),
    );

    await expect(load()).resolves.toEqual([
      expect.objectContaining({ id: "one", name: "one.txt" }),
    ]);
  });

  it("waits and asks again when the API sheds a listing", async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(
          new Response("The service is busy.", {
            status: 503,
            headers: { "retry-after": "1" },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ entries: [], nextCursor: null, hasMore: false }),
        );
      const loading = load();
      await vi.advanceTimersByTimeAsync(900);
      expect(fetchMock).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();

      await expect(loading).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a refused listing without asking again", async () => {
    fetchMock.mockResolvedValue(
      new Response("This folder no longer exists.", { status: 404 }),
    );

    await expect(load()).rejects.toThrow("This folder no longer exists.");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
