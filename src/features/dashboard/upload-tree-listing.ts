import type { UploadTreeEntry } from "@/features/dashboard/folder-upload-conflicts";
import {
  retryDelayMilliseconds,
  UploadRequestError,
  waitForUploadRetry,
} from "@/features/uploads/upload-retry";
import { mapWithConcurrency } from "@/features/vault/bounded-async";
import {
  assertPlanAccess,
  type VaultMetadataPlan,
  type VaultMetadataReference,
} from "@/features/vault/protocol";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import type { ResolveMetadata } from "@/features/vault/vault-folder-listing";

type UploadChildrenPage = {
  entries: Array<{
    id: string;
    name: string;
    entryType: "file" | "folder";
    e2eeState: "legacy" | "staged" | "encrypted";
    parentId?: string | null;
    vaultRecordVersion?: number | null;
    vaultRecordHash?: string | null;
    vaultGenerationId?: string | null;
  }>;
  nextCursor: string | null;
  hasMore: boolean;
  metadataPlans?: VaultMetadataPlan[];
};

const UPLOAD_TREE_PAGE_SIZE = 100;
const UPLOAD_TREE_DECRYPT_CONCURRENCY = 8;
const LISTING_ATTEMPTS = 4;

/**
 * Lists the direct children of one existing folder with their names, for
 * matching a selection against them. Each page carries the metadata plans of
 * its entries, so the names open without a request of their own and a file's
 * plan already tells a replacement which generation it continues.
 */
export async function loadUploadTreeChildren(
  folderId: string | null,
  {
    client,
    resolveMetadata,
    signal,
  }: {
    client: Pick<VaultCryptoClient, "openPlan"> | null;
    resolveMetadata: ResolveMetadata;
    signal: AbortSignal;
  },
): Promise<UploadTreeEntry[]> {
  const listed: UploadChildrenPage["entries"] = [];
  const plans: VaultMetadataPlan[] = [];
  let cursor: string | null = null;
  do {
    const search = new URLSearchParams({
      view: "files",
      sort: "name",
      direction: "asc",
      limit: String(UPLOAD_TREE_PAGE_SIZE),
      includePlans: "true",
      ...(folderId ? { folder: folderId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    // Pagination is sequential because each cursor is issued by the previous page.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const page = await requestListingPage(`/api/files?${search}`, signal);
    listed.push(...page.entries);
    if (Array.isArray(page.metadataPlans)) plans.push(...page.metadataPlans);
    cursor = page.hasMore ? page.nextCursor : null;
    if (page.hasMore && !cursor) {
      throw new Error("The existing folder listing could not be continued.");
    }
  } while (cursor);

  if (!client && listed.some(({ e2eeState }) => e2eeState === "encrypted")) {
    throw new Error("Unlock the vault before checking existing files.");
  }
  const references = listed.flatMap((entry) => {
    const reference = metadataReference(entry);
    return reference ? [reference] : [];
  });
  const manifests = new Map(
    (references.length > 0
      ? await resolveMetadata(references, { signal, plans })
      : []
    ).map((result) => [result.nodeId, result]),
  );
  const planByNode = new Map(plans.map((plan) => [plan.nodeId, plan]));

  return mapWithConcurrency(
    listed,
    UPLOAD_TREE_DECRYPT_CONCURRENCY,
    async (entry): Promise<UploadTreeEntry> => {
      if (entry.e2eeState !== "encrypted") {
        return entry;
      }
      const resolved = manifests.get(entry.id);
      if (resolved) {
        if (resolved.status !== "ready") {
          throw new Error(
            "An existing encrypted item could not be read. Refresh the page, then upload the folder again.",
          );
        }
        if (resolved.manifest.entryType !== entry.entryType) {
          throw new Error("An encrypted file record has an invalid type.");
        }
        const plan = planByNode.get(entry.id);
        return {
          id: entry.id,
          entryType: entry.entryType,
          e2eeState: entry.e2eeState,
          name: resolved.manifest.name,
          recordVersion: entry.vaultRecordVersion as number,
          recordHash: resolved.recordHash,
          // Only the plan of exactly this record says which generation it is.
          ...(plan &&
          plan.recordHash === resolved.recordHash &&
          plan.recordVersion === entry.vaultRecordVersion
            ? { generationNumber: plan.generationNumber }
            : {}),
        };
      }
      // A listing without record identifiers still resolves entry by entry.
      if (!client) {
        throw new Error("Unlock the vault before checking existing files.");
      }
      const plan = await getVaultDownloadPlan(entry.id, signal);
      assertPlanAccess(plan, "owned");
      const opened = await client.openPlan(plan);
      if (opened.manifest.entryType !== entry.entryType) {
        throw new Error("An encrypted file record has an invalid type.");
      }
      return {
        ...entry,
        name: opened.manifest.name,
        generationNumber: plan.generationNumber,
        recordVersion: plan.recordVersion,
        recordHash: plan.recordHash,
      };
    },
  );
}

/** Several listings run at once, so one the API sheds for capacity waits. */
async function requestListingPage(
  url: string,
  signal: AbortSignal,
): Promise<UploadChildrenPage> {
  for (let attempt = 0; ; attempt += 1) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const response = await fetch(url, { signal });
    if (response.ok) return (await response.json()) as UploadChildrenPage;
    const message = (await response.text()).trim();
    if (
      ![429, 503].includes(response.status) ||
      attempt + 1 >= LISTING_ATTEMPTS
    ) {
      throw new Error(message || `Upload request failed (${response.status}).`);
    }
    await waitForUploadRetry(
      retryDelayMilliseconds(
        new UploadRequestError({
          message,
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
        }),
        attempt,
      ),
      signal,
    );
  }
}

function metadataReference(
  entry: UploadChildrenPage["entries"][number],
): VaultMetadataReference | null {
  if (
    entry.e2eeState !== "encrypted" ||
    !(typeof entry.parentId === "string" || entry.parentId === null) ||
    typeof entry.vaultRecordVersion !== "number" ||
    typeof entry.vaultRecordHash !== "string" ||
    typeof entry.vaultGenerationId !== "string"
  ) {
    return null;
  }
  return {
    nodeId: entry.id,
    access: "owned",
    parentId: entry.parentId,
    recordVersion: entry.vaultRecordVersion,
    recordHash: entry.vaultRecordHash,
    generationId: entry.vaultGenerationId,
  };
}
