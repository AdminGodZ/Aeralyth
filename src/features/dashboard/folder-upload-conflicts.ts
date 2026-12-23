import { WeightedSemaphore } from "@/features/vault/bounded-async";
import { baseName, parentDirectory } from "@/lib/paths";

/**
 * Existing folders listed side by side. The API runs two listings per user and
 * admits sixteen before it sheds one, so six keep its workers busy across the
 * round trip and leave most of the queue to browsing in the same session.
 */
export const UPLOAD_TREE_REQUEST_CONCURRENCY = 6;

export type UploadTreeEntry = {
  id: string;
  name: string;
  entryType: "file" | "folder";
  e2eeState: "legacy" | "staged" | "encrypted";
  generationNumber?: number;
  recordVersion?: number;
  recordHash?: string;
};

export type ExistingUploadNode = UploadTreeEntry;

export type FolderUploadResolution = {
  existingFolders: Map<string, ExistingUploadNode>;
  replacementFiles: Map<string, ExistingUploadNode>;
  conflictPaths: string[];
};

export class UploadPathConflictError extends Error {
  constructor(path: string, reason: "type" | "ambiguous") {
    super(
      reason === "type"
        ? `“${path}” already exists as a different item type. Rename it before uploading this folder.`
        : `More than one existing item matches “${path}”. Rename the duplicates before uploading this folder.`,
    );
    this.name = "UploadPathConflictError";
  }
}

export async function resolveFolderUploadConflicts({
  relativePaths,
  parentFolderId,
  loadChildren,
}: {
  relativePaths: string[];
  parentFolderId: string | null;
  loadChildren(parentId: string | null): Promise<UploadTreeEntry[]>;
}): Promise<FolderUploadResolution> {
  const filePaths = Array.from(
    new Set(
      relativePaths.flatMap((path) => {
        const normalized = normalizeUploadPath(path);
        return normalized ? [normalized] : [];
      }),
    ),
  );
  const selected = groupPathsByParent(filePaths);
  const existingFolders = new Map<string, ExistingUploadNode>();
  const replacementFiles = new Map<string, ExistingUploadNode>();
  const treeRequestSlots = new WeightedSemaphore(
    UPLOAD_TREE_REQUEST_CONCURRENCY,
  );
  let failed = false;

  // Each existing folder is listed once and everything selected directly
  // inside it is matched from that listing. Its matched subfolders follow at
  // once, without waiting for the rest of their level.
  async function resolveContents(
    folderPath: string,
    folderId: string | null,
  ): Promise<void> {
    const contents = selected.get(folderPath);
    if (!contents) return;
    const release = await treeRequestSlots.acquire();
    let children: Map<string, UploadTreeEntry[]>;
    try {
      // A conflict elsewhere already decided the upload; stop listing.
      if (failed) return;
      children = indexChildren(await loadChildren(folderId));
    } finally {
      release();
    }

    const matchedFolders: [path: string, id: string][] = [];
    for (const path of contents.folders) {
      const match = uniqueMatch(children, baseName(path), path);
      if (!match) continue;
      if (match.entryType !== "folder") {
        throw new UploadPathConflictError(path, "type");
      }
      existingFolders.set(path, match);
      matchedFolders.push([path, match.id]);
    }
    for (const path of contents.files) {
      const match = uniqueMatch(children, baseName(path), path);
      if (!match) continue;
      if (match.entryType !== "file") {
        throw new UploadPathConflictError(path, "type");
      }
      replacementFiles.set(path, match);
    }
    await Promise.all(
      matchedFolders.map(([path, id]) => resolveContents(path, id)),
    );
  }
  try {
    await resolveContents("", parentFolderId);
  } catch (error) {
    failed = true;
    throw error;
  }

  return {
    existingFolders,
    replacementFiles,
    conflictPaths: Array.from(replacementFiles.keys()).sort((left, right) =>
      left.localeCompare(right),
    ),
  };
}

export function normalizeUploadPath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .filter((component) => component && component !== ".")
    .join("/");
}

type SelectedContents = { folders: string[]; files: string[] };

/** The selected files and folders directly inside each selected folder. */
function groupPathsByParent(
  filePaths: string[],
): Map<string, SelectedContents> {
  const groups = new Map<string, SelectedContents>();
  const contentsOf = (folderPath: string): SelectedContents => {
    const existing = groups.get(folderPath);
    if (existing) return existing;
    const contents: SelectedContents = { folders: [], files: [] };
    groups.set(folderPath, contents);
    if (folderPath) {
      contentsOf(parentDirectory(folderPath)).folders.push(folderPath);
    }
    return contents;
  };
  for (const filePath of filePaths) {
    contentsOf(parentDirectory(filePath)).files.push(filePath);
  }
  return groups;
}

function indexChildren(entries: UploadTreeEntry[]) {
  const index = new Map<string, UploadTreeEntry[]>();
  for (const entry of entries) {
    const key = comparableName(entry.name);
    const matches = index.get(key);
    if (matches) {
      matches.push(entry);
    } else {
      index.set(key, [entry]);
    }
  }
  return index;
}

function uniqueMatch(
  children: Map<string, UploadTreeEntry[]>,
  name: string,
  path: string,
) {
  const matches = children.get(comparableName(name)) ?? [];
  if (matches.length > 1) {
    throw new UploadPathConflictError(path, "ambiguous");
  }
  return matches[0];
}

function comparableName(name: string) {
  return name.normalize("NFC").toLocaleLowerCase();
}
