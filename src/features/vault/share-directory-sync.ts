import {
  assertPlanAccess,
  type VaultActiveShareContext,
  type VaultManifest,
} from "@/features/vault/protocol";
import { assertCurrentShareEpochs } from "@/features/vault/share-epoch-memory";
import {
  getActiveShareContexts,
  getShareSyncJobs,
  getUnboundShareKeys,
  getVaultDownloadPlan,
  publishBoundShareKey,
  publishShareDirectory,
  type VaultShareSyncJob,
  type VaultUnboundShareKey,
} from "@/features/vault/vault-api";
import {
  type VaultCryptoClient,
  VaultWorkerError,
} from "@/features/vault/vault-client";
import type {
  VaultShareDirectoryResult,
  VaultShareOwnerKey,
} from "@/features/vault/vault-messages";

let syncQueue: Promise<void> = Promise.resolve();
let nextBatchId = 1;
let syncGeneration = 0;
const activeSyncControllers = new Set<AbortController>();
type ShareSyncBatchState = {
  cancelled: boolean;
  client: VaultCryptoClient | null;
  contextFlights: Map<string, Promise<VaultActiveShareContext[]>>;
  workerCacheKeys: Set<string>;
};
const syncBatches = new Map<string, ShareSyncBatchState>();

export function beginShareDirectorySyncBatch(): string {
  const batchId = `upload-${nextBatchId}`;
  nextBatchId += 1;
  syncBatches.set(batchId, {
    cancelled: false,
    client: null,
    contextFlights: new Map(),
    workerCacheKeys: new Set(),
  });
  return batchId;
}

export function cancelShareDirectorySyncForLock(): void {
  syncGeneration += 1;
  const reason = vaultLockAbort();
  for (const controller of activeSyncControllers) controller.abort(reason);
  for (const batch of syncBatches.values()) {
    batch.cancelled = true;
    batch.contextFlights.clear();
    const { client } = batch;
    if (client) {
      for (const cacheKey of batch.workerCacheKeys) {
        void client.clearShareContextCache(cacheKey).catch(() => undefined);
      }
    }
    batch.workerCacheKeys.clear();
  }
}

export function enqueueShareDirectorySync(input: {
  csrfToken: string;
  client: VaultCryptoClient;
  job?: VaultShareSyncJob;
  batchId?: string;
}): Promise<void> {
  const scheduledGeneration = syncGeneration;
  syncQueue = syncQueue
    .catch(() => undefined)
    .then(async () => {
      const batch = input.batchId ? syncBatches.get(input.batchId) : undefined;
      if (scheduledGeneration !== syncGeneration || batch?.cancelled) return;
      if (batch) batch.client = input.client;
      const controller = new AbortController();
      activeSyncControllers.add(controller);
      try {
        assertSyncActive(scheduledGeneration, controller.signal, batch);
        if (input.job) {
          await syncJob(
            input.client,
            input.csrfToken,
            input.job,
            scheduledGeneration,
            controller.signal,
            input.batchId,
          );
        } else {
          await drainJobs(
            input.client,
            input.csrfToken,
            scheduledGeneration,
            controller.signal,
          );
        }
      } finally {
        activeSyncControllers.delete(controller);
      }
    })
    // The database job remains durable and is retried after the next unlock.
    .catch(() => undefined);
  return syncQueue;
}

export function finishShareDirectorySyncBatch({
  batchId,
  client,
}: {
  batchId: string;
  client: VaultCryptoClient;
}): Promise<void> {
  syncQueue = syncQueue
    .catch(() => undefined)
    .then(async () => {
      const state = syncBatches.get(batchId);
      syncBatches.delete(batchId);
      if (!state) return;
      await Promise.allSettled(
        Array.from(state.workerCacheKeys, (cacheKey) =>
          client.clearShareContextCache(cacheKey),
        ),
      );
    })
    .catch(() => undefined);
  return syncQueue;
}

async function drainJobs(
  client: VaultCryptoClient,
  csrfToken: string,
  generation: number,
  signal: AbortSignal,
): Promise<void> {
  const attempted = new Set<string>();
  for (let page = 0; page < 32; page += 1) {
    assertSyncActive(generation, signal);
    const { jobs, unboundShareKeys } = await getShareSyncJobs(signal);
    assertSyncActive(generation, signal);
    if (page === 0 && unboundShareKeys) {
      await bindShareKeys(client, csrfToken, generation, signal);
    }
    const pending = jobs.filter((job) => !attempted.has(job.nodeId));
    if (pending.length === 0) return;
    let completed = 0;
    for (const job of pending) {
      attempted.add(job.nodeId);
      try {
        await syncJob(client, csrfToken, job, generation, signal);
        completed += 1;
      } catch {
        assertSyncActive(generation, signal);
        // Continue with unrelated nodes; this job stays durable for a later pass.
      }
    }
    if (jobs.length < 32 || completed === 0) return;
  }
}

async function syncJob(
  client: VaultCryptoClient,
  csrfToken: string,
  job: VaultShareSyncJob,
  generation: number,
  signal: AbortSignal,
  batchId?: string,
): Promise<void> {
  const batch = batchId ? syncBatches.get(batchId) : undefined;
  const contextKey = batch && job.contextCacheKey;
  const workerCacheKey =
    batchId && contextKey ? `${batchId}:${contextKey}` : undefined;
  try {
    assertSyncActive(generation, signal, batch);
    const loadContexts = () =>
      contextKey && batch
        ? loadBatchShareContexts(batch, contextKey, job.nodeId, signal)
        : getActiveShareContexts(job.nodeId, signal);
    const unlockNode = (nodeId: string) =>
      unlockNodeKey(client, nodeId, new Set(), generation, signal, batch);
    let shareContexts = await loadContexts();
    let material: VaultShareDirectoryResult | null = null;
    let keysBound = false;
    let pathRefreshed = false;
    const opened = new Set<string>();
    while (!material) {
      assertSyncActive(generation, signal, batch);
      if (shareContexts.length === 0) {
        // Each retry follows from what the previous attempt was missing.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await publishShareDirectory(csrfToken, job, null, signal);
        return;
      }
      assertCurrentShareEpochs(shareContexts);
      if (workerCacheKey && batch) batch.workerCacheKeys.add(workerCacheKey);
      try {
        material = await client.createShareDirectory({
          ...job,
          shareContexts,
          shareContextCacheKey: workerCacheKey,
        });
      } catch (error) {
        assertSyncActive(generation, signal, batch);
        const code = error instanceof VaultWorkerError ? error.code : undefined;
        if (code === "SHARE_KEY_UNBOUND" && !keysBound) {
          keysBound = true;
          await bindShareKeys(client, csrfToken, generation, signal, batch);
          if (contextKey) batch?.contextFlights.delete(contextKey);
          shareContexts = await loadContexts();
          continue;
        }
        if (code === "OUTSIDE_SHARE" && !pathRefreshed) {
          // The item or a folder above it may have moved in another tab.
          pathRefreshed = true;
          await reopenPath(job.nodeId, unlockNode);
          continue;
        }
        const missing =
          code === "NODE_KEY_REQUIRED" || code === "PLACEMENT_REQUIRED"
            ? requiredNodeId(error)
            : null;
        if (!missing || opened.has(missing)) throw error;
        opened.add(missing);
        await unlockNode(missing);
      }
    }
    assertSyncActive(generation, signal, batch);
    await publishShareDirectory(csrfToken, job, material, signal);
  } catch (error) {
    if (batch && contextKey && workerCacheKey) {
      batch.contextFlights.delete(contextKey);
      batch.workerCacheKeys.delete(workerCacheKey);
      await client
        .clearShareContextCache(workerCacheKey)
        .catch(() => undefined);
    }
    throw error;
  }
}

function loadBatchShareContexts(
  batch: ShareSyncBatchState,
  contextKey: string,
  nodeId: string,
  signal: AbortSignal,
): Promise<VaultActiveShareContext[]> {
  const existing = batch.contextFlights.get(contextKey);
  if (existing) return existing;
  const contexts = getActiveShareContexts(nodeId, signal);
  batch.contextFlights.set(contextKey, contexts);
  void contexts.catch(() => {
    if (batch.contextFlights.get(contextKey) === contexts) {
      batch.contextFlights.delete(contextKey);
    }
  });
  return contexts;
}

/**
 * Has the worker add the shared item's ID to owner keys made before they
 * carried it. Each one is independent: a key whose evidence is missing stays
 * as it is and is tried again after the next unlock.
 */
async function bindShareKeys(
  client: VaultCryptoClient,
  csrfToken: string,
  generation: number,
  signal: AbortSignal,
  batch?: ShareSyncBatchState,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    // Each page starts after the last key of the page before it.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const page = await getUnboundShareKeys(after, signal);
    for (const shareKey of page.shareKeys) {
      assertSyncActive(generation, signal, batch);
      after = shareKey.shareId;
      try {
        const ownerKey = await bindShareKey(client, shareKey, (nodeId) =>
          unlockNodeKey(client, nodeId, new Set(), generation, signal, batch),
        );
        assertSyncActive(generation, signal, batch);
        await publishBoundShareKey(csrfToken, shareKey, ownerKey, signal);
      } catch {
        assertSyncActive(generation, signal, batch);
      }
    }
    if (!page.hasMore || page.shareKeys.length === 0) return;
  }
}

async function bindShareKey(
  client: VaultCryptoClient,
  shareKey: VaultUnboundShareKey,
  unlockNode: (nodeId: string) => Promise<VaultManifest>,
): Promise<VaultShareOwnerKey> {
  try {
    return await client.bindShareKey(shareKey);
  } catch (error) {
    const parentId = requiredParentId(error);
    if (!parentId) throw error;
    await unlockNode(parentId);
    return client.bindShareKey(shareKey);
  }
}

/** Reads an item and the folders above it again, as their owner signed them. */
async function reopenPath(
  nodeId: string,
  unlockNode: (nodeId: string) => Promise<VaultManifest>,
): Promise<void> {
  const seen = new Set<string>();
  let current: string | null = nodeId;
  while (current && !seen.has(current)) {
    seen.add(current);
    // Each folder is named by the record of the item inside it.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    current = (await unlockNode(current)).parentId;
  }
}

async function unlockNodeKey(
  client: VaultCryptoClient,
  nodeId: string,
  visiting: Set<string>,
  generation: number,
  signal: AbortSignal,
  batch?: ShareSyncBatchState,
): Promise<VaultManifest> {
  assertSyncActive(generation, signal, batch);
  if (visiting.has(nodeId)) {
    throw new Error("The encrypted parent hierarchy contains a cycle.");
  }
  visiting.add(nodeId);
  const plan = await getVaultDownloadPlan(nodeId, signal);
  assertSyncActive(generation, signal, batch);
  assertPlanAccess(plan, "owned");
  try {
    const { manifest } = await client.openPlan(plan);
    assertSyncActive(generation, signal, batch);
    return manifest;
  } catch (error) {
    const parentId = requiredParentId(error);
    if (!parentId) throw error;
    await unlockNodeKey(client, parentId, visiting, generation, signal, batch);
    const { manifest } = await client.openPlan(plan);
    assertSyncActive(generation, signal, batch);
    return manifest;
  } finally {
    visiting.delete(nodeId);
  }
}

function assertSyncActive(
  generation: number,
  signal: AbortSignal,
  batch?: ShareSyncBatchState,
): void {
  if (generation !== syncGeneration || signal.aborted || batch?.cancelled) {
    throw signal.reason instanceof Error ? signal.reason : vaultLockAbort();
  }
}

function vaultLockAbort(): Error {
  const error = new Error("The vault was locked during share synchronization.");
  error.name = "AbortError";
  return error;
}

function requiredParentId(error: unknown): string | null {
  return error instanceof VaultWorkerError &&
    error.code === "PARENT_KEY_REQUIRED"
    ? requiredNodeId(error)
    : null;
}

/** The item a worker error names after its last colon. */
function requiredNodeId(error: unknown): string | null {
  const message = error instanceof Error ? error.message : "";
  const separator = message.lastIndexOf(":");
  return (separator >= 0 && message.slice(separator + 1)) || null;
}
