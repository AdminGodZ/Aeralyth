import type {
  VaultMetadataPlan,
  VaultMetadataReference,
} from "@/features/vault/protocol";
import type { VaultMetadataOpenResult } from "@/features/vault/vault-messages";
import type { VaultMetadataResolutionOptions } from "@/features/vault/vault-metadata-resolver";
import type { FileEntry, FolderBreadcrumb } from "@/lib/api";

type FilesPage = {
  entries: FileEntry[];
  breadcrumbs: FolderBreadcrumb[];
  nextCursor: string | null;
  hasMore: boolean;
  metadataPlans?: VaultMetadataPlan[];
};

export type ResolveMetadata = (
  references: VaultMetadataReference[],
  options?: VaultMetadataResolutionOptions,
) => Promise<VaultMetadataOpenResult[]>;

export type NamedNode = {
  id: string;
  name: string;
  entryType: "file" | "folder";
};

export type FolderContents = {
  /** The path from the top level down to this folder, with decrypted names. */
  path: Array<{ id: string; name: string }>;
  entries: NamedNode[];
};

const PAGE_SIZE = 100;
const MAX_PAGES = 200;
// One collator for every comparison: `localeCompare` with options builds a
// new one per call, which dominates the sort of a large folder.
const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

/**
 * Lists one of the owner's folders (null for the top level) with every name
 * decrypted. With `foldersOnly`, paging stops at the first file, because the
 * server lists folders first.
 */
export async function listFolderContents(
  folderId: string | null,
  resolveMetadata: ResolveMetadata,
  {
    foldersOnly = false,
    signal,
  }: { foldersOnly?: boolean; signal?: AbortSignal } = {},
): Promise<FolderContents> {
  const entries: FileEntry[] = [];
  const plans: VaultMetadataPlan[] = [];
  let breadcrumbs: FolderBreadcrumb[] | null = null;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const search = new URLSearchParams({
      view: "files",
      sort: "name",
      direction: "asc",
      limit: String(PAGE_SIZE),
      includePlans: "true",
      ...(folderId ? { folder: folderId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    // Each cursor comes from the page before it.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const response = await fetch(`/api/files?${search}`, {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (!response.ok) {
      throw new Error(
        response.status === 404
          ? "This folder no longer exists."
          : "The folder could not be opened.",
      );
    }
    const body = (await response.json()) as FilesPage;
    breadcrumbs ??= body.breadcrumbs;
    entries.push(...body.entries);
    plans.push(...(body.metadataPlans ?? []));
    const reachedFiles = body.entries.some(
      (entry) => entry.entryType === "file",
    );
    cursor = body.hasMore ? body.nextCursor : null;
    if (!cursor || (foldersOnly && reachedFiles)) break;
  }

  const crumbs = breadcrumbs ?? [];
  const references = [
    ...crumbs.flatMap((crumb, index) =>
      referenceOf(crumb, index > 0 ? crumbs[index - 1].id : null),
    ),
    ...entries.flatMap((entry) => referenceOf(entry, entry.parentId)),
  ];
  const results =
    references.length > 0
      ? await resolveMetadata(references, { signal, plans })
      : [];
  const names = new Map(
    results.flatMap((result) =>
      result.status === "ready" ? [[result.nodeId, result.manifest.name]] : [],
    ),
  );
  const nameOf = (node: { id: string; name: string; e2eeState: string }) =>
    node.e2eeState === "encrypted" ? (names.get(node.id) ?? null) : node.name;

  return {
    path: crumbs.map((crumb) => ({
      id: crumb.id,
      name: nameOf(crumb) ?? "Encrypted folder",
    })),
    entries: entries
      .filter((entry) => !foldersOnly || entry.entryType === "folder")
      .flatMap((entry) => {
        const name = nameOf(entry);
        return name === null
          ? []
          : [{ id: entry.id, name, entryType: entry.entryType }];
      })
      .sort((left, right) => nameCollator.compare(left.name, right.name)),
  };
}

function referenceOf(
  node: {
    id: string;
    e2eeState: string;
    vaultRecordHash: string | null;
    vaultRecordVersion: number | null;
    vaultGenerationId: string | null;
  },
  parentId: string | null,
): VaultMetadataReference[] {
  if (
    node.e2eeState !== "encrypted" ||
    node.vaultRecordHash === null ||
    node.vaultRecordVersion === null ||
    node.vaultGenerationId === null
  ) {
    return [];
  }
  return [
    {
      nodeId: node.id,
      parentId,
      recordVersion: node.vaultRecordVersion,
      recordHash: node.vaultRecordHash,
      generationId: node.vaultGenerationId,
    },
  ];
}
