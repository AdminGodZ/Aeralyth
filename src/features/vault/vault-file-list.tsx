"use client";

import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  Copy,
  Download,
  Ellipsis,
  FileArchive,
  FileText,
  Folder,
  FolderInput,
  ImageIcon,
  Link2,
  ListFilter,
  LockKeyhole,
  Pencil,
  RotateCcw,
  Share2,
  Star,
  Trash2,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { IntentLink, LinkPendingIndicator } from "@/components/intent-link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type DownloadProgress,
  DownloadProgressPanel,
} from "@/features/files/download-progress-panel";
import { applyFileListOverlay } from "@/features/realtime/file-list-overlay";
import {
  useFolderWatch,
  useRealtimeMutation,
} from "@/features/realtime/realtime-provider";
import { mapWithConcurrency } from "@/features/vault/bounded-async";
import {
  clipboardWriteSupported,
  copyFileToClipboard,
  copyKindOf,
} from "@/features/vault/copy-to-clipboard";
import {
  downloadEncryptedFile,
  safeDownloadName,
} from "@/features/vault/encrypted-download";
import {
  cachedPreviewForDownload,
  canPreview,
  MAX_PREVIEW_LOOKAHEAD_BYTES,
  type PreviewKind,
  type PreviewVault,
  prefetchPreview,
  previewKindOf,
  previewStreams,
  readPreview,
  warmPreview,
} from "@/features/vault/file-preview";
import {
  FilePreviewDialog,
  PreviewVaultContext,
} from "@/features/vault/file-preview-dialog";
import { MoveDialog } from "@/features/vault/move-dialog";
import type {
  VaultAccess,
  VaultDownloadPlan,
  VaultMetadataPlan,
  VaultMetadataReference,
} from "@/features/vault/protocol";
import { RenameDialog } from "@/features/vault/rename-dialog";
import {
  type FileTreeMutation,
  getVaultDownloadPlan,
  mutateFileTree,
  mutateFileTrees,
} from "@/features/vault/vault-api";
import { removeEncryptedSelections } from "@/features/vault/vault-list-selection";
import type { VaultMetadataOpenResult } from "@/features/vault/vault-messages";
import {
  markVaultFolderClick,
  recordVaultMetadataPerformance,
  vaultPerformanceNow,
} from "@/features/vault/vault-metadata-performance";
import { moveVaultNode } from "@/features/vault/vault-move";
import {
  isMoveDrag,
  MOVE_DROP_EVENT,
  type MoveDropDetail,
  readMoveDrag,
  writeMoveDrag,
} from "@/features/vault/vault-move-drag";
import { MovePreparation } from "@/features/vault/vault-move-preparation";
import {
  getVaultNamePresentation,
  type VaultNamePresentation,
  type VaultNameResolution,
} from "@/features/vault/vault-name-presentation";
import { VaultOutdatedNotice } from "@/features/vault/vault-outdated-notice";
import { useVault, VAULT_LOCKING_EVENT } from "@/features/vault/vault-provider";
import { renameVaultNode } from "@/features/vault/vault-rename";
import { isAbortError } from "@/lib/abort";
import type { FileEntry, FileSort, FileSortDirection } from "@/lib/api";
import { triggerBlobDownload } from "@/lib/browser-download";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

// Both share dialogs only mount once a share action is chosen, so their code
// (react-day-picker, date-fns and the vault sharing flow) stays out of the file
// list chunk. Hover or focus on a share action warms the matching chunk.
const ShareLinkDialog = dynamic(
  () =>
    import("@/features/sharing/share-link-dialog").then(
      (module) => module.ShareLinkDialog,
    ),
  { ssr: false },
);
const VaultShareDialog = dynamic(
  () =>
    import("@/features/vault/vault-share-dialog").then(
      (module) => module.VaultShareDialog,
    ),
  { ssr: false },
);

function preloadShareDialog(entry: FileEntry) {
  // A failed warm-up is not surfaced; opening the dialog retries the chunk.
  const preload =
    entry.e2eeState === "encrypted"
      ? import("@/features/vault/vault-share-dialog")
      : import("@/features/sharing/share-link-dialog");
  preload.catch(() => undefined);
}

type ResolvedEntry = FileEntry & {
  resolved: boolean;
  metadataStatus: VaultNamePresentation["status"];
  /** The decrypted media type, when the manifest names one. */
  mimeType: string | null;
  /** How the file opens in the browser, or null when it only downloads. */
  previewKind: PreviewKind | null;
};

type ResolvedMetadata =
  | {
      status: "ready";
      name: string;
      kind: string;
      mimeType: string | null;
      sizeBytes: number;
      sourceRecordHash: string;
    }
  | { status: "unavailable"; sourceRecordHash: string };

type FavoriteResponse = {
  favorite: boolean;
};

type DownloadSession = {
  entryId: string;
  fileName: string;
  kind: "file" | "folder";
  progress: DownloadProgress;
};

/**
 * Moves published at once. The server admits a few vault writes per user and
 * takes an owner's moves one by one, so this only hides the round trips. It
 * matches the publish lane in vault-api.
 */
const MOVE_CONCURRENCY = 2;

/** How long the pointer rests on a file before its plan is fetched. */
const PREVIEW_REST_MS = 80;

// One collator for the whole sort: `localeCompare` with options builds a new
// one for every comparison.
const fileNameCollator = new Intl.Collator(undefined, { sensitivity: "base" });

const fileDateFormatter = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeZone: "UTC",
});

type VaultFileListProps = {
  entries: FileEntry[];
  /** Metadata plans delivered in the same response as `entries`. */
  metadataPlans?: VaultMetadataPlan[];
  sectionKey: string;
  csrfToken: string;
  currentUserId: string;
  currentFolderId: string | null;
  initialSort?: FileSort;
  initialDirection?: FileSortDirection;
};

export function VaultFileList(props: VaultFileListProps) {
  const { cancelDownload, downloadSession, viewProps } =
    useVaultFileListController(props);

  return (
    <>
      <VaultFileListView {...viewProps} />
      {downloadSession ? (
        <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-end sm:right-6 sm:bottom-6 sm:left-auto">
          <div className="pointer-events-auto">
            <DownloadProgressPanel
              fileName={downloadSession.fileName}
              kind={downloadSession.kind}
              progress={downloadSession.progress}
              onCancel={cancelDownload}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

function useVaultFileListController({
  entries,
  metadataPlans,
  sectionKey,
  csrfToken,
  currentUserId,
  currentFolderId,
  initialSort,
  initialDirection,
}: VaultFileListProps) {
  const vault = useVault();
  // Rows under "Shared with me" open through a share. Everywhere else a listed
  // item has to be the account's own.
  const access: VaultAccess = sectionKey === "shared" ? "shared" : "owned";
  const openVaultNode = vault.openNode;
  const openNode = useCallback(
    (nodeId: string, plan?: VaultDownloadPlan, signal?: AbortSignal) =>
      openVaultNode(nodeId, plan, signal, access),
    [access, openVaultNode],
  );
  const previewVault = useMemo(
    () => ({ client: vault.client, openNode }),
    [openNode, vault.client],
  );
  const beginRealtimeMutation = useRealtimeMutation();
  const watchFolder = useFolderWatch();
  const movePreparation = useMemo(
    () =>
      new MovePreparation(
        vault.resolveMetadata,
        vault.getDownloadPlans,
        watchFolder,
      ),
    [vault.getDownloadPlans, vault.resolveMetadata, watchFolder],
  );
  useEffect(() => () => movePreparation.clear(), [movePreparation]);
  const optimisticRemoved = useRef(new Set<string>());
  const optimisticFavorites = useRef(new Map<string, boolean>());
  const [localEntries, setLocalEntries] = useState(entries);
  const [resolved, setResolved] = useState<Record<string, ResolvedMetadata>>(
    {},
  );
  const [sharedValidatedSource, setSharedValidatedSource] = useState<{
    entries: FileEntry[];
    folderId: string | null;
  } | null>(null);
  const [sort, setSort] = useState<FileSort>(initialSort ?? "name");
  const [direction, setDirection] = useState<FileSortDirection>(
    initialDirection ?? (initialSort === "name" ? "asc" : "desc"),
  );
  const [downloadId, setDownloadId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadSession, setDownloadSession] =
    useState<DownloadSession | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const activeDownloadIdRef = useRef<string | null>(null);
  const metadataCommitStartedAtRef = useRef<number | null>(null);
  const vaultStateRef = useRef(vault.state);
  const [favoriteError, setFavoriteError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mutationBusyRef = useRef(false);
  const [mutationBusy, setMutationBusy] = useState(false);
  const favoritePendingIdsRef = useRef<Set<string> | null>(null);
  if (favoritePendingIdsRef.current === null) {
    favoritePendingIdsRef.current = new Set();
  }
  const favoritePendingIds = favoritePendingIdsRef.current;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [shareEntry, setShareEntry] = useState<ResolvedEntry | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [renameEntry, setRenameEntry] = useState<ResolvedEntry | null>(null);
  const [moveTargets, setMoveTargets] = useState<ResolvedEntry[] | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<{
    tone: "status" | "alert";
    text: string;
  } | null>(null);
  const copyNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  // Ids being dragged; drag data itself is unreadable until the drop.
  const draggingIdsRef = useRef<Set<string> | null>(null);

  // localEntries is an optimistic overlay; server refreshes replace its base.
  // react-doctor-disable-next-line react-doctor/no-mirror-prop-effect
  useEffect(() => {
    setLocalEntries(
      applyFileListOverlay(
        entries,
        optimisticRemoved.current,
        optimisticFavorites.current,
        sectionKey === "favorites",
      ),
    );
    const availableIds = new Set(entries.map((entry) => entry.id));
    setSelectedIds((current) => {
      const next = new Set(
        [...current].filter((entryId) => availableIds.has(entryId)),
      );
      return next.size === current.size ? current : next;
    });
  }, [entries, sectionKey]);

  useEffect(
    () => () => {
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const cancelForLock = () => {
      vaultStateRef.current = "locked";
      downloadAbortRef.current?.abort();
      setDownloadSession(null);
      setPreviewId(null);
      setRenameEntry((current) =>
        current?.e2eeState === "encrypted" ? null : current,
      );
      setMoveTargets(null);
    };
    window.addEventListener(VAULT_LOCKING_EVENT, cancelForLock);
    return () => window.removeEventListener(VAULT_LOCKING_EVENT, cancelForLock);
  }, []);

  useEffect(() => {
    vaultStateRef.current = vault.state;
    if (vault.state === "unlocked") return;
    downloadAbortRef.current?.abort();
    setDownloadSession(null);
  }, [vault.state]);

  useEffect(() => {
    const startedAt = metadataCommitStartedAtRef.current;
    if (startedAt === null) return;
    metadataCommitStartedAtRef.current = null;
    recordVaultMetadataPerformance("react_commit", startedAt, {
      readyCount: Object.keys(resolved).length,
    });
  }, [resolved]);

  useEffect(() => {
    if (vault.state !== "unlocked") {
      setSharedValidatedSource(null);
      setResolved((current) =>
        Object.keys(current).length === 0 ? current : {},
      );
      setShareEntry((current) =>
        current?.e2eeState === "encrypted" ? null : current,
      );
      setPreviewId(null);
      setRenameEntry((current) =>
        current?.e2eeState === "encrypted" ? null : current,
      );
      setSelectedIds((current) => removeEncryptedSelections(current, entries));
      return;
    }
    const controller = new AbortController();
    let canceled = false;
    if (sectionKey === "shared") setSharedValidatedSource(null);
    void (async () => {
      const next: Record<string, ResolvedMetadata> = {};
      const references = entries.flatMap((entry) => {
        if (entry.e2eeState !== "encrypted") return [];
        const reference = entryMetadataReference(entry, access);
        if (!reference) {
          next[entry.id] = {
            status: "unavailable",
            sourceRecordHash: entry.vaultRecordHash ?? "missing",
          };
          return [];
        }
        return [reference];
      });
      const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
      const metadataFromResults = (
        results: Awaited<ReturnType<typeof vault.resolveMetadata>>,
      ): Record<string, ResolvedMetadata> =>
        Object.fromEntries(
          results.flatMap((result) => {
            const entry = entriesById.get(result.nodeId);
            if (!entry || result.recordHash !== entry.vaultRecordHash)
              return [];
            return [[result.nodeId, metadataFromResult(result)]];
          }),
        );
      try {
        if (sectionKey === "files" || sectionKey === "shared") {
          vault.rememberFolderMetadata(currentFolderId, sectionKey, references);
        }
        // Plans from the listing's own response stand in for a metadata-plans
        // request, and for a shared listing they are its server validation.
        const results = await vault.resolveMetadata(references, {
          signal: controller.signal,
          requireServerValidation: sectionKey === "shared",
          plans: metadataPlans,
          onCached(cached) {
            if (canceled) return;
            metadataCommitStartedAtRef.current ??= vaultPerformanceNow();
            setResolved((current) => ({
              ...current,
              ...metadataFromResults(cached),
            }));
          },
          onPriority(priority) {
            if (canceled) return;
            if (sectionKey === "shared") {
              setSharedValidatedSource({ entries, folderId: currentFolderId });
            }
            metadataCommitStartedAtRef.current ??= vaultPerformanceNow();
            setResolved((current) => ({
              ...current,
              ...metadataFromResults(priority),
            }));
          },
        });
        if (sectionKey === "shared" && !canceled) {
          setSharedValidatedSource({ entries, folderId: currentFolderId });
        }
        Object.assign(next, metadataFromResults(results));
      } catch {
        if (controller.signal.aborted) return;
        for (const reference of references) {
          next[reference.nodeId] = {
            status: "unavailable",
            sourceRecordHash: reference.recordHash,
          };
        }
      }
      if (!canceled) {
        metadataCommitStartedAtRef.current ??= vaultPerformanceNow();
        setResolved(next);
      }
    })();
    return () => {
      canceled = true;
      controller.abort();
    };
  }, [
    access,
    currentFolderId,
    entries,
    metadataPlans,
    sectionKey,
    vault.rememberFolderMetadata,
    vault.resolveMetadata,
    vault.state,
  ]);

  const references = useMemo(
    () =>
      localEntries.flatMap((entry) => {
        if (entry.e2eeState !== "encrypted") return [];
        const reference = entryMetadataReference(entry, access);
        return reference ? [reference] : [];
      }),
    [access, localEntries],
  );

  // Names already decrypted in memory render on the first paint instead of a
  // skeleton; the effect above still resolves misses and re-validates. Shared
  // views must not show a name before the server re-validates the grant.
  const peeked = useMemo((): Record<string, ResolvedMetadata> => {
    if (sectionKey === "shared") return {};
    return Object.fromEntries(
      vault
        .peekMetadata(references)
        .map((result) => [result.nodeId, metadataFromResult(result)]),
    );
  }, [references, sectionKey, vault.peekMetadata]);

  const displayed = useMemo(() => {
    const values = localEntries.map((entry) => {
      if (entry.e2eeState !== "encrypted") {
        return {
          ...entry,
          updatedMs: sort === "updated" ? Date.parse(entry.updatedAt) : 0,
          resolved: true,
          metadataStatus: "ready" as const,
          mimeType: null,
          previewKind:
            entry.entryType === "file" ? previewKindOf(entry.name, null) : null,
        };
      }

      const storedMetadata =
        resolved[entry.id]?.sourceRecordHash === entry.vaultRecordHash
          ? resolved[entry.id]
          : peeked[entry.id];
      const sharedMetadataValidated =
        sectionKey !== "shared" ||
        (sharedValidatedSource?.entries === entries &&
          sharedValidatedSource.folderId === currentFolderId);
      const currentMetadata =
        sharedMetadataValidated &&
        entry.vaultRecordHash !== null &&
        storedMetadata?.sourceRecordHash === entry.vaultRecordHash
          ? storedMetadata
          : undefined;
      const resolution: VaultNameResolution | undefined =
        currentMetadata?.status === "ready"
          ? { status: "ready", name: currentMetadata.name }
          : currentMetadata?.status === "unavailable"
            ? { status: "unavailable" }
            : undefined;
      const presentation = getVaultNamePresentation({
        node: entry,
        unlocked: vault.state === "unlocked",
        unlocking: vault.state === "unlocking",
        resolution,
      });

      return {
        ...entry,
        updatedMs: sort === "updated" ? Date.parse(entry.updatedAt) : 0,
        name: presentation.name ?? "",
        kind:
          currentMetadata?.status === "ready"
            ? currentMetadata.kind
            : entry.entryType === "folder"
              ? "Folder"
              : presentation.status === "locked"
                ? "Locked"
                : presentation.status === "unavailable"
                  ? "Unavailable"
                  : "",
        sizeBytes:
          currentMetadata?.status === "ready"
            ? currentMetadata.sizeBytes
            : entry.sizeBytes,
        resolved: presentation.status === "ready",
        metadataStatus: presentation.status,
        mimeType:
          currentMetadata?.status === "ready" ? currentMetadata.mimeType : null,
        previewKind:
          entry.entryType === "file" && currentMetadata?.status === "ready"
            ? previewKindOf(currentMetadata.name, currentMetadata.mimeType)
            : null,
      };
    });
    return values.sort((left, right) => {
      if (left.entryType !== right.entryType)
        return left.entryType === "folder" ? -1 : 1;
      if (
        (sort === "name" || sort === "size") &&
        left.resolved !== right.resolved
      ) {
        return left.resolved ? -1 : 1;
      }
      let comparison = 0;
      if (sort === "name") {
        comparison =
          left.resolved && right.resolved
            ? fileNameCollator.compare(left.name, right.name)
            : left.id.localeCompare(right.id);
      }
      if (sort === "size")
        comparison =
          left.resolved && right.resolved
            ? left.sizeBytes - right.sizeBytes
            : left.id.localeCompare(right.id);
      if (sort === "updated") comparison = left.updatedMs - right.updatedMs;
      if (comparison === 0) comparison = left.id.localeCompare(right.id);
      return direction === "asc" ? comparison : -comparison;
    });
  }, [
    currentFolderId,
    direction,
    entries,
    localEntries,
    peeked,
    resolved,
    sectionKey,
    sharedValidatedSource,
    sort,
    vault.state,
  ]);

  function changeSort(field: FileSort): void {
    if (sort === field) {
      setDirection((current) => (current === "asc" ? "desc" : "asc"));
    } else {
      setSort(field);
      setDirection(field === "name" ? "asc" : "desc");
    }
  }

  function setEntrySelected(entryId: string, selected: boolean): void {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }

  function setAllDisplayedSelected(selected: boolean): void {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const entry of displayed) {
        if (selected && entry.resolved) next.add(entry.id);
        else next.delete(entry.id);
      }
      return next;
    });
  }

  async function toggleFavorite(entry: ResolvedEntry): Promise<void> {
    if (favoritePendingIds.has(entry.id)) return;

    const nextFavorite = !entry.favorite;
    const endRealtimeMutation = beginRealtimeMutation();
    optimisticFavorites.current.set(entry.id, nextFavorite);
    const originalEntry: FileEntry = entry;
    setFavoriteError(null);
    favoritePendingIds.add(entry.id);
    setLocalEntries((current) =>
      sectionKey === "favorites" && !nextFavorite
        ? current.filter((candidate) => candidate.id !== entry.id)
        : current.map((candidate) =>
            candidate.id === entry.id
              ? { ...candidate, favorite: nextFavorite }
              : candidate,
          ),
    );

    try {
      const favorite = await requestFavorite(entry.id, csrfToken, nextFavorite);
      setLocalEntries((current) =>
        sectionKey === "favorites" && !favorite
          ? current.filter((candidate) => candidate.id !== entry.id)
          : current.map((candidate) =>
              candidate.id === entry.id
                ? { ...candidate, favorite }
                : candidate,
            ),
      );
    } catch (failure) {
      optimisticFavorites.current.delete(entry.id);
      setLocalEntries((current) => {
        if (current.some((candidate) => candidate.id === entry.id)) {
          return current.map((candidate) =>
            candidate.id === entry.id ? originalEntry : candidate,
          );
        }
        return [...current, originalEntry];
      });
      setFavoriteError(
        failure instanceof Error
          ? failure.message
          : "The favorite could not be updated.",
      );
    } finally {
      favoritePendingIds.delete(entry.id);
      endRealtimeMutation();
    }
  }

  async function mutateEntries(
    targets: ResolvedEntry[],
    mutation: FileTreeMutation,
  ): Promise<void> {
    // Only a running move holds these back. Deleting or restoring one item
    // after another does not wait for the previous request: each call removes
    // its rows at once, and the requests queue in the vault's recursive lane.
    if (targets.length === 0 || mutationBusyRef.current) return;

    const endRealtimeMutation = beginRealtimeMutation();
    for (const entry of targets) optimisticRemoved.current.add(entry.id);

    const targetIds = new Set(targets.map((entry) => entry.id));
    setDeleteError(null);
    setLocalEntries((current) =>
      current.filter((entry) => !targetIds.has(entry.id)),
    );
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const entryId of targetIds) next.delete(entryId);
      return next;
    });

    const failed: ResolvedEntry[] = [];
    try {
      // One request applies every small selected tree in one transaction.
      const entriesById = new Map(targets.map((entry) => [entry.id, entry]));
      const batch = await mutateFileTrees(
        targets.map((entry) => entry.id),
        mutation,
        csrfToken,
      );
      for (const entryId of batch.missing) {
        const entry = entriesById.get(entryId);
        if (entry) failed.push(entry);
      }
      // Large trees keep their durable job and its progress polling.
      for (const entryId of batch.deferred) {
        const entry = entriesById.get(entryId);
        if (!entry) continue;
        try {
          // Recursive metadata mutations share one backend lane per user.
          // react-doctor-disable-next-line react-doctor/async-await-in-loop
          await mutateFileTree(entry.id, mutation, csrfToken);
        } catch {
          failed.push(entry);
        }
      }
    } finally {
      endRealtimeMutation();
    }
    if (failed.length === 0) return;

    const failedIds = new Set(failed.map((entry) => entry.id));
    for (const entryId of failedIds) optimisticRemoved.current.delete(entryId);
    setLocalEntries((current) => [
      ...current,
      ...failed.filter(
        (entry) => !current.some((candidate) => candidate.id === entry.id),
      ),
    ]);
    setSelectedIds((current) => new Set([...current, ...failedIds]));
    const action =
      mutation === "trash"
        ? "moved to Trash"
        : mutation === "restore"
          ? "restored"
          : "permanently deleted";
    setDeleteError(
      failed.length === 1
        ? `The item could not be ${action}.`
        : `${failed.length} items could not be ${action}.`,
    );
  }

  // The rename dialog is open for as long as typing takes, which is ample
  // time to read the item's plan and open its key. Saving then costs the one
  // request that publishes the new name.
  const renameWarmPlanRef = useRef<{
    entryId: string;
    plan: Promise<VaultDownloadPlan>;
  } | null>(null);
  function changeRenameEntry(entry: ResolvedEntry | null): void {
    setRenameEntry(entry);
    renameWarmPlanRef.current = null;
    if (entry?.e2eeState !== "encrypted" || vault.state !== "unlocked") return;
    const plan = getVaultDownloadPlan(entry.id);
    renameWarmPlanRef.current = { entryId: entry.id, plan };
    plan
      .then((ready) => vault.openNode(entry.id, ready))
      .catch(() => undefined);
  }

  async function rename(entry: ResolvedEntry, name: string): Promise<void> {
    const endRealtimeMutation = beginRealtimeMutation();
    try {
      if (entry.e2eeState === "encrypted") {
        if (!vault.client || vault.state !== "unlocked") {
          vault.requestUnlock();
          throw new Error("Unlock the vault to rename encrypted items.");
        }
        const warm = renameWarmPlanRef.current;
        renameWarmPlanRef.current = null;
        const { published, manifest } = await renameVaultNode(
          { client: vault.client, csrfToken, openNode: vault.openNode },
          entry.id,
          name,
          undefined,
          warm?.entryId === entry.id ? warm.plan : undefined,
        );
        // The listing shows the new record at once; the realtime refresh that
        // follows carries the same record hash.
        setLocalEntries((current) =>
          current.map((candidate) =>
            candidate.id === entry.id
              ? {
                  ...candidate,
                  vaultRecordHash: published.recordHash,
                  vaultRecordVersion: published.recordVersion,
                }
              : candidate,
          ),
        );
        setResolved((current) => ({
          ...current,
          [entry.id]: metadataFromResult({
            status: "ready",
            nodeId: entry.id,
            recordHash: published.recordHash,
            access: "owned",
            manifest,
          }),
        }));
        return;
      }
      const renamed = await requestLegacyRename(entry.id, name, csrfToken);
      setLocalEntries((current) =>
        current.map((candidate) =>
          candidate.id === entry.id
            ? { ...candidate, name: renamed }
            : candidate,
        ),
      );
    } finally {
      endRealtimeMutation();
    }
  }

  /**
   * Moves encrypted items into `destinationId` (null for the top level). The
   * items leave the folder at once; any that fail come back with the reason.
   * The returned promise rejects with that reason so the dialog can show it.
   */
  async function moveEntries(
    targets: ResolvedEntry[],
    destinationId: string | null,
  ): Promise<void> {
    const movable = targets.filter(
      (entry) =>
        isMovable(entry, sectionKey) &&
        entry.parentId !== destinationId &&
        entry.id !== destinationId,
    );
    if (movable.length === 0 || mutationBusyRef.current) return;
    if (!vault.client || vault.state !== "unlocked") {
      vault.requestUnlock();
      throw new Error("Unlock the vault to move encrypted items.");
    }
    const { client } = vault;
    mutationBusyRef.current = true;
    setMutationBusy(true);
    setMoveError(null);
    const endRealtimeMutation = beginRealtimeMutation();
    const leavesListing = sectionKey === "files";
    const failed: ResolvedEntry[] = [];
    let reason: string | null = null;
    // The rows leave at once; the checks and requests below run behind them,
    // and whatever cannot move comes back with the reason.
    const movedIds = new Set(movable.map((entry) => entry.id));
    if (leavesListing) {
      for (const entryId of movedIds) optimisticRemoved.current.add(entryId);
      setLocalEntries((current) =>
        current.filter((entry) => !movedIds.has(entry.id)),
      );
    }
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const entryId of movedIds) next.delete(entryId);
      return next;
    });
    try {
      // One batched request reads every item's plan and the destination's,
      // while the destination is listed: names are encrypted, so only this
      // browser can spot a clash. The dialog starts both ahead of the click.
      const { destination, plans } = await movePreparation.ready(
        movable.map((entry) => entry.id),
        destinationId,
      );
      const taken = new Set(
        destination.entries.map((entry) => entry.name.toLocaleLowerCase()),
      );
      const clash = movable.find((entry) =>
        taken.has(entry.name.toLocaleLowerCase()),
      );
      if (clash) {
        failed.push(...movable);
        reason = `An item named “${clash.name}” is already in that folder.`;
      } else {
        await mapWithConcurrency(movable, MOVE_CONCURRENCY, async (entry) => {
          // Each item reports its own failure and never stops the others.
          try {
            await moveVaultNode(
              { client, csrfToken, openNode: vault.openNode },
              entry.id,
              destinationId,
              undefined,
              {
                plan: plans.get(entry.id),
                destinationPlan: destinationId
                  ? plans.get(destinationId)
                  : undefined,
              },
            );
          } catch (failure) {
            failed.push(entry);
            reason ??=
              failure instanceof Error && failure.message
                ? failure.message
                : null;
          }
        });
      }
    } catch (failure) {
      // Nothing was published: the listing or the plans could not be read.
      failed.push(...movable.filter((entry) => !failed.includes(entry)));
      reason ??=
        failure instanceof Error && failure.message ? failure.message : null;
    } finally {
      // The destination has new entries now, and the plans are spent.
      movePreparation.clear();
      mutationBusyRef.current = false;
      setMutationBusy(false);
      endRealtimeMutation();
    }
    if (failed.length === 0) return;
    if (leavesListing) {
      for (const entry of failed) optimisticRemoved.current.delete(entry.id);
      setLocalEntries((current) => [
        ...current,
        ...failed.filter(
          (entry) => !current.some((candidate) => candidate.id === entry.id),
        ),
      ]);
    }
    setSelectedIds(
      (current) => new Set([...current, ...failed.map((entry) => entry.id)]),
    );
    throw new Error(
      failed.length === 1
        ? (reason ?? "The item could not be moved.")
        : `${failed.length} items could not be moved.${reason ? ` ${reason}` : ""}`,
    );
  }

  function changeMoveTargets(targets: ResolvedEntry[] | null): void {
    setMoveTargets(targets);
    if (!targets) movePreparation.clear();
  }

  /** The dialog opens on this folder; intent on the action reads it ahead. */
  function prepareMove(targets: ResolvedEntry[]): void {
    if (vault.state !== "unlocked") return;
    movePreparation.prefetch(moveStartFolder(targets, currentFolderId));
  }

  function moveByDrop(ids: readonly string[], destinationId: string | null) {
    draggingIdsRef.current = null;
    setDropTargetId(null);
    const wanted = new Set(ids);
    const targets = displayed.filter((entry) => wanted.has(entry.id));
    moveEntries(targets, destinationId).catch((failure: unknown) => {
      setMoveError(
        failure instanceof Error && failure.message
          ? failure.message
          : "The items could not be moved.",
      );
    });
  }

  // The folder path above the list hands its drops over through an event.
  const moveByDropRef = useRef(moveByDrop);
  moveByDropRef.current = moveByDrop;
  useEffect(() => {
    const onDrop = (event: Event) => {
      const { ids, destinationId } = (event as CustomEvent<MoveDropDetail>)
        .detail;
      moveByDropRef.current(ids, destinationId);
    };
    window.addEventListener(MOVE_DROP_EVENT, onDrop);
    return () => window.removeEventListener(MOVE_DROP_EVENT, onDrop);
  }, []);

  function startDrag(entry: ResolvedEntry, dataTransfer: DataTransfer): void {
    const ids =
      selectedIds.has(entry.id) && selectedIds.size > 1
        ? displayed
            .filter(
              (candidate) =>
                selectedIds.has(candidate.id) &&
                isMovable(candidate, sectionKey),
            )
            .map((candidate) => candidate.id)
        : [entry.id];
    draggingIdsRef.current = new Set(ids);
    writeMoveDrag(dataTransfer, ids);
  }

  function endDrag(): void {
    draggingIdsRef.current = null;
    setDropTargetId(null);
  }

  /** Whether a drag over this folder row can drop into it. */
  function acceptsDrop(folder: ResolvedEntry, dataTransfer: DataTransfer) {
    return (
      isMoveDrag(dataTransfer) &&
      folder.entryType === "folder" &&
      folder.resolved &&
      folder.e2eeState === "encrypted" &&
      !draggingIdsRef.current?.has(folder.id)
    );
  }

  /**
   * Copies an image or text file to the computer's clipboard. It runs inside
   * the click or key press, so the clipboard write starts while the file is
   * still being read and decrypted.
   */
  function copyEntry(entry: ResolvedEntry): void {
    const kind = copyKindOf(entry.previewKind, entry.sizeBytes);
    if (!kind || !isCopyable(entry, sectionKey)) return;
    if (entry.e2eeState === "encrypted" && vault.state !== "unlocked") {
      vault.requestUnlock();
      return;
    }
    const showNotice = (notice: { tone: "status" | "alert"; text: string }) => {
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
      setCopyNotice(notice);
      copyNoticeTimerRef.current = setTimeout(() => setCopyNotice(null), 4000);
    };
    showNotice({ tone: "status", text: `Copying “${entry.name}”…` });
    const blob = readPreview(entry, previewVault).then((read) => read.blob);
    copyFileToClipboard(kind, blob).then(
      () =>
        showNotice({
          tone: "status",
          text:
            kind === "image"
              ? `Copied “${entry.name}”. Paste it into any app.`
              : `Copied the text of “${entry.name}”.`,
        }),
      (failure: unknown) =>
        showNotice({
          tone: "alert",
          text:
            failure instanceof Error && failure.message
              ? failure.message
              : "The file could not be copied.",
        }),
    );
  }

  useEffect(
    () => () => {
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
    },
    [],
  );

  /**
   * Gets a head start on opening a file. Resting the pointer on it reads a
   * small file, and fetches the download plan and opens the key of a larger
   * one; pressing it starts the download, a moment before the click lands.
   */
  const previewIntentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  function previewIntent(
    entry: ResolvedEntry,
    stage: "rest" | "press" | "leave",
  ): void {
    if (previewIntentTimerRef.current) {
      clearTimeout(previewIntentTimerRef.current);
      previewIntentTimerRef.current = null;
    }
    if (
      stage === "leave" ||
      vault.state !== "unlocked" ||
      entry.e2eeState !== "encrypted" ||
      !canPreview(entry.previewKind, entry.sizeBytes)
    ) {
      return;
    }
    if (stage === "press") {
      // A press can also begin a drag, so only a modest file is read ahead.
      if (
        entry.sizeBytes <= MAX_PREVIEW_LOOKAHEAD_BYTES &&
        !previewStreams(entry.previewKind, entry.sizeBytes)
      ) {
        prefetchPreview(entry, previewVault);
      } else {
        warmPreview(entry, previewVault, entry.sizeBytes);
      }
      return;
    }
    previewIntentTimerRef.current = setTimeout(() => {
      previewIntentTimerRef.current = null;
      warmPreview(entry, previewVault, entry.sizeBytes);
    }, PREVIEW_REST_MS);
  }
  useEffect(
    () => () => {
      if (previewIntentTimerRef.current) {
        clearTimeout(previewIntentTimerRef.current);
      }
    },
    [],
  );

  // Cmd/Ctrl+C copies the one selected image or text file, as pasting
  // uploads one. Text selections, fields and open dialogs keep the shortcut.
  const copyShortcutRef = useRef<(event: KeyboardEvent) => void>(() => {});
  copyShortcutRef.current = (event) => {
    if (
      event.key.toLowerCase() !== "c" ||
      !(event.metaKey || event.ctrlKey) ||
      event.shiftKey ||
      event.altKey ||
      event.defaultPrevented
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.closest("input, textarea, select, [role='dialog']"))
    ) {
      return;
    }
    if (document.querySelector("[role='dialog']")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const selected = displayed.filter((entry) => selectedIds.has(entry.id));
    if (selected.length !== 1) return;
    const [entry] = selected;
    if (!copyKindOf(entry.previewKind, entry.sizeBytes)) return;
    if (!isCopyable(entry, sectionKey)) return;
    event.preventDefault();
    copyEntry(entry);
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => copyShortcutRef.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function download(entry: ResolvedEntry): Promise<void> {
    if (entry.entryType === "folder") {
      if (!entry.resolved || !beginDownload(entry.id)) return;
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      setDownloadError(null);
      setDownloadSession({
        entryId: entry.id,
        fileName: `${entry.name}.zip`,
        kind: "folder",
        progress: { label: "Reading folder tree…", percentage: null },
      });
      try {
        const { downloadFolderArchive } = await import(
          "@/features/files/folder-archive"
        );
        await downloadFolderArchive({
          folder: {
            id: entry.id,
            name: entry.name,
            entryType: "folder",
            e2eeState: entry.e2eeState,
            updatedAt: entry.updatedAt,
          },
          vault: {
            ...vault,
            openNode,
            isUnlocked: () => vaultStateRef.current === "unlocked",
          },
          signal: controller.signal,
          onProgress: (progress) => {
            if (downloadAbortRef.current !== controller) return;
            setDownloadSession({
              entryId: entry.id,
              fileName: `${entry.name}.zip`,
              kind: "folder",
              progress,
            });
          },
        });
      } catch (failure) {
        if (!isAbortError(failure)) {
          setDownloadError(
            failure instanceof Error
              ? failure.message
              : "The folder download failed.",
          );
        }
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
          setDownloadSession(null);
        }
        finishDownload(entry.id);
      }
      return;
    }
    if (
      !vault.client ||
      entry.e2eeState !== "encrypted" ||
      !beginDownload(entry.id)
    )
      return;
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadError(null);
    const report = (progress: DownloadProgress) => {
      if (downloadAbortRef.current !== controller) return;
      setDownloadSession({
        entryId: entry.id,
        fileName: entry.name,
        kind: "file",
        progress,
      });
    };
    report({ label: "Preparing download…", percentage: null });
    try {
      const plan = await getVaultDownloadPlan(entry.id, controller.signal);
      const manifest = await openNode(entry.id, plan, controller.signal);
      controller.signal.throwIfAborted();
      const preview = cachedPreviewForDownload(entry, plan);
      if (preview && preview.size === manifest.plaintextBytes) {
        triggerBlobDownload(preview, safeDownloadName(manifest.name));
        return;
      }
      let lastPercentage = -1;
      await downloadEncryptedFile({
        plan,
        manifest,
        client: vault.client,
        signal: controller.signal,
        onProgress: (value) => {
          // One state update per whole percent keeps a large file from
          // re-rendering the list for every 4 MiB chunk.
          const percentage = Math.floor(value);
          if (percentage === lastPercentage) return;
          lastPercentage = percentage;
          report(
            // The last percent covers closing the file and handing it to
            // the browser, which can take a moment for a large download.
            percentage >= 99
              ? { label: "Saving…", percentage }
              : {
                  label: `Downloading and decrypting… ${formatBytes(
                    (manifest.plaintextBytes * percentage) / 100,
                  )} of ${formatBytes(manifest.plaintextBytes)}`,
                  percentage,
                },
          );
        },
      });
    } catch (failure) {
      if (!isAbortError(failure)) {
        setDownloadError(
          failure instanceof Error
            ? failure.message
            : "The encrypted download failed.",
        );
      }
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
        setDownloadSession(null);
      }
      finishDownload(entry.id);
    }
  }

  function cancelDownload(): void {
    downloadAbortRef.current?.abort();
    setDownloadSession(null);
  }

  function beginDownload(entryId: string): boolean {
    if (activeDownloadIdRef.current) return false;
    activeDownloadIdRef.current = entryId;
    setDownloadId(entryId);
    return true;
  }

  function finishDownload(entryId: string): void {
    if (activeDownloadIdRef.current !== entryId) return;
    activeDownloadIdRef.current = null;
    setDownloadId(null);
  }

  return {
    cancelDownload,
    downloadSession,
    viewProps: {
      csrfToken,
      currentUserId,
      deleteError,
      direction,
      displayed,
      downloadError,
      downloadId,
      favoriteError,
      mutationBusy,
      onAllDisplayedSelectedChange: setAllDisplayedSelected,
      onClearSelection: () => setSelectedIds(new Set()),
      onDownload: download,
      onEntrySelectedChange: setEntrySelected,
      onFavorite: toggleFavorite,
      onDeletePermanently: (targets: ResolvedEntry[]) =>
        mutateEntries(targets, "delete"),
      onMoveToTrash: (targets: ResolvedEntry[]) =>
        mutateEntries(targets, "trash"),
      onRestore: (targets: ResolvedEntry[]) =>
        mutateEntries(targets, "restore"),
      onShareEntryChange: setShareEntry,
      onSortChange: changeSort,
      onPreviewIdChange: setPreviewId,
      onPreviewIntent: previewIntent,
      previewId,
      references,
      onRename: rename,
      onRenameEntryChange: changeRenameEntry,
      renameEntry,
      moveTargets,
      moveError,
      copyNotice,
      onCopy: copyEntry,
      onMoveTargetsChange: changeMoveTargets,
      onMoveIntent: prepareMove,
      movePreparation,
      onMove: moveEntries,
      dropTargetId,
      onDragStart: startDrag,
      onDragEnd: endDrag,
      onDropTargetChange: setDropTargetId,
      acceptsDrop,
      onDropMove: moveByDrop,
      currentFolderId,
      sectionKey,
      selectedIds,
      shareEntry,
      sort,
      vault,
      previewVault,
    },
  };
}

function VaultFileListView({
  onAllDisplayedSelectedChange,
  sort,
  direction,
  onSortChange,
  onShareEntryChange,
  onMoveToTrash,
  onRestore,
  onDeletePermanently,
  onClearSelection,
  vault,
  previewVault,
  downloadError,
  favoriteError,
  mutationBusy,
  deleteError,
  displayed,
  sectionKey,
  csrfToken,
  downloadId,
  selectedIds,
  onDownload,
  onFavorite,
  onEntrySelectedChange,
  shareEntry,
  currentUserId,
  previewId,
  references,
  onPreviewIdChange,
  onPreviewIntent,
  renameEntry,
  onRenameEntryChange,
  onRename,
  moveTargets,
  moveError,
  copyNotice,
  onCopy,
  onMoveTargetsChange,
  onMoveIntent,
  movePreparation,
  onMove,
  dropTargetId,
  onDragStart,
  onDragEnd,
  onDropTargetChange,
  acceptsDrop,
  onDropMove,
  currentFolderId,
}: {
  onAllDisplayedSelectedChange(value: boolean): void;
  sort: FileSort;
  direction: FileSortDirection;
  onSortChange(field: FileSort): void;
  onShareEntryChange(entry: ResolvedEntry | null): void;
  onMoveToTrash(entries: ResolvedEntry[]): Promise<void>;
  onRestore(entries: ResolvedEntry[]): Promise<void>;
  onDeletePermanently(entries: ResolvedEntry[]): Promise<void>;
  onClearSelection(): void;
  vault: ReturnType<typeof useVault>;
  previewVault: PreviewVault;
  downloadError: string | null;
  favoriteError: string | null;
  mutationBusy: boolean;
  deleteError: string | null;
  displayed: ResolvedEntry[];
  sectionKey: string;
  csrfToken: string;
  downloadId: string | null;
  selectedIds: Set<string>;
  onDownload(entry: ResolvedEntry): Promise<void>;
  onFavorite(entry: ResolvedEntry): Promise<void>;
  onEntrySelectedChange(entryId: string, selected: boolean): void;
  shareEntry: ResolvedEntry | null;
  currentUserId: string;
  previewId: string | null;
  references: VaultMetadataReference[];
  onPreviewIdChange(id: string | null): void;
  onPreviewIntent(
    entry: ResolvedEntry,
    stage: "rest" | "press" | "leave",
  ): void;
  renameEntry: ResolvedEntry | null;
  onRenameEntryChange(entry: ResolvedEntry | null): void;
  onRename(entry: ResolvedEntry, name: string): Promise<void>;
  moveTargets: ResolvedEntry[] | null;
  moveError: string | null;
  copyNotice: { tone: "status" | "alert"; text: string } | null;
  onCopy(entry: ResolvedEntry): void;
  onMoveTargetsChange(entries: ResolvedEntry[] | null): void;
  onMoveIntent(entries: ResolvedEntry[]): void;
  movePreparation: MovePreparation;
  onMove(entries: ResolvedEntry[], destinationId: string | null): Promise<void>;
  dropTargetId: string | null;
  onDragStart(entry: ResolvedEntry, dataTransfer: DataTransfer): void;
  onDragEnd(): void;
  onDropTargetChange(entryId: string | null): void;
  acceptsDrop(folder: ResolvedEntry, dataTransfer: DataTransfer): boolean;
  onDropMove(ids: readonly string[], destinationId: string | null): void;
  currentFolderId: string | null;
}) {
  const previewable = displayed.filter((entry) =>
    isPreviewable(entry, sectionKey),
  );
  const selectedEntries: ResolvedEntry[] = [];
  let selectableCount = 0;
  let pendingCount = 0;
  let unavailableCount = 0;
  for (const entry of displayed) {
    if (entry.resolved) {
      selectableCount += 1;
      if (selectedIds.has(entry.id)) selectedEntries.push(entry);
    }
    if (entry.metadataStatus === "pending") pendingCount += 1;
    if (entry.metadataStatus === "unavailable") unavailableCount += 1;
  }
  const selectedCount = selectedEntries.length;
  const singleSelectedEntry =
    selectedEntries.length === 1 ? selectedEntries[0] : null;
  const allDisplayedSelected =
    selectableCount > 0 && selectedCount === selectableCount;
  const selectAllState = allDisplayedSelected
    ? true
    : selectedCount > 0
      ? "indeterminate"
      : false;
  const isTrash = sectionKey === "trash";
  const isShared = sectionKey === "shared";
  const dateLabel = isTrash ? "Deleted" : isShared ? "Shared" : "Updated";

  return (
    <>
      <div
        className={cn(
          "grid min-h-14 grid-cols-[2rem_minmax(0,1fr)_7rem] gap-3 border-b px-4 py-3 text-sm font-medium text-muted-foreground transition-colors md:grid-cols-[2rem_minmax(12rem,1fr)_7rem_7rem_9rem_6rem] md:items-center",
          selectedCount > 0 && "bg-muted/20",
        )}
      >
        <span className="flex items-center justify-center">
          <Checkbox
            checked={selectAllState}
            disabled={selectableCount === 0}
            onCheckedChange={(checked) =>
              onAllDisplayedSelectedChange(checked === true)
            }
            aria-label={
              allDisplayedSelected
                ? "Deselect all files and folders"
                : "Select all files and folders"
            }
          />
        </span>
        {selectedCount > 0 ? (
          // The selection's actions take the place of the column labels, so
          // selecting an entry never moves the rows beneath.
          <div className="col-[2/-1] flex min-w-0 items-center justify-between gap-3 self-center">
            <span className="truncate text-foreground">
              {selectedCount} {selectedCount === 1 ? "item" : "items"} selected
            </span>
            <div className="-my-1 flex shrink-0 items-center gap-2">
              {!isTrash &&
              !isShared &&
              singleSelectedEntry &&
              isRenamable(singleSelectedEntry) ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => onRenameEntryChange(singleSelectedEntry)}
                >
                  <Pencil className="size-4" aria-hidden="true" />
                  <span className={selectionActionLabel}>Rename</span>
                </Button>
              ) : null}
              {!isTrash &&
              !isShared &&
              selectedEntries.length > 0 &&
              selectedEntries.every((entry) => isMovable(entry, sectionKey)) ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={mutationBusy}
                  onClick={() => onMoveTargetsChange(selectedEntries)}
                  onFocus={() => onMoveIntent(selectedEntries)}
                  onPointerEnter={() => onMoveIntent(selectedEntries)}
                >
                  <FolderInput className="size-4" aria-hidden="true" />
                  <span className={selectionActionLabel}>Move</span>
                </Button>
              ) : null}
              {!isTrash && !isShared && singleSelectedEntry ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={
                    singleSelectedEntry.e2eeState === "encrypted" &&
                    !singleSelectedEntry.resolved
                  }
                  onClick={() => onShareEntryChange(singleSelectedEntry)}
                  onFocus={() => preloadShareDialog(singleSelectedEntry)}
                  onPointerEnter={() => preloadShareDialog(singleSelectedEntry)}
                >
                  {hasManagedSharing(singleSelectedEntry) ? (
                    <Link2 className="size-4" aria-hidden="true" />
                  ) : (
                    <Share2 className="size-4" aria-hidden="true" />
                  )}
                  <span className={selectionActionLabel}>
                    {sharingActionLabel(singleSelectedEntry)}
                  </span>
                </Button>
              ) : null}
              {isTrash ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={mutationBusy}
                    onClick={() => void onRestore(selectedEntries)}
                  >
                    <RotateCcw className="size-4" aria-hidden="true" />
                    <span className={selectionActionLabel}>Restore</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={mutationBusy}
                    className="text-destructive hover:text-destructive"
                    onClick={() => void onDeletePermanently(selectedEntries)}
                  >
                    <Trash2 className="size-4" aria-hidden="true" />
                    <span className={selectionActionLabel}>
                      Delete permanently
                    </span>
                  </Button>
                </>
              ) : !isShared ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={mutationBusy}
                  className="text-destructive hover:text-destructive"
                  onClick={() => void onMoveToTrash(selectedEntries)}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                  <span className={selectionActionLabel}>Delete</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClearSelection}
              >
                <X className="size-4" aria-hidden="true" />
                <span className={selectionActionLabel}>Clear</span>
              </Button>
            </div>
          </div>
        ) : (
          <>
            <SortButton
              field="name"
              label="Name"
              sort={sort}
              direction={direction}
              onChange={onSortChange}
            />
            <span>Kind</span>
            <SortButton
              field="size"
              label="Size"
              sort={sort}
              direction={direction}
              onChange={onSortChange}
              className="hidden md:flex"
            />
            <SortButton
              field="updated"
              label={dateLabel}
              sort={sort}
              direction={direction}
              onChange={onSortChange}
              className="hidden md:flex"
            />
            <span className="hidden items-center justify-end gap-1.5 md:flex">
              Actions
              <ListFilter className="size-3.5" aria-hidden="true" />
            </span>
          </>
        )}
      </div>
      {vault.state !== "unlocked" && vault.state !== "unlocking" ? (
        <button
          type="button"
          onClick={vault.requestUnlock}
          className="flex items-center justify-center gap-2 border-b px-4 py-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <LockKeyhole className="size-4" aria-hidden="true" />
          Unlock the vault to reveal encrypted names
        </button>
      ) : null}
      {downloadError ? (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {downloadError}
        </p>
      ) : null}
      {favoriteError ? (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {favoriteError}
        </p>
      ) : null}
      {deleteError ? (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {deleteError}
        </p>
      ) : null}
      {moveError ? (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {moveError}
        </p>
      ) : null}
      {copyNotice ? (
        <p
          role={copyNotice.tone}
          className={cn(
            "border-b px-4 py-2 text-sm",
            copyNotice.tone === "alert"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {copyNotice.text}
        </p>
      ) : null}
      {pendingCount > 0 ? (
        <p role="status" className="sr-only">
          Decrypting details for {pendingCount}{" "}
          {pendingCount === 1 ? "item" : "items"}.
        </p>
      ) : null}
      {unavailableCount > 0 ? (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {unavailableCount === 1
            ? "One encrypted item could not be revealed."
            : `${unavailableCount} encrypted items could not be revealed.`}{" "}
          Reload and unlock the vault to try again.
        </p>
      ) : null}
      {vault.client && vault.state === "unlocked" && pendingCount === 0 ? (
        <VaultOutdatedNotice
          key={currentFolderId}
          client={vault.client}
          references={references}
        />
      ) : null}
      <div className="min-h-0 flex-1 divide-y overflow-auto">
        {displayed.map((entry) => (
          <VaultFileRow
            key={entry.id}
            entry={entry}
            sectionKey={sectionKey}
            csrfToken={csrfToken}
            downloadBusy={downloadId !== null}
            downloading={downloadId === entry.id}
            mutationBusy={mutationBusy}
            selected={entry.resolved && selectedIds.has(entry.id)}
            onDownload={() => void onDownload(entry)}
            onDelete={() => void onMoveToTrash([entry])}
            onRestore={() => void onRestore([entry])}
            onDeletePermanently={() => void onDeletePermanently([entry])}
            onFavorite={() => void onFavorite(entry)}
            onSelectedChange={(selected) =>
              onEntrySelectedChange(entry.id, selected)
            }
            onShare={() => onShareEntryChange(entry)}
            onRename={
              isRenamable(entry) ? () => onRenameEntryChange(entry) : undefined
            }
            onMove={
              isMovable(entry, sectionKey)
                ? () => onMoveTargetsChange([entry])
                : undefined
            }
            onMoveIntent={() => onMoveIntent([entry])}
            drag={
              sectionKey === "files" && isMovable(entry, sectionKey)
                ? {
                    onStart: (dataTransfer) => onDragStart(entry, dataTransfer),
                    onEnd: onDragEnd,
                  }
                : undefined
            }
            drop={
              sectionKey === "files" && entry.entryType === "folder"
                ? {
                    active: dropTargetId === entry.id,
                    accepts: (dataTransfer) => acceptsDrop(entry, dataTransfer),
                    onEnter: () => onDropTargetChange(entry.id),
                    onLeave: () => {
                      if (dropTargetId === entry.id) onDropTargetChange(null);
                    },
                    onDrop: (ids) => onDropMove(ids, entry.id),
                  }
                : undefined
            }
            onPreview={
              isPreviewable(entry, sectionKey)
                ? () => onPreviewIdChange(entry.id)
                : undefined
            }
            onPreviewIntent={(stage) => onPreviewIntent(entry, stage)}
            onCopy={
              isCopyable(entry, sectionKey) &&
              copyKindOf(entry.previewKind, entry.sizeBytes)
                ? () => onCopy(entry)
                : undefined
            }
          />
        ))}
      </div>
      {renameEntry ? (
        <RenameDialog
          key={renameEntry.id}
          itemName={renameEntry.name}
          itemType={renameEntry.entryType}
          siblingNames={displayed.flatMap((entry) =>
            entry.id !== renameEntry.id && entry.resolved ? [entry.name] : [],
          )}
          onRename={(name) => onRename(renameEntry, name)}
          onClose={() => onRenameEntryChange(null)}
        />
      ) : null}
      {moveTargets ? (
        <MoveDialog
          items={moveTargets.map((entry) => ({
            id: entry.id,
            name: entry.name,
            entryType: entry.entryType,
            parentId: entry.parentId,
          }))}
          startFolderId={moveStartFolder(moveTargets, currentFolderId)}
          preparation={movePreparation}
          onMove={(destinationId) => onMove(moveTargets, destinationId)}
          onClose={() => onMoveTargetsChange(null)}
        />
      ) : null}
      {previewId ? (
        <PreviewVaultContext.Provider value={previewVault}>
          <FilePreviewDialog
            entries={previewable.flatMap((entry) =>
              entry.previewKind ? [{ ...entry, kind: entry.previewKind }] : [],
            )}
            activeId={previewId}
            downloading={downloadId === previewId}
            onActiveIdChange={onPreviewIdChange}
            onClose={() => onPreviewIdChange(null)}
            onDownload={(target) => {
              const entry = previewable.find(
                (candidate) => candidate.id === target.id,
              );
              if (entry) void onDownload(entry);
            }}
          />
        </PreviewVaultContext.Provider>
      ) : null}
      {shareEntry?.e2eeState === "encrypted" ? (
        vault.state === "unlocked" ? (
          <VaultShareDialog
            open
            onOpenChange={(open) => {
              if (!open) onShareEntryChange(null);
            }}
            nodeId={shareEntry.id}
            nodeName={shareEntry.name}
            currentUserId={currentUserId}
            csrfToken={csrfToken}
          />
        ) : null
      ) : shareEntry ? (
        <ShareLinkDialog
          open
          onOpenChange={(open) => {
            if (!open) onShareEntryChange(null);
          }}
          itemId={shareEntry.id}
          itemName={shareEntry.name}
          itemType={shareEntry.entryType}
          initiallyShared={shareEntry.hasActiveShareLink}
          csrfToken={csrfToken}
        />
      ) : null}
    </>
  );
}

function SortButton({
  field,
  label,
  sort,
  direction,
  onChange,
  className,
}: {
  field: FileSort;
  label: string;
  sort: FileSort;
  direction: FileSortDirection;
  onChange(field: FileSort): void;
  className?: string;
}) {
  const active = sort === field;
  const Icon = active
    ? direction === "asc"
      ? ArrowUp
      : ArrowDown
    : ChevronsUpDown;
  return (
    <button
      type="button"
      className={`items-center gap-1.5 text-left transition-colors hover:text-foreground ${active ? "text-foreground" : ""} ${className ?? "flex"}`}
      onClick={() => onChange(field)}
    >
      {label}
      <Icon className="size-3.5" aria-hidden="true" />
    </button>
  );
}

function VaultFileRow({
  entry,
  sectionKey,
  csrfToken,
  downloadBusy,
  downloading,
  mutationBusy,
  selected,
  onDownload,
  onDelete,
  onRestore,
  onDeletePermanently,
  onFavorite,
  onSelectedChange,
  onShare,
  onRename,
  onMove,
  onMoveIntent,
  onPreview,
  onPreviewIntent,
  onCopy,
  drag,
  drop,
}: {
  entry: ResolvedEntry;
  sectionKey: string;
  csrfToken: string;
  downloadBusy: boolean;
  downloading: boolean;
  mutationBusy: boolean;
  selected: boolean;
  onDownload(): void;
  onDelete(): void;
  onRestore(): void;
  onDeletePermanently(): void;
  onFavorite(): void;
  onSelectedChange(selected: boolean): void;
  onShare(): void;
  /** Present for items the current user can rename. */
  onRename?(): void;
  /** Present for files that open in the preview on click. */
  onPreview?(): void;
  /** Signs that the file is about to be opened, ahead of the click. */
  onPreviewIntent(stage: "rest" | "press" | "leave"): void;
  /** Present for items the current user can move. */
  onMove?(): void;
  /** Signs that the move dialog is about to open. */
  onMoveIntent(): void;
  /** Present for image and text files that can go on the clipboard. */
  onCopy?(): void;
  /** Present for rows that can be dragged into a folder. */
  drag?: { onStart(dataTransfer: DataTransfer): void; onEnd(): void };
  /** Present for folder rows that take dragged items. */
  drop?: {
    active: boolean;
    accepts(dataTransfer: DataTransfer): boolean;
    onEnter(): void;
    onLeave(): void;
    onDrop(ids: string[]): void;
  };
}) {
  const isTrash = sectionKey === "trash";
  const isShared = sectionKey === "shared";
  const isFolder = entry.entryType === "folder";
  const pending = entry.metadataStatus === "pending";
  const Icon = getIcon(entry);
  const rowDate =
    isTrash && entry.trashedAt
      ? entry.trashedAt
      : isShared && entry.sharedAt
        ? entry.sharedAt
        : entry.updatedAt;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: dragging is a pointer shortcut; "Move to…" in the actions menu is the accessible path.
    <div
      data-selected={selected || undefined}
      data-drop-target={drop?.active || undefined}
      data-metadata-status={entry.metadataStatus}
      aria-busy={pending || undefined}
      draggable={drag ? true : undefined}
      onDragStart={
        drag
          ? (event) => {
              // Links and buttons inside the row start their own drags.
              drag.onStart(event.dataTransfer);
            }
          : undefined
      }
      onDragEnd={drag?.onEnd}
      onDragEnter={
        drop
          ? (event) => {
              if (!drop.accepts(event.dataTransfer)) return;
              event.preventDefault();
              drop.onEnter();
            }
          : undefined
      }
      onDragOver={
        drop
          ? (event) => {
              if (!drop.accepts(event.dataTransfer)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            }
          : undefined
      }
      onDragLeave={
        drop
          ? (event) => {
              const next = event.relatedTarget;
              if (next instanceof Node && event.currentTarget.contains(next))
                return;
              drop.onLeave();
            }
          : undefined
      }
      onDrop={
        drop
          ? (event) => {
              const ids = readMoveDrag(event.dataTransfer);
              if (!ids || !drop.accepts(event.dataTransfer)) return;
              event.preventDefault();
              drop.onDrop(ids);
            }
          : undefined
      }
      className="grid gap-3 px-4 py-3 text-sm transition-colors data-[drop-target=true]:bg-primary/10 data-[drop-target=true]:ring-1 data-[drop-target=true]:ring-primary/40 data-[drop-target=true]:ring-inset data-[selected=true]:bg-primary/5 md:min-h-16 md:grid-cols-[2rem_minmax(12rem,1fr)_7rem_7rem_9rem_6rem] md:items-center"
    >
      <span className="flex items-center justify-center">
        <Checkbox
          checked={selected}
          disabled={!entry.resolved}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
          aria-label={
            entry.resolved
              ? `${selected ? "Deselect" : "Select"} ${entry.name}`
              : "Item selection unavailable until its name is revealed"
          }
        />
      </span>
      {isFolder && !isTrash && entry.resolved ? (
        // The intent-prefetched page already carries its metadata plans.
        // A second listing here would compete with the click itself.
        <IntentLink
          href={{
            pathname: sectionKey === "shared" ? "/shared" : "/files",
            query: { folder: entry.id },
          }}
          className="flex min-w-0 items-center gap-3"
          onClick={markVaultFolderClick}
        >
          <Icon className="size-5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate font-medium">{entry.name}</span>
          <LinkPendingIndicator />
        </IntentLink>
      ) : onPreview ? (
        <button
          type="button"
          className="group flex min-w-0 items-center gap-3 text-left"
          onClick={onPreview}
          onPointerEnter={() => onPreviewIntent("rest")}
          onPointerLeave={() => onPreviewIntent("leave")}
          onPointerDown={() => onPreviewIntent("press")}
          onFocus={() => onPreviewIntent("rest")}
          aria-label={`Preview ${entry.name}`}
        >
          <Icon className="size-5 shrink-0 text-primary" aria-hidden="true" />
          <span className="min-w-0">
            <span className="block truncate font-medium group-hover:underline group-hover:underline-offset-4">
              {entry.name}
            </span>
            {isShared && entry.ownerUsername ? (
              <span className="block truncate text-xs text-muted-foreground">
                Shared by {entry.ownerUsername}
              </span>
            ) : null}
          </span>
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-3">
          <Icon className="size-5 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            {pending ? (
              <>
                <Skeleton className="h-4 w-40 max-w-full" aria-hidden="true" />
                <span className="sr-only">Decrypting item details</span>
              </>
            ) : (
              <p className="truncate font-medium">{entry.name}</p>
            )}
            {!isFolder && isShared && entry.ownerUsername ? (
              <p className="truncate text-xs text-muted-foreground">
                Shared by {entry.ownerUsername}
              </p>
            ) : null}
          </div>
        </div>
      )}
      <div className="text-muted-foreground">
        {pending ? (
          <Skeleton className="h-4 w-14" aria-hidden="true" />
        ) : (
          entry.kind
        )}
      </div>
      <div className="hidden text-muted-foreground md:block">
        {isFolder ? (
          "-"
        ) : pending ? (
          <Skeleton className="h-4 w-12" aria-hidden="true" />
        ) : entry.resolved ? (
          formatBytes(entry.sizeBytes)
        ) : (
          "-"
        )}
      </div>
      <span className="hidden text-muted-foreground md:block">
        {formatDate(rowDate)}
      </span>
      <div className="flex items-center justify-end">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              data-vault-row-actions="true"
              disabled={pending}
              aria-label={
                pending
                  ? "Actions unavailable until item details are revealed"
                  : `Actions for ${entry.name}`
              }
              title={
                pending
                  ? "Actions unavailable until item details are revealed"
                  : `Actions for ${entry.name}`
              }
            >
              <Ellipsis className="size-4" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {isTrash ? (
              <>
                {/* The row leaves at once and comes back if the request
                    fails; posting a form here reloaded the whole page. */}
                <DropdownMenuItem disabled={mutationBusy} onSelect={onRestore}>
                  <RotateCcw className="size-4" aria-hidden="true" />
                  Restore
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={mutationBusy}
                  onSelect={onDeletePermanently}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                  Delete
                </DropdownMenuItem>
              </>
            ) : (
              <>
                {isFolder ? (
                  <DropdownMenuItem
                    disabled={downloadBusy || !entry.resolved}
                    onSelect={onDownload}
                  >
                    <Download className="size-4" aria-hidden="true" />
                    {downloading ? "Preparing ZIP…" : "Download ZIP"}
                  </DropdownMenuItem>
                ) : entry.e2eeState === "encrypted" ? (
                  <DropdownMenuItem
                    disabled={downloadBusy || !entry.resolved}
                    onSelect={onDownload}
                  >
                    <Download className="size-4" aria-hidden="true" />
                    {downloading ? "Downloading…" : "Download"}
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem asChild disabled={downloadBusy}>
                    <a
                      href={
                        downloadBusy
                          ? undefined
                          : `/api/files/${entry.id}/download`
                      }
                      aria-disabled={downloadBusy || undefined}
                    >
                      <Download className="size-4" aria-hidden="true" />
                      Download
                    </a>
                  </DropdownMenuItem>
                )}
                {onCopy ? (
                  <DropdownMenuItem onSelect={onCopy}>
                    <Copy className="size-4" aria-hidden="true" />
                    {entry.previewKind === "image" ? "Copy image" : "Copy text"}
                  </DropdownMenuItem>
                ) : null}
                {!isShared ? (
                  <>
                    <DropdownMenuItem
                      disabled={
                        entry.e2eeState === "encrypted" && !entry.resolved
                      }
                      onSelect={onShare}
                      onFocus={() => preloadShareDialog(entry)}
                      onPointerEnter={() => preloadShareDialog(entry)}
                    >
                      {hasManagedSharing(entry) ? (
                        <Link2 className="size-4" aria-hidden="true" />
                      ) : (
                        <Share2 className="size-4" aria-hidden="true" />
                      )}
                      {sharingActionLabel(entry)}
                    </DropdownMenuItem>
                    {onRename ? (
                      <DropdownMenuItem onSelect={onRename}>
                        <Pencil className="size-4" aria-hidden="true" />
                        Rename
                      </DropdownMenuItem>
                    ) : null}
                    {onMove ? (
                      <DropdownMenuItem
                        disabled={mutationBusy}
                        onSelect={onMove}
                        // The menu focuses the item under the pointer.
                        onFocus={onMoveIntent}
                      >
                        <FolderInput className="size-4" aria-hidden="true" />
                        Move to…
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem onSelect={onFavorite}>
                      <Star
                        className={
                          entry.favorite ? "size-4 fill-current" : "size-4"
                        }
                        aria-hidden="true"
                      />
                      {entry.favorite ? "Unstar" : "Star"}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={mutationBusy}
                      onSelect={onDelete}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                      Delete
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    <DropdownMenuSeparator />
                    <ActionMenuForm
                      action={`/api/files/${entry.id}/unshare`}
                      csrfToken={csrfToken}
                    >
                      <X className="size-4" aria-hidden="true" />
                      Remove
                    </ActionMenuForm>
                  </>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function ActionMenuForm({
  action,
  csrfToken,
  children,
}: {
  action: string;
  csrfToken: string;
  children: React.ReactNode;
}) {
  return (
    <form action={action} method="post" className="contents">
      <input type="hidden" name="csrf_token" value={csrfToken} />
      <DropdownMenuItem asChild>
        <button type="submit" className="w-full">
          {children}
        </button>
      </DropdownMenuItem>
    </form>
  );
}

/** The folder the items share, or the open one when they come from several. */
function moveStartFolder(
  targets: readonly ResolvedEntry[],
  currentFolderId: string | null,
): string | null {
  return targets.every((entry) => entry.parentId === targets[0].parentId)
    ? targets[0].parentId
    : currentFolderId;
}

/** Owners rename encrypted items once their names are revealed. */
function isRenamable(entry: ResolvedEntry): boolean {
  return (
    entry.resolved &&
    (entry.e2eeState === "encrypted" || entry.e2eeState === "legacy")
  );
}

/** Encrypted items in the owner's own views can move between folders. */
function isMovable(entry: ResolvedEntry, sectionKey: string): boolean {
  return (
    entry.resolved &&
    entry.e2eeState === "encrypted" &&
    (sectionKey === "files" ||
      sectionKey === "recent" ||
      sectionKey === "favorites")
  );
}

function isPreviewable(entry: ResolvedEntry, sectionKey: string): boolean {
  return (
    sectionKey !== "trash" &&
    entry.entryType === "file" &&
    entry.resolved &&
    entry.previewKind !== null &&
    (entry.e2eeState === "encrypted" || entry.e2eeState === "legacy")
  );
}

/** Files that can be read for the clipboard; the kind check is separate. */
function isCopyable(entry: ResolvedEntry, sectionKey: string): boolean {
  return isPreviewable(entry, sectionKey) && clipboardWriteSupported();
}

function getIcon(entry: FileEntry) {
  if (entry.entryType === "folder") return Folder;
  if (entry.kind === "Image") return ImageIcon;
  if (entry.kind === "Archive") return FileArchive;
  return FileText;
}

function hasManagedSharing(entry: FileEntry): boolean {
  return entry.e2eeState === "encrypted"
    ? entry.shared
    : entry.hasActiveShareLink;
}

// On narrow screens the actions keep their icons and accessible names only,
// so they fit on the header's single line.
const selectionActionLabel = "sr-only sm:not-sr-only";

function sharingActionLabel(entry: FileEntry): string {
  if (!hasManagedSharing(entry)) return "Share";
  return entry.e2eeState === "encrypted" ? "Manage sharing" : "Manage link";
}

async function requestLegacyRename(
  entryId: string,
  name: string,
  csrfToken: string,
): Promise<string> {
  const response = await fetch(
    `/api/files/${encodeURIComponent(entryId)}/rename`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
      },
      body: JSON.stringify({ name }),
    },
  );
  if (response.status === 404) throw new Error("This item no longer exists.");
  if (response.status === 409) {
    throw new Error(`An item named “${name}” is already here.`);
  }
  if (!response.ok) throw new Error("The item could not be renamed.");
  const payload = (await response.json()) as { name?: unknown };
  if (typeof payload.name !== "string") {
    throw new Error("The rename response was invalid.");
  }
  return payload.name;
}

async function requestFavorite(
  entryId: string,
  csrfToken: string,
  expectedFavorite: boolean,
): Promise<boolean> {
  const body = new URLSearchParams({ csrf_token: csrfToken });
  const response = await fetch(
    `/api/files/${encodeURIComponent(entryId)}/favorite`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );

  if (!response.ok) {
    throw new Error("The favorite could not be updated.");
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const responsePath = new URL(response.url).pathname;
    if (response.redirected && responsePath === "/files") {
      return expectedFavorite;
    }
    throw new Error("The favorite endpoint returned an invalid response.");
  }

  const payload = (await response.json()) as Partial<FavoriteResponse>;
  if (typeof payload.favorite !== "boolean") {
    throw new Error("The favorite response was invalid.");
  }

  return payload.favorite;
}

function entryMetadataReference(
  entry: FileEntry,
  access: VaultAccess,
): VaultMetadataReference | null {
  if (
    entry.vaultRecordHash === null ||
    entry.vaultRecordVersion === null ||
    entry.vaultGenerationId === null
  ) {
    return null;
  }
  return {
    nodeId: entry.id,
    access,
    parentId: entry.parentId,
    recordVersion: entry.vaultRecordVersion,
    recordHash: entry.vaultRecordHash,
    generationId: entry.vaultGenerationId,
  };
}

function metadataFromResult(result: VaultMetadataOpenResult): ResolvedMetadata {
  return result.status === "ready"
    ? {
        status: "ready",
        name: result.manifest.name,
        kind:
          result.manifest.entryType === "folder"
            ? "Folder"
            : fileKind(result.manifest.name, result.manifest.mimeType),
        mimeType: result.manifest.mimeType,
        sizeBytes: result.manifest.plaintextBytes,
        sourceRecordHash: result.recordHash,
      }
    : { status: "unavailable", sourceRecordHash: result.recordHash };
}

function fileKind(name: string, mimeType: string | null): string {
  if (mimeType?.startsWith("image/")) return "Image";
  if (mimeType?.includes("zip") || /\.(zip|tar|gz|7z)$/iu.test(name))
    return "Archive";
  const extension = name.split(".").pop();
  return extension && extension !== name
    ? extension.toUpperCase().slice(0, 12)
    : "File";
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : fileDateFormatter.format(date);
}
