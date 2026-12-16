import { prefetchArchiveEntries } from "@/features/archive/archive-entry-prefetch";
import {
  archivePercentage,
  readEncryptedArchiveFileStream,
  readLegacyArchiveFileStream,
} from "@/features/archive/archive-file-streams";
import {
  claimArchivePath,
  createStreamingZipDestination,
  normalizeArchiveSegment,
  parseArchiveTimestamp,
  triggerBlobDownload,
} from "@/features/archive/browser-archive";
import { archiveCompressionLevel } from "@/features/archive/compression-policy";
import { openDirectZip, pickArchiveFile } from "@/features/archive/direct-zip";
import type { OpenedEncryptedEntry } from "@/features/archive/encrypted-entry-prefetch";
import { createAnimationFrameProgressCoalescer } from "@/features/uploads/progress-coalescer";
import type {
  VaultDownloadPlan,
  VaultManifest,
} from "@/features/vault/protocol";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import { throwIfAborted } from "@/lib/abort";
import type { FolderArchiveEntry, FolderArchiveManifest } from "@/lib/api";

const ABORT_MESSAGE = "The folder download was canceled.";

const MAX_FOLDER_ARCHIVE_ENTRIES = 50_000;
const MAX_FOLDER_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;

export type FolderArchiveProgress = {
  label: string;
  percentage: number | null;
};

export type FolderArchiveRoot = {
  id: string;
  name: string;
  entryType: "folder";
  e2eeState: "legacy" | "staged" | "encrypted";
  updatedAt: string;
};

type VaultArchiveAccess = {
  state: string;
  client: VaultCryptoClient | null;
  requestUnlock(): void;
  openNode(
    nodeId: string,
    plan?: VaultDownloadPlan,
    signal?: AbortSignal,
  ): Promise<VaultManifest>;
  getDownloadPlans(
    nodeIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Array<VaultDownloadPlan | Error>>;
  isUnlocked(): boolean;
};

export async function downloadFolderArchive({
  folder,
  vault,
  signal,
  onProgress,
}: {
  folder: FolderArchiveRoot;
  vault: VaultArchiveAccess;
  signal?: AbortSignal;
  onProgress?(progress: FolderArchiveProgress): void;
}): Promise<void> {
  throwIfAborted(signal, ABORT_MESSAGE);
  const progress = onProgress
    ? createAnimationFrameProgressCoalescer(onProgress)
    : null;
  const reportProgress = (value: FolderArchiveProgress, immediate = false) =>
    progress?.publish(value, immediate);
  reportProgress({ label: "Reading folder tree…", percentage: null }, true);
  if (folder.e2eeState === "encrypted" && vault.state !== "unlocked") {
    vault.requestUnlock();
    throw new Error("Unlock the vault, then choose Download ZIP again.");
  }
  const [archiveManifest, rootManifest, handle] = await Promise.all([
    requestFolderArchiveManifest(folder.id, signal),
    folder.e2eeState === "encrypted" && vault.client
      ? getVaultDownloadPlan(folder.id, signal).then((plan) =>
          vault.openNode(folder.id, plan, signal),
        )
      : null,
    pickArchiveFile(`${normalizeArchiveSegment(folder.name)}.zip`),
  ]);
  throwIfAborted(signal, ABORT_MESSAGE);
  const encryptedEntries = archiveManifest.entries.filter(
    (entry) => entry.e2eeState === "encrypted",
  );
  const needsVault =
    folder.e2eeState === "encrypted" || encryptedEntries.length > 0;
  if (needsVault && vault.state !== "unlocked") {
    vault.requestUnlock();
    throw new Error("Unlock the vault, then choose Download ZIP again.");
  }
  if (needsVault && !vault.client) {
    throw new Error("The encrypted vault is not ready yet.");
  }

  const entriesById = new Map(
    archiveManifest.entries.map((entry) => [entry.id, entry]),
  );
  const namesById = new Map<string, string>();
  let rootName = folder.name;
  let decryptedNames = 0;
  let completedFiles = 0;
  let completedBytes = 0;
  const totalFiles = archiveManifest.entries.filter(
    (entry) => entry.entryType === "file",
  ).length;
  const totalEncryptedNames =
    encryptedEntries.length + (folder.e2eeState === "encrypted" ? 1 : 0);

  if (folder.e2eeState === "encrypted") {
    throwIfAborted(signal, ABORT_MESSAGE);
    throwIfAborted(signal, ABORT_MESSAGE);
    if (rootManifest?.entryType !== "folder") {
      throw new Error("The encrypted folder metadata is inconsistent.");
    }
    rootName = rootManifest.name;
    decryptedNames += 1;
    reportNameProgress(reportProgress, decryptedNames, totalEncryptedNames);
  }

  for (const entry of archiveManifest.entries) {
    if (entry.e2eeState !== "encrypted") namesById.set(entry.id, entry.name);
  }

  const archiveRoot = normalizeArchiveSegment(rootName);
  const claimedPaths = new Set<string>();
  claimArchivePath(claimedPaths, archiveRoot);
  const destination =
    (await openDirectZip(`${archiveRoot}.zip`, handle, signal)) ??
    (await createStreamingZipDestination({
      totalSourceBytes: archiveManifest.totalBytes,
    }));
  // Parent keys can be required to open children, so entries are opened in
  // the bounded parent-first order returned by the server, and file content
  // is requested a few entries ahead of the one currently being archived.
  const archiveEntries = prefetchArchiveEntries(archiveManifest.entries, {
    getPlans: (nodeIds, planSignal) =>
      vault.getDownloadPlans(nodeIds, planSignal),
    openNode: (nodeId, plan, openSignal) =>
      vault.openNode(nodeId, plan, openSignal),
    openSource: (entry, encrypted, sourceSignal) =>
      encrypted
        ? readEncryptedArchiveFileStream({
            entry,
            ...encrypted,
            client: vault.client,
            signal: sourceSignal,
            subject: "folder",
          })
        : readLegacyArchiveFileStream(entry, entry.name, sourceSignal),
    signal,
  });

  try {
    await destination.zipWriter.add(`${archiveRoot}/`, undefined, {
      directory: true,
      lastModDate: new Date(parseArchiveTimestamp(folder.updatedAt)),
      signal,
    });
    for (const [index, entry] of archiveManifest.entries.entries()) {
      throwIfAborted(signal, ABORT_MESSAGE);
      let encrypted: OpenedEncryptedEntry | undefined;
      const { opening, source } = archiveEntries.take(index);
      if (opening) {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const { manifest, plan } = await opening;
        throwIfAborted(signal, ABORT_MESSAGE);
        if (
          manifest.entryType !== entry.entryType ||
          manifest.parentId !== entry.parentId
        ) {
          throw new Error("The encrypted folder tree is inconsistent.");
        }
        namesById.set(entry.id, manifest.name);
        decryptedNames += 1;
        reportNameProgress(reportProgress, decryptedNames, totalEncryptedNames);
        encrypted = { manifest, plan };
      }

      const path = buildFolderArchivePath({
        entry,
        entriesById,
        namesById,
        rootFolderId: folder.id,
        archiveRoot,
      });
      claimArchivePath(claimedPaths, path);
      if (entry.entryType === "folder") {
        // ZIP entries must be serialized into one output stream.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await destination.zipWriter.add(`${path}/`, undefined, {
          directory: true,
          lastModDate: new Date(parseArchiveTimestamp(entry.updatedAt)),
          signal,
        });
        continue;
      }

      const resolvedName = namesById.get(entry.id) ?? "folder file";
      reportProgress({
        label: `Archiving ${resolvedName}…`,
        percentage: archivePercentage(
          completedBytes,
          archiveManifest.totalBytes,
        ),
      });
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const content = await source;
      // A ZIP writer has one ordered output stream, so entries are consumed
      // sequentially while each source remains backpressured.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await destination.zipWriter.add(path, content ?? undefined, {
        level:
          entry.sizeBytes <= 64 * 1024
            ? 0
            : archiveCompressionLevel({
                mode: "speed",
                path,
                mimeType: encrypted?.manifest.mimeType ?? entry.mimeType,
              }),
        lastModDate: new Date(parseArchiveTimestamp(entry.updatedAt)),
        signal,
        onprogress(processedBytes) {
          reportProgress({
            label: `Archiving ${resolvedName}…`,
            percentage: archivePercentage(
              completedBytes + processedBytes,
              archiveManifest.totalBytes,
            ),
          });
        },
      });
      completedBytes += entry.sizeBytes;
      completedFiles += 1;
      reportProgress({
        label: `Archived ${completedFiles} of ${totalFiles} files…`,
        percentage: archivePercentage(
          completedBytes,
          archiveManifest.totalBytes,
        ),
      });
    }

    await archiveEntries.close();
    throwIfAborted(signal, ABORT_MESSAGE);
    if (needsVault && !vault.isUnlocked()) {
      throw new DOMException(
        "The vault locked before the ZIP download completed.",
        "AbortError",
      );
    }
    const archive = await destination.close();
    throwIfAborted(signal, ABORT_MESSAGE);
    if (archive)
      triggerBlobDownload(archive, `${archiveRoot}.zip`, () =>
        destination.release(),
      );
    reportProgress({ label: "ZIP download ready", percentage: 100 }, true);
  } catch (error) {
    await archiveEntries.close(error);
    await destination.discard(error);
    throw error;
  } finally {
    progress?.cancel();
  }
}

export async function requestFolderArchiveManifest(
  folderId: string,
  signal?: AbortSignal,
): Promise<FolderArchiveManifest> {
  const response = await fetch(
    `/api/files/${encodeURIComponent(folderId)}/archive-manifest`,
    { signal, cache: "no-store" },
  );
  if (!response.ok) {
    const message = (await response.text()).trim();
    throw new Error(
      message || `Folder ZIP preparation failed (${response.status}).`,
    );
  }
  const value = (await response.json()) as Partial<FolderArchiveManifest>;
  if (
    value.rootId !== folderId ||
    !Array.isArray(value.entries) ||
    value.entries.length > MAX_FOLDER_ARCHIVE_ENTRIES ||
    !value.entries.every(isArchiveEntry) ||
    new Set(value.entries.map((entry) => entry.id)).size !==
      value.entries.length ||
    value.entries.some((entry) => entry.id === folderId) ||
    !Number.isSafeInteger(value.totalBytes) ||
    (value.totalBytes ?? -1) < 0 ||
    (value.totalBytes ?? 0) > MAX_FOLDER_ARCHIVE_BYTES ||
    value.entries
      .filter((entry) => entry.entryType === "file")
      .reduce((total, entry) => total + entry.sizeBytes, 0) !== value.totalBytes
  ) {
    throw new Error("The folder archive manifest is invalid.");
  }
  return value as FolderArchiveManifest;
}

export function buildFolderArchivePath({
  entry,
  entriesById,
  namesById,
  rootFolderId,
  archiveRoot,
}: {
  entry: FolderArchiveEntry;
  entriesById: Map<string, FolderArchiveEntry>;
  namesById: Map<string, string>;
  rootFolderId: string;
  archiveRoot: string;
}): string {
  const segments: string[] = [];
  const visited = new Set<string>();
  let current: FolderArchiveEntry | undefined = entry;

  while (current) {
    if (visited.has(current.id)) {
      throw new Error("The folder tree contains a cycle.");
    }
    visited.add(current.id);
    segments.unshift(
      normalizeArchiveSegment(namesById.get(current.id) ?? current.name),
    );
    if (current.parentId === rootFolderId) {
      return [archiveRoot, ...segments].join("/");
    }
    if (!current.parentId) break;
    current = entriesById.get(current.parentId);
  }

  throw new Error("A folder entry is outside the selected folder.");
}

function reportNameProgress(
  onProgress: ((progress: FolderArchiveProgress) => void) | undefined,
  completed: number,
  total: number,
): void {
  onProgress?.({
    label: `Decrypting ${completed} of ${total} names…`,
    percentage: total ? (completed / total) * 20 : 20,
  });
}

function isArchiveEntry(value: unknown): value is FolderArchiveEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<FolderArchiveEntry>;
  return (
    typeof entry.id === "string" &&
    entry.id.length > 0 &&
    typeof entry.name === "string" &&
    (typeof entry.mimeType === "string" || entry.mimeType === null) &&
    (entry.entryType === "file" || entry.entryType === "folder") &&
    typeof entry.parentId === "string" &&
    Number.isSafeInteger(entry.sizeBytes) &&
    (entry.sizeBytes ?? -1) >= 0 &&
    (entry.e2eeState === "legacy" ||
      entry.e2eeState === "staged" ||
      entry.e2eeState === "encrypted") &&
    typeof entry.updatedAt === "string" &&
    typeof entry.contentVersion === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(
      entry.contentVersion,
    ) &&
    (typeof entry.vaultGenerationId === "string" ||
      entry.vaultGenerationId === null) &&
    (typeof entry.vaultRecordHash === "string" ||
      entry.vaultRecordHash === null) &&
    (entry.e2eeState !== "encrypted" ||
      (typeof entry.vaultGenerationId === "string" &&
        entry.vaultGenerationId.length > 0 &&
        typeof entry.vaultRecordHash === "string" &&
        entry.vaultRecordHash.length > 0))
  );
}
