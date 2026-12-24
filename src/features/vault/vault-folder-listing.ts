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

export type FolderListing = {
  /**
   * The path and the subfolders. The server lists folders first, so this
   * settles at the first page that reaches a file.
   */
  readonly folders: Promise<FolderContents>;
  /** `folders` once it has settled, for rendering without a loading state. */
  readonly settledFolders: FolderContents | null;
  /**
   * Every entry in the folder. Continues after the pages `folders` read, so
   * asking for both costs no page twice.
   */
  all(): Promise<FolderContents>;
};

/**
 * Lists one of the owner's folders (null for the top level) with every name
 * decrypted. Each page's names are opened while the next page is fetched.
 */
export function openFolderListing(
  folderId: string | null,
  resolveMetadata: ResolveMetadata,
  signal?: AbortSignal,
): FolderListing {
  const pages: Array<Promise<NamedPage>> = [];
  let cursor: string | null = null;
  let finished = false;

  async function readPages(untilFile: boolean): Promise<void> {
    while (!finished) {
      // Each cursor comes from the page before it.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const page = await fetchPage(folderId, cursor, signal);
      const named = namePage(page, resolveMetadata, signal);
      // A failure is reported by whoever awaits the names below.
      named.catch(() => undefined);
      pages.push(named);
      cursor = page.hasMore ? page.nextCursor : null;
      finished = !cursor || pages.length >= MAX_PAGES;
      if (
        untilFile &&
        page.entries.some(({ entryType }) => entryType === "file")
      )
        return;
    }
  }

  async function contents(foldersOnly: boolean): Promise<FolderContents> {
    const named = await Promise.all(pages);
    return {
      path: named[0].path,
      entries: named
        .flatMap((page) => page.entries)
        .filter((entry) => !foldersOnly || entry.entryType === "folder")
        .sort((left, right) => nameCollator.compare(left.name, right.name)),
    };
  }

  let settledFolders: FolderContents | null = null;
  const folders = readPages(true)
    .then(() => contents(true))
    .then((result) => {
      settledFolders = result;
      return result;
    });
  folders.catch(() => undefined);
  let all: Promise<FolderContents> | null = null;

  return {
    folders,
    get settledFolders() {
      return settledFolders;
    },
    all() {
      if (!all) {
        all = folders.then(() => readPages(false)).then(() => contents(false));
        all.catch(() => undefined);
      }
      return all;
    },
  };
}

async function fetchPage(
  folderId: string | null,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<FilesPage> {
  const search = new URLSearchParams({
    view: "files",
    sort: "name",
    direction: "asc",
    limit: String(PAGE_SIZE),
    includePlans: "true",
    ...(folderId ? { folder: folderId } : {}),
    ...(cursor ? { cursor } : {}),
  });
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
  return (await response.json()) as FilesPage;
}

type NamedPage = FolderContents;

async function namePage(
  { breadcrumbs, entries, metadataPlans }: FilesPage,
  resolveMetadata: ResolveMetadata,
  signal?: AbortSignal,
): Promise<NamedPage> {
  const references = [
    ...breadcrumbs.flatMap((crumb, index) =>
      referenceOf(crumb, index > 0 ? breadcrumbs[index - 1].id : null),
    ),
    ...entries.flatMap((entry) => referenceOf(entry, entry.parentId)),
  ];
  const results =
    references.length > 0
      ? await resolveMetadata(references, {
          signal,
          plans: metadataPlans ?? [],
        })
      : [];
  const names = new Map(
    results.flatMap((result) =>
      result.status === "ready" ? [[result.nodeId, result.manifest.name]] : [],
    ),
  );
  const nameOf = (node: { id: string; name: string; e2eeState: string }) =>
    node.e2eeState === "encrypted" ? (names.get(node.id) ?? null) : node.name;

  return {
    path: breadcrumbs.map((crumb) => ({
      id: crumb.id,
      name: nameOf(crumb) ?? "Encrypted folder",
    })),
    entries: entries.flatMap((entry) => {
      const name = nameOf(entry);
      return name === null
        ? []
        : [{ id: entry.id, name, entryType: entry.entryType }];
    }),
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
      access: "owned",
      parentId,
      recordVersion: node.vaultRecordVersion,
      recordHash: node.vaultRecordHash,
      generationId: node.vaultGenerationId,
    },
  ];
}
