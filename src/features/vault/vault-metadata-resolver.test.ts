import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  VaultManifest,
  VaultMetadataPlan,
  VaultMetadataReference,
} from "@/features/vault/protocol";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import type { VaultMetadataOpenResult } from "@/features/vault/vault-messages";
import { VaultMetadataResolver } from "@/features/vault/vault-metadata-resolver";

const apiMocks = vi.hoisted(() => ({
  getVaultFolderMetadataReferences: vi.fn(),
  getVaultMetadataPlans: vi.fn(),
}));

vi.mock("@/features/vault/vault-api", () => apiMocks);

const generationId = "AAAAAAAAAAAAAAAAAAAAAA";
const recordHash = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const manifest: VaultManifest = {
  name: "metadata.txt",
  mimeType: "text/plain",
  entryType: "file",
  plaintextBytes: 8,
  paddedBytes: 4096,
  lastModified: 1,
  parentId: null,
  chunkCount: 1,
  generationId: new Uint8Array(16),
  createdAt: 1,
};

describe("VaultMetadataResolver", () => {
  beforeEach(() => {
    apiMocks.getVaultFolderMetadataReferences.mockReset();
    apiMocks.getVaultMetadataPlans.mockReset();
  });

  it("invalidates only changed folder listings while preserving unrelated warm folders", async () => {
    const resolver = new VaultMetadataResolver();
    const { client } = fakeClient();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };
    apiMocks.getVaultFolderMetadataReferences.mockResolvedValue({
      references: [],
    });
    await resolver.prefetchFolder("fil_first_folder", "files", context);
    await resolver.prefetchFolder("fil_other_folder", "files", context);
    resolver.invalidateFolders(["fil_first_folder"]);
    await resolver.prefetchFolder("fil_first_folder", "files", context);
    await resolver.prefetchFolder("fil_other_folder", "files", context);
    expect(apiMocks.getVaultFolderMetadataReferences).toHaveBeenCalledTimes(3);
  });

  it("does not cache an obsolete folder response that finishes after an SSE invalidation", async () => {
    const resolver = new VaultMetadataResolver();
    const { client } = fakeClient();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };
    const pending = deferred<{ references: VaultMetadataReference[] }>();
    apiMocks.getVaultFolderMetadataReferences
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ references: [] });
    const old = resolver.prefetchFolder("fil_changed_folder", "files", context);
    resolver.invalidateFolders(["fil_changed_folder"]);
    pending.resolve({ references: [] });
    await old;
    await resolver.prefetchFolder("fil_changed_folder", "files", context);
    expect(apiMocks.getVaultFolderMetadataReferences).toHaveBeenCalledTimes(2);
  });

  it("uses one network batch and one worker RPC for 100 cold rows, then stays memory-local", async () => {
    const references = Array.from({ length: 100 }, (_, index) =>
      reference(`fil_metadata_${index}`),
    );
    const plans = references.map(planFor);
    apiMocks.getVaultMetadataPlans.mockResolvedValue({ plans });
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    const cold = await resolver.resolve(references, context);
    const warm = await resolver.resolve(references, context);

    expect(cold).toHaveLength(100);
    expect(warm).toHaveLength(100);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledWith(
      "csrf",
      references.map((value) => value.nodeId),
      undefined,
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
    expect(getCachedMetadata).toHaveBeenCalledOnce();
    expect(openMetadataPlans).toHaveBeenCalledOnce();
    expect(openMetadataPlans.mock.calls[0][0]).toHaveLength(100);
    expect(openMetadataPlans.mock.calls[0][1]).toMatchObject({
      concurrency: 4,
    });
  });

  it("resolves a folder from the plans delivered with its listing without a metadata-plans request", async () => {
    const parent = reference("fil_delivered_parent");
    const references = Array.from({ length: 100 }, (_, index) => ({
      ...reference(`fil_delivered_${index}`),
      parentId: parent.nodeId,
    }));
    const delivered = [planFor(parent), ...references.map(planFor)];
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    const results = await resolver.resolve(references, context, {
      plans: delivered,
    });

    expect(results.every((result) => result.status === "ready")).toBe(true);
    expect(apiMocks.getVaultMetadataPlans).not.toHaveBeenCalled();
    expect(openMetadataPlans).toHaveBeenCalledOnce();
    expect(getCachedMetadata).not.toHaveBeenCalled();
    // The parent travels in the same worker batch, ahead of its children.
    expect(openMetadataPlans.mock.calls[0][0]).toEqual(delivered);
  });

  it("opens only the delivered plans for nodes the call did not already resolve", async () => {
    const cached = reference("fil_delivered_cached");
    const cold = reference("fil_delivered_cold");
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    resolver.remember({
      status: "ready",
      access: "owned",
      nodeId: cached.nodeId,
      recordHash: cached.recordHash,
      manifest,
    });

    await resolver.resolve(
      [cached, cold],
      { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
      { plans: [planFor(cached), planFor(cold)] },
    );

    expect(apiMocks.getVaultMetadataPlans).not.toHaveBeenCalled();
    expect(openMetadataPlans.mock.calls[0][0]).toEqual([planFor(cold)]);
  });

  it("fetches a plan when the delivered one is for another revision", async () => {
    const target = reference("fil_delivered_stale");
    const stale = { ...planFor(target), recordVersion: 2 };
    apiMocks.getVaultMetadataPlans.mockResolvedValue({
      plans: [planFor(target)],
    });
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();

    const [result] = await resolver.resolve(
      [target],
      { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
      { plans: [stale] },
    );

    expect(result.status).toBe("ready");
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(openMetadataPlans.mock.calls[0][0]).toEqual([planFor(target)]);
  });

  it("fetches and reopens a delivered plan that fails verification", async () => {
    const target = reference("fil_delivered_tampered");
    const sibling = reference("fil_delivered_sibling");
    const tampered = { ...planFor(target), bootstrapSignature: "tampered" };
    apiMocks.getVaultMetadataPlans.mockResolvedValue({
      plans: [planFor(target)],
    });
    const { client, openMetadataPlans } = fakeClient(
      (plan) => plan.bootstrapSignature === "tampered",
    );
    const resolver = new VaultMetadataResolver();
    const priority: VaultMetadataOpenResult[] = [];

    const results = await resolver.resolve(
      [target, sibling],
      { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
      {
        plans: [tampered, planFor(sibling)],
        onPriority: (visible) => priority.push(...visible),
      },
    );

    expect(results.map((result) => result.status)).toEqual(["ready", "ready"]);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(apiMocks.getVaultMetadataPlans.mock.calls[0][1]).toEqual([
      target.nodeId,
    ]);
    expect(openMetadataPlans).toHaveBeenCalledTimes(2);
    expect(openMetadataPlans.mock.calls[1][0]).toEqual([planFor(target)]);
    // The failed delivered plan is retried, so its failure is never shown.
    expect(priority.every((result) => result.status === "ready")).toBe(true);
  });

  it("reports a delivered plan unavailable when its refetch also fails", async () => {
    const target = reference("fil_delivered_unavailable");
    apiMocks.getVaultMetadataPlans.mockRejectedValue(
      new Error("requested metadata is not available"),
    );
    const { client } = fakeClient(() => true);
    const resolver = new VaultMetadataResolver();

    const [result] = await resolver.resolve(
      [target],
      { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
      { plans: [planFor(target)] },
    );

    expect(result.status).toBe("unavailable");
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
  });

  it("lets delivered plans validate a shared listing once", async () => {
    const target = reference("fil_shared_delivered");
    const delivered = [planFor(target)];
    apiMocks.getVaultMetadataPlans.mockResolvedValue({ plans: delivered });
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    const [first] = await resolver.resolve([target], context, {
      requireServerValidation: true,
      plans: delivered,
    });
    expect(first.status).toBe("ready");
    expect(apiMocks.getVaultMetadataPlans).not.toHaveBeenCalled();
    expect(getCachedMetadata).not.toHaveBeenCalled();

    // A listing replayed from the back/forward cache carries the same plans
    // and must ask the server again before it shows a shared name.
    await resolver.resolve([target], context, {
      requireServerValidation: true,
      plans: delivered,
    });
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(openMetadataPlans).toHaveBeenCalledTimes(2);

    // A fresh response delivers new plan objects and validates again.
    await resolver.resolve([target], context, {
      requireServerValidation: true,
      plans: [planFor(target)],
    });
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
  });

  it("shows no shared name when the listing carried no plan and the grant is revoked", async () => {
    const target = reference("fil_shared_revoked");
    apiMocks.getVaultMetadataPlans.mockRejectedValue(
      new Error("requested metadata is not available"),
    );
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    resolver.remember({
      status: "ready",
      access: "owned",
      nodeId: target.nodeId,
      recordHash: target.recordHash,
      manifest,
    });
    const shown: VaultMetadataOpenResult[] = [];

    await expect(
      resolver.resolve(
        [target],
        { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
        {
          requireServerValidation: true,
          plans: [],
          onCached: (cached) => shown.push(...cached),
          onPriority: (priority) => shown.push(...priority),
        },
      ),
    ).rejects.toThrow("requested metadata is not available");
    expect(shown).toEqual([]);
    expect(getCachedMetadata).not.toHaveBeenCalled();
    expect(openMetadataPlans).not.toHaveBeenCalled();
  });

  it.each([404, 409])(
    "names the rest of a listing when one batch is refused with %i",
    async (status) => {
      const references = Array.from({ length: 101 }, (_, index) =>
        reference(`fil_shared_batch_${index}`),
      );
      const last = references[100];
      const refusal = Object.assign(new Error("not available"), { status });
      apiMocks.getVaultMetadataPlans.mockImplementation(
        async (_csrf: string, nodeIds: string[]) => {
          if (!nodeIds.includes(last.nodeId)) throw refusal;
          return { plans: [planFor(last)] };
        },
      );
      const { client } = fakeClient();
      const results = await new VaultMetadataResolver().resolve(
        references,
        { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
        { requireServerValidation: true },
      );

      expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(2);
      expect(results.at(-1)?.status).toBe("ready");
      expect(
        results.slice(0, -1).every((result) => result.status === "unavailable"),
      ).toBe(true);
    },
  );

  it("keeps the nodes of a page that lacks one plan", async () => {
    const broken = reference("fil_shared_broken");
    const intact = reference("fil_shared_intact");
    apiMocks.getVaultMetadataPlans.mockResolvedValue({
      plans: [planFor(intact)],
      unavailable: [{ nodeId: broken.nodeId, status: 409 }],
    });
    const { client } = fakeClient();
    const results = await new VaultMetadataResolver().resolve(
      [broken, intact],
      { csrfToken: "csrf", client, openNode: vi.fn(async () => undefined) },
      { requireServerValidation: true },
    );
    expect(results.map((result) => result.status)).toEqual([
      "unavailable",
      "ready",
    ]);
  });

  it("still fails when a request is refused after its first page", async () => {
    const target = reference("fil_paged");
    apiMocks.getVaultMetadataPlans
      .mockResolvedValueOnce({
        plans: [planFor(target)],
        continuation: 1,
        snapshot: "first",
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("metadata changed"), { status: 409 }),
      );
    const { client } = fakeClient();
    await expect(
      new VaultMetadataResolver().resolve([target], {
        csrfToken: "csrf",
        client,
        openNode: vi.fn(async () => undefined),
      }),
    ).rejects.toThrow("metadata changed");
  });

  it("prefetches a cold folder with one listing request that carries its plans", async () => {
    const references = [reference("fil_prefetch_child")];
    apiMocks.getVaultFolderMetadataReferences.mockResolvedValue({
      references,
      plans: references.map(planFor),
    });
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();

    await resolver.prefetchFolder("fil_prefetch_folder", "files", {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    });

    expect(apiMocks.getVaultFolderMetadataReferences).toHaveBeenCalledOnce();
    expect(apiMocks.getVaultMetadataPlans).not.toHaveBeenCalled();
    expect(openMetadataPlans).toHaveBeenCalledOnce();
    expect(resolver.peek(references)).toHaveLength(1);
  });

  it("peeks plaintext metadata cached for the exact revision and generation", () => {
    const resolver = new VaultMetadataResolver();
    const cached = reference("fil_peek_cached");
    resolver.remember({
      status: "ready",
      access: "owned",
      nodeId: cached.nodeId,
      recordHash: cached.recordHash,
      manifest,
    });

    expect(resolver.peek([cached, reference("fil_peek_missing")])).toEqual([
      {
        status: "ready",
        access: "owned",
        nodeId: cached.nodeId,
        recordHash: cached.recordHash,
        manifest,
      },
    ]);
    expect(resolver.peek([reference("fil_peek_missing")])).toEqual([]);
  });

  it("never peeks metadata cached for another revision or generation", () => {
    const resolver = new VaultMetadataResolver();
    const cached = reference("fil_peek_stale");
    resolver.remember({
      status: "ready",
      access: "owned",
      nodeId: cached.nodeId,
      recordHash: cached.recordHash,
      manifest,
    });

    expect(
      resolver.peek([
        { ...cached, recordVersion: 2, recordHash: `B${recordHash.slice(1)}` },
      ]),
    ).toEqual([]);
    expect(
      resolver.peek([{ ...cached, generationId: `B${generationId.slice(1)}` }]),
    ).toEqual([]);
    expect(resolver.peek([{ ...cached, generationId: "invalid" }])).toEqual([]);
    resolver.clear();
    expect(resolver.peek([cached])).toEqual([]);
  });

  it("peeks without reading the persistent cache or the network", async () => {
    const target = reference("fil_peek_resolved");
    apiMocks.getVaultMetadataPlans.mockResolvedValue({
      plans: [planFor(target)],
    });
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();

    expect(resolver.peek([target])).toEqual([]);
    await resolver.resolve([target], {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    });
    expect(resolver.peek([target])).toHaveLength(1);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(getCachedMetadata).toHaveBeenCalledOnce();
    expect(openMetadataPlans).toHaveBeenCalledOnce();
  });

  it("revalidates shared grants before consulting plaintext or plan caches", async () => {
    const target = reference("fil_shared_revalidation");
    apiMocks.getVaultMetadataPlans.mockResolvedValue({
      plans: [planFor(target)],
    });
    const { client, getCachedMetadata, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    await resolver.resolve([target], context);
    await resolver.resolve([target], context, {
      requireServerValidation: true,
    });

    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(2);
    expect(getCachedMetadata).toHaveBeenCalledOnce();
    expect(openMetadataPlans).toHaveBeenCalledTimes(2);
  });

  it("never coalesces independent shared-grant validation flights", async () => {
    const first = deferred<{ plans: VaultMetadataPlan[] }>();
    const second = deferred<{ plans: VaultMetadataPlan[] }>();
    const target = reference("fil_shared_grant_flights");
    apiMocks.getVaultMetadataPlans
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { client } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    const oldNavigation = resolver.resolve([target], context, {
      requireServerValidation: true,
    });
    const newNavigation = resolver.resolve([target], context, {
      requireServerValidation: true,
    });
    await vi.waitFor(() =>
      expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(2),
    );
    first.resolve({ plans: [planFor(target)] });
    second.resolve({ plans: [planFor(target)] });

    await expect(oldNavigation).resolves.toHaveLength(1);
    await expect(newNavigation).resolves.toHaveLength(1);
  });

  it("uses exactly five sequential plan requests for 500 cold rows", async () => {
    const references = Array.from({ length: 500 }, (_, index) =>
      reference(`fil_metadata_large_${index}`),
    );
    let activeRequests = 0;
    let peakRequests = 0;
    apiMocks.getVaultMetadataPlans.mockImplementation(
      async (_csrfToken: string, nodeIds: string[]) => {
        activeRequests += 1;
        peakRequests = Math.max(peakRequests, activeRequests);
        await Promise.resolve();
        activeRequests -= 1;
        const byId = new Map(references.map((value) => [value.nodeId, value]));
        return {
          plans: nodeIds.map((nodeId) => {
            const value = byId.get(nodeId);
            if (!value) throw new Error("unexpected metadata node id");
            return planFor(value);
          }),
        };
      },
    );
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();

    const results = await resolver.resolve(references, {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    });

    expect(results).toHaveLength(500);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(5);
    expect(
      apiMocks.getVaultMetadataPlans.mock.calls.map(
        ([, nodeIds]) => nodeIds.length,
      ),
    ).toEqual([100, 100, 100, 100, 100]);
    expect(peakRequests).toBe(1);
    expect(openMetadataPlans).toHaveBeenCalledOnce();
    expect(openMetadataPlans.mock.calls[0][1]).toMatchObject({
      concurrency: 4,
    });
  });

  it("follows an encoded-size continuation without overlapping requests", async () => {
    const references = Array.from({ length: 100 }, (_, index) =>
      reference(`fil_metadata_continuation_${index}`),
    );
    const plans = references.map(planFor);
    let activeRequests = 0;
    let peakRequests = 0;
    apiMocks.getVaultMetadataPlans
      .mockImplementationOnce(async () => {
        activeRequests += 1;
        peakRequests = Math.max(peakRequests, activeRequests);
        await Promise.resolve();
        activeRequests -= 1;
        return {
          plans: plans.slice(0, 50),
          continuation: 50,
          snapshot: "version-one",
        };
      })
      .mockImplementationOnce(async () => {
        activeRequests += 1;
        peakRequests = Math.max(peakRequests, activeRequests);
        await Promise.resolve();
        activeRequests -= 1;
        return { plans: plans.slice(50), snapshot: "version-one" };
      });
    const { client } = fakeClient();
    const resolver = new VaultMetadataResolver();

    await expect(
      resolver.resolve(references, {
        csrfToken: "csrf",
        client,
        openNode: vi.fn(async () => undefined),
      }),
    ).resolves.toHaveLength(100);

    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(2);
    expect(apiMocks.getVaultMetadataPlans.mock.calls[1]).toEqual([
      "csrf",
      references.map((value) => value.nodeId),
      50,
      expect.any(AbortSignal),
      undefined,
      "version-one",
    ]);
    expect(peakRequests).toBe(1);
  });

  it("rejects changed snapshot pages before publishing mixed metadata", async () => {
    const references = [reference("fil_first"), reference("fil_second")];
    apiMocks.getVaultMetadataPlans
      .mockResolvedValueOnce({
        plans: [planFor(references[0])],
        continuation: 1,
        snapshot: "first",
      })
      .mockResolvedValueOnce({
        plans: [planFor(references[1])],
        snapshot: "changed",
      });
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    await expect(
      resolver.resolve(references, {
        csrfToken: "csrf",
        client,
        openNode: vi.fn(async () => undefined),
      }),
    ).rejects.toThrow("metadata snapshot changed");
    expect(openMetadataPlans).not.toHaveBeenCalled();
  });

  it("lets an abandoned navigation stop waiting without canceling shared plan warm-up", async () => {
    const pending = deferred<{ plans: VaultMetadataPlan[] }>();
    apiMocks.getVaultMetadataPlans.mockReturnValue(pending.promise);
    const target = reference("fil_shared_flight");
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };
    const controller = new AbortController();

    const abandoned = resolver.resolve([target], context, {
      signal: controller.signal,
    });
    const active = resolver.resolve([target], context);
    await vi.waitFor(() =>
      expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce(),
    );
    controller.abort();
    pending.resolve({ plans: [planFor(target)] });

    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    await expect(active).resolves.toEqual([
      expect.objectContaining({ status: "ready", nodeId: target.nodeId }),
    ]);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce();
    expect(openMetadataPlans).toHaveBeenCalledOnce();
  });

  it("aborts obsolete plan I/O when the last navigation consumer leaves", async () => {
    const pending = deferred<{ plans: VaultMetadataPlan[] }>();
    apiMocks.getVaultMetadataPlans.mockReturnValue(pending.promise);
    const target = reference("fil_obsolete_navigation");
    const { client } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const controller = new AbortController();

    const abandoned = resolver.resolve(
      [target],
      {
        csrfToken: "csrf",
        client,
        openNode: vi.fn(async () => undefined),
      },
      { signal: controller.signal },
    );
    await vi.waitFor(() =>
      expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce(),
    );
    const networkSignal = apiMocks.getVaultMetadataPlans.mock.calls[0][3];
    controller.abort();

    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    expect(networkSignal).toBeInstanceOf(AbortSignal);
    expect(networkSignal.aborted).toBe(true);
  });

  it("rejects stale in-flight results after lock and does not repopulate caches", async () => {
    const pending = deferred<{ plans: VaultMetadataPlan[] }>();
    const target = reference("fil_lock_race");
    apiMocks.getVaultMetadataPlans
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ plans: [planFor(target)] });
    const { client, openMetadataPlans } = fakeClient();
    const resolver = new VaultMetadataResolver();
    const context = {
      csrfToken: "csrf",
      client,
      openNode: vi.fn(async () => undefined),
    };

    const stale = resolver.resolve([target], context);
    await vi.waitFor(() =>
      expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledOnce(),
    );
    resolver.clear();
    pending.resolve({ plans: [planFor(target)] });

    await expect(stale).rejects.toMatchObject({ code: "VAULT_LOCKED" });
    await expect(resolver.resolve([target], context)).resolves.toHaveLength(1);
    expect(apiMocks.getVaultMetadataPlans).toHaveBeenCalledTimes(2);
    expect(openMetadataPlans).toHaveBeenCalledOnce();
  });
});

function reference(nodeId: string): VaultMetadataReference {
  return {
    nodeId,
    parentId: null,
    recordVersion: 1,
    recordHash,
    generationId,
    access: "owned",
  };
}

function planFor(referenceValue: VaultMetadataReference): VaultMetadataPlan {
  return {
    nodeId: referenceValue.nodeId,
    entryType: "file",
    generationNumber: 1,
    generationId: referenceValue.generationId,
    ciphertextLength: 4_112,
    cryptoChunkBytes: 4 * 1024 * 1024,
    chunkCount: 1,
    ciphertextMerkleRoot: recordHash,
    bootstrapCbor: "bootstrap",
    bootstrapSignature: "signature",
    encryptedManifest: "manifest",
    wrappers: [],
    signerKeyVersion: 1,
    signerEd25519PublicKey: "signer",
    recordVersion: referenceValue.recordVersion,
    recordHash: referenceValue.recordHash,
    share: null,
  };
}

function fakeClient(
  failsVerification: (plan: VaultMetadataPlan) => boolean = () => false,
): {
  client: VaultCryptoClient;
  getCachedMetadata: ReturnType<typeof vi.fn>;
  openMetadataPlans: ReturnType<typeof vi.fn>;
} {
  const getCachedMetadata = vi.fn(async () => []);
  const openMetadataPlans = vi.fn(
    async (
      plans: VaultMetadataPlan[],
      options: {
        onPriority?(results: VaultMetadataOpenResult[]): void;
      },
    ) => {
      const results: VaultMetadataOpenResult[] = plans.map((plan) =>
        failsVerification(plan)
          ? {
              status: "unavailable",
              nodeId: plan.nodeId,
              recordHash: plan.recordHash,
              error: "The metadata record signature is invalid.",
            }
          : {
              status: "ready",
              access: "owned",
              nodeId: plan.nodeId,
              recordHash: plan.recordHash,
              manifest,
            },
      );
      options.onPriority?.(results);
      return results;
    },
  );
  return {
    client: {
      getCachedMetadata,
      openMetadataPlans,
    } as unknown as VaultCryptoClient,
    getCachedMetadata,
    openMetadataPlans,
  };
}

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve(value: Value): void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
