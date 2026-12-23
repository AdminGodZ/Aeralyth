import type { FolderWatch } from "@/features/realtime/realtime-provider";
import type { VaultDownloadPlan } from "@/features/vault/protocol";
import { MAX_VAULT_DOWNLOAD_PLAN_BATCH } from "@/features/vault/vault-api";
import {
  type FolderContents,
  type FolderListing,
  openFolderListing,
  type ResolveMetadata,
} from "@/features/vault/vault-folder-listing";

type GetDownloadPlans = (
  nodeIds: readonly string[],
) => Promise<Array<VaultDownloadPlan | Error>>;

type OpenedFolder = {
  listing: FolderListing;
  unchanged(): boolean;
  controller: AbortController;
};

/**
 * How long a folder stays open in the move dialog before the rest of it is
 * read. Passing through a large folder must not page through all its files.
 */
const DESTINATION_REST_MS = 200;

/**
 * Reads what a move needs while its destination is still being chosen, so
 * "Move here" only waits for the moves themselves. A listing is used again
 * only while the realtime stream reports no change to that folder; plans can
 * go stale safely, because a move retries against the fresh record.
 */
export class MovePreparation {
  private readonly folders = new Map<string | null, OpenedFolder>();
  private readonly plans = new Map<string, Promise<VaultDownloadPlan | null>>();
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the full read of the folder that is open in the dialog. */
  private stopResting: (() => void) | undefined;

  constructor(
    private readonly resolveMetadata: ResolveMetadata,
    private readonly getDownloadPlans: GetDownloadPlans,
    private readonly watchFolder: FolderWatch,
  ) {}

  /** The folder's listing, shared by everything that asks while it is current. */
  folder(folderId: string | null): FolderListing {
    const opened = this.folders.get(folderId);
    if (opened?.unchanged()) return opened.listing;

    // Watched before the read, so a change during it counts as one too.
    const unchanged = this.watchFolder(folderId);
    const controller = new AbortController();
    const listing = openFolderListing(
      folderId,
      this.resolveMetadata,
      controller.signal,
    );
    const entry = { listing, unchanged, controller };
    this.folders.set(folderId, entry);
    // A failed read must not answer the next attempt.
    listing.folders.catch(() => this.forget(folderId, entry));
    return listing;
  }

  /** Reads a folder the visitor is about to open, if that can be used then. */
  prefetch(folderId: string | null): void {
    // Without a live stream the listing would be read again anyway.
    if (this.watchFolder(folderId)()) this.folder(folderId);
  }

  /** Subfolders already read and still current, without starting a request. */
  settledFolders(folderId: string | null): FolderContents | null {
    const opened = this.folders.get(folderId);
    return opened?.unchanged() ? opened.listing.settledFolders : null;
  }

  /** Reads the rest of a folder the visitor settled on, and the moves' plans. */
  rest(itemIds: readonly string[], destinationId: string | null): void {
    this.leave();
    this.restTimer = setTimeout(() => {
      const opened = this.folders.get(destinationId);
      if (!opened?.unchanged()) return;
      this.stopResting = () => {
        this.forget(destinationId, opened);
        opened.controller.abort();
      };
      const stop = this.stopResting;
      void this.ready(itemIds, destinationId).then(
        () => {
          // Fully read: worth keeping in case the visitor comes back.
          if (this.stopResting === stop) this.stopResting = undefined;
        },
        () => undefined,
      );
    }, DESTINATION_REST_MS);
  }

  /** The visitor went on: a large folder's many pages are not needed now. */
  leave(): void {
    clearTimeout(this.restTimer);
    this.stopResting?.();
    this.stopResting = undefined;
  }

  /** Everything in the destination, and the plan of each node that has one. */
  async ready(
    itemIds: readonly string[],
    destinationId: string | null,
  ): Promise<{
    destination: FolderContents;
    plans: Map<string, VaultDownloadPlan>;
  }> {
    clearTimeout(this.restTimer);
    const nodeIds = [
      ...new Set([...itemIds, ...(destinationId ? [destinationId] : [])]),
    ];
    this.loadPlans(nodeIds);
    const opened = this.listEverything(destinationId);
    const [destination, plans] = await Promise.all([
      opened,
      Promise.all(nodeIds.map((nodeId) => this.plans.get(nodeId))),
    ]);
    return {
      destination,
      plans: new Map(
        plans.flatMap((plan) => (plan ? [[plan.nodeId, plan]] : [])),
      ),
    };
  }

  /** Forgets everything read; what is still loading is cancelled. */
  clear(): void {
    this.leave();
    for (const { controller } of this.folders.values()) controller.abort();
    this.folders.clear();
    this.plans.clear();
  }

  private async listEverything(
    folderId: string | null,
  ): Promise<FolderContents> {
    const listing = this.folder(folderId);
    const entry = this.folders.get(folderId);
    const watched = entry?.unchanged() ?? false;
    try {
      const contents = await listing.all();
      // An entry added while the pages came in may be missing, so its name
      // would seem free. The second read is as fresh as any single one.
      if (!watched || entry?.unchanged()) return contents;
      return await this.folder(folderId).all();
    } catch (failure) {
      const current = this.folders.get(folderId);
      if (current) this.forget(folderId, current);
      throw failure;
    }
  }

  private forget(folderId: string | null, entry: OpenedFolder): void {
    if (this.folders.get(folderId) === entry) this.folders.delete(folderId);
  }

  /**
   * Reads missing plans in as few requests as the batch route allows. A node
   * whose plan could not be read resolves to null; its move then reads it
   * alone and reports that node's own error.
   */
  private loadPlans(nodeIds: readonly string[]): void {
    const missing = nodeIds.filter((nodeId) => !this.plans.has(nodeId));
    for (
      let start = 0;
      start < missing.length;
      start += MAX_VAULT_DOWNLOAD_PLAN_BATCH
    ) {
      const batch = missing.slice(start, start + MAX_VAULT_DOWNLOAD_PLAN_BATCH);
      const loaded = this.getDownloadPlans(batch).then(
        (results) =>
          new Map(
            results.flatMap((result) =>
              result instanceof Error ? [] : [[result.nodeId, result] as const],
            ),
          ),
        () => new Map<string, VaultDownloadPlan>(),
      );
      for (const nodeId of batch) {
        this.plans.set(
          nodeId,
          loaded.then((plans) => plans.get(nodeId) ?? null),
        );
      }
    }
  }
}
