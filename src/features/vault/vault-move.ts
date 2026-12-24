import type {
  VaultDownloadPlan,
  VaultManifest,
} from "@/features/vault/protocol";
import { enqueueShareDirectorySync } from "@/features/vault/share-directory-sync";
import {
  getVaultDownloadPlan,
  publishVaultMove,
  VaultApiError,
  type VaultPublishResponse,
} from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import type { VaultRenameResult } from "@/features/vault/vault-messages";
import { isStaleHead, requiredParentId } from "@/features/vault/vault-rename";

type MoveDependencies = {
  client: VaultCryptoClient;
  csrfToken: string;
  openNode(
    nodeId: string,
    plan?: VaultDownloadPlan,
    signal?: AbortSignal,
  ): Promise<VaultManifest>;
};

/**
 * Plans a caller already holds, typically from one batched request for a
 * whole selection, so a move does not fetch them again one by one.
 */
export type PrefetchedMovePlans = {
  /** The node's plan. Used for the first attempt only; a retry reads afresh. */
  plan?: VaultDownloadPlan;
  /** The destination's plan, which opens its key. First attempt only, too. */
  destinationPlan?: VaultDownloadPlan;
};

// Opening a node can evict another folder key from the worker's bounded
// cache, so both parents may need reopening before the record can be built.
const MAX_KEY_REOPENS = 3;

/**
 * Moves an encrypted file or folder into `destinationId`, or to the top
 * level when it is null. Only the node's owner wrapper is re-sealed under the
 * destination's key; its content and descendants are not touched, so moving
 * a large folder costs one request. A head that moved since the plan was read
 * is retried once against the fresh head.
 */
export async function moveVaultNode(
  { client, csrfToken, openNode }: MoveDependencies,
  nodeId: string,
  destinationId: string | null,
  signal?: AbortSignal,
  prefetched: PrefetchedMovePlans = {},
): Promise<{ published: VaultPublishResponse; manifest: VaultManifest }> {
  if (destinationId === nodeId) {
    throw new Error("A folder cannot be moved into itself.");
  }
  for (let attempt = 0; ; attempt += 1) {
    const plan =
      (attempt === 0 ? prefetched.plan : undefined) ??
      (await getVaultDownloadPlan(nodeId, signal));
    if (plan.share) throw new Error("Only the owner can move this item.");
    // Opening the node also opens any locked ancestors its key is wrapped by.
    await openNode(nodeId, plan, signal);
    if (destinationId) {
      await openNode(
        destinationId,
        attempt === 0 ? prefetched.destinationPlan : undefined,
        signal,
      );
    }
    signal?.throwIfAborted();
    let moved: VaultRenameResult | null = null;
    for (let reopen = 0; moved === null; reopen += 1) {
      try {
        moved = await client.moveNode({ plan, parentId: destinationId });
      } catch (failure) {
        // A plan read before the item changed gives way to a fresh one.
        if (attempt === 0 && isStaleHead(failure)) break;
        const parentId = requiredParentId(failure);
        if (!parentId || reopen >= MAX_KEY_REOPENS) throw failure;
        // Sequential by design: each reopen answers the previous failure.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await openNode(parentId, undefined, signal);
      }
    }
    if (!moved) continue;
    try {
      signal?.throwIfAborted();
      const published = await publishVaultMove(
        csrfToken,
        nodeId,
        moved.record,
        signal,
      );
      if (published.shareSyncRequired) {
        // Recipients receive the new record through the share directory.
        void enqueueShareDirectorySync({
          csrfToken,
          client,
          job: { ...published, entryType: plan.entryType },
        });
      }
      return { published, manifest: moved.manifest };
    } catch (failure) {
      await client
        .forgetMove(nodeId, moved.recordVersion)
        .catch(() => undefined);
      if (attempt === 0 && isStaleHead(failure)) continue;
      throw moveFailure(failure);
    }
  }
}

function moveFailure(error: unknown): unknown {
  if (!(error instanceof VaultApiError)) return error;
  if (error.status === 404) return new Error("This item no longer exists.");
  if (error.status === 409 || error.status === 400) {
    const message = error.message.toLowerCase();
    if (message.includes("share epoch rotation")) {
      return new Error(
        "Sharing for this item is being updated. Try moving it again in a moment.",
      );
    }
    if (message.includes("tree operation")) {
      return new Error(
        "A large delete or restore is still running. Try again when it finishes.",
      );
    }
    // The server explains refusals it expects people to hit in plain words.
    if (error.message.endsWith(".")) return new Error(error.message);
    return new Error("This item changed while it was being moved. Try again.");
  }
  return error;
}
