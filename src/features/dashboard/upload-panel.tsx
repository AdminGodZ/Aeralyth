"use client";

import {
  ChevronDown,
  CircleAlert,
  FileArchive,
  FilePlus,
  FileUp,
  Folder,
  FolderPlus,
  FolderUp,
  Plus,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { GhostLoader } from "@/components/ghost-mascot";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import {
  filesFromClipboard,
  isPasteUploadTarget,
} from "@/features/dashboard/clipboard-upload";
import {
  type FolderUploadResolution,
  normalizeUploadPath,
  resolveFolderUploadConflicts,
} from "@/features/dashboard/folder-upload-conflicts";
import type { FolderZipWorkerResponse } from "@/features/dashboard/folder-zip-messages";
import {
  UploadProgressPanel,
  type UploadProgressSession,
} from "@/features/dashboard/upload-progress-panel";
import {
  finalizeFolderUploadSelection,
  getUploadSelectionError,
  MAX_UPLOAD_BYTES,
  type PreparedFolderUploadSelection,
  prepareFolderUploadSelection,
} from "@/features/dashboard/upload-selection-policy";
import { loadUploadTreeChildren } from "@/features/dashboard/upload-tree-listing";
import { useFolderReadAhead } from "@/features/dashboard/use-folder-read-ahead";
import {
  useRealtimeActivity,
  useRealtimeRefresh,
} from "@/features/realtime/realtime-provider";
import { createAnimationFrameProgressCoalescer } from "@/features/uploads/progress-coalescer";
import { getUploadFailureMessage } from "@/features/uploads/upload-retry";
import {
  createEncryptedFolder,
  uploadEncryptedSelections,
} from "@/features/vault/encrypted-upload";
import { type NewItemKind, newTextFile } from "@/features/vault/new-item";
import { NewItemDialog } from "@/features/vault/new-item-dialog";
import { getSiblingConflict } from "@/features/vault/rename-dialog";
import { getVaultMetadataPlans } from "@/features/vault/vault-api";
import { useVault } from "@/features/vault/vault-provider";
import { FOLDER_ZIP_WORKER_URL } from "@/generated/worker-assets";
import { isAbortError } from "@/lib/abort";

type UploadSelection = {
  file: File;
  relativePath: string;
};

// Only a folder upload that leaves something out shows this dialog, so its code
// stays out of what every dashboard visit downloads.
const loadUploadExclusionReviewDialog = () =>
  import("@/features/dashboard/upload-exclusion-review-dialog").then(
    (module) => module.UploadExclusionReviewDialog,
  );
const UploadExclusionReviewDialog = dynamic(loadUploadExclusionReviewDialog, {
  ssr: false,
});

type PendingUploadExclusionReview = {
  prepared: PreparedFolderUploadSelection<UploadSelection>;
};

type PendingFolderUpload = {
  files: UploadSelection[];
  archiveName: string;
  totalBytes: number;
  ignoredFiles: number;
};

type PendingReplacementUpload = {
  files: UploadSelection[];
  folderName: string;
  ignoredFiles: number;
  resolution: FolderUploadResolution;
};

type QueuedUpload = {
  files: UploadSelection[];
  ignoredFiles: number;
  resolution?: FolderUploadResolution;
  replacementConfirmed: boolean;
};

type QueuedVaultAction =
  | { kind: "upload"; upload: QueuedUpload }
  | { kind: "prepare-folder"; upload: QueuedUpload };

type CompressionProgress = {
  processedBytes: number;
  totalBytes: number;
  currentPath: string;
};

type UploadActivity = "idle" | "preparing" | "uploading" | "compressing";

type UploadPanelProps = {
  csrfToken: string;
  folderZipPromptEnabled: boolean;
  parentFolderId?: string | null;
};

const UPLOAD_LIST_REFRESH_WAIT_MS = 10_000;
const UPLOAD_REPLACEMENT_PLAN_BATCH_SIZE = 100;

export function UploadPanel(props: UploadPanelProps) {
  const controller = useUploadPanelController(props);
  return <UploadPanelView {...controller} />;
}

function useUploadPanelController({
  csrfToken,
  folderZipPromptEnabled,
  parentFolderId,
}: UploadPanelProps) {
  const refreshRoute = useRealtimeRefresh();
  const vault = useVault();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const zipWorkerRef = useRef<Worker | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const preparationAbortRef = useRef<AbortController | null>(null);
  const queuedVaultActionRef = useRef<QueuedVaultAction | null>(null);
  const [isPreparingSelection, setIsPreparingSelection] = useState(false);
  const [preparingMessage, setPreparingMessage] = useState(
    "Preparing selected files",
  );
  const [isUploading, setIsUploading] = useState(false);
  const [uploadSession, setUploadSession] =
    useState<UploadProgressSession | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [pendingUploadExclusionReview, setPendingUploadExclusionReview] =
    useState<PendingUploadExclusionReview | null>(null);
  const [pendingFolderUpload, setPendingFolderUpload] =
    useState<PendingFolderUpload | null>(null);
  const [pendingReplacementUpload, setPendingReplacementUpload] =
    useState<PendingReplacementUpload | null>(null);
  const [newItemKind, setNewItemKind] = useState<NewItemKind | null>(null);
  // Naming an item takes longer than this read, so Create only waits for the
  // create itself.
  const readNewItemSiblings = useFolderReadAhead(
    parentFolderId ?? null,
    newItemKind !== null && vault.state === "unlocked",
    async (signal) => {
      const [siblings] = await Promise.all([
        listUploadTreeChildren(parentFolderId ?? null, signal),
        parentFolderId
          ? vault.openNode(parentFolderId, undefined, signal)
          : undefined,
      ]);
      return siblings;
    },
  );
  const [isCompressing, setIsCompressing] = useState(false);
  const [compressionError, setCompressionError] = useState<string | null>(null);
  const [compressionProgress, setCompressionProgress] =
    useState<CompressionProgress>({
      processedBytes: 0,
      totalBytes: 0,
      currentPath: "",
    });
  const activity: UploadActivity = isPreparingSelection
    ? "preparing"
    : isUploading
      ? "uploading"
      : isCompressing
        ? "compressing"
        : "idle";
  const isBusy = activity !== "idle";
  useRealtimeActivity(
    isBusy ||
      pendingUploadExclusionReview !== null ||
      pendingFolderUpload !== null ||
      pendingReplacementUpload !== null,
  );
  useEffect(() => {
    return () => {
      zipWorkerRef.current?.terminate();
      uploadAbortRef.current?.abort();
      preparationAbortRef.current?.abort();
    };
  }, []);

  const resumeQueuedVaultAction = useEffectEvent(
    (queued: QueuedVaultAction) => {
      if (queued.kind === "prepare-folder") {
        void prepareFolderUpload(
          queued.upload.files,
          queued.upload.ignoredFiles,
          queued.upload.replacementConfirmed,
        );
        return;
      }
      submitFiles(
        queued.upload.files,
        queued.upload.ignoredFiles,
        queued.upload.resolution,
        queued.upload.replacementConfirmed,
      );
    },
  );

  useEffect(() => {
    const queued = queuedVaultActionRef.current;
    if (vault.state !== "unlocked" || !queued) {
      return;
    }
    queuedVaultActionRef.current = null;
    resumeQueuedVaultAction(queued);
  }, [vault.state]);

  function submitFiles(
    files: UploadSelection[],
    ignoredFiles = 0,
    resolution?: FolderUploadResolution,
    replacementConfirmed = false,
  ) {
    if (files.length === 0 || isUploading) {
      return;
    }

    const selectionError = getUploadSelectionError(files);
    if (selectionError) {
      setUploadError(selectionError);
      return;
    }

    if (vault.state !== "unlocked") {
      queuedVaultActionRef.current = {
        kind: resolution ? "prepare-folder" : "upload",
        upload: {
          files,
          ignoredFiles,
          resolution,
          replacementConfirmed,
        },
      };
      vault.requestUnlock();
      return;
    }

    setUploadError(null);
    setIsUploading(true);
    setUploadSession(createUploadProgressSession(files, ignoredFiles));
    void uploadSelections(files, resolution);
  }

  async function uploadSelections(
    files: UploadSelection[],
    resolution?: FolderUploadResolution,
  ) {
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const uploadedByFile = new Map<number, number>();
    const completedFileIndexes = new Set<number>();
    const activeFileIndexes = new Set<number>();
    let uploadedBytes = 0;
    let activeFileIndex: number | null = null;
    let failedFileIndex: number | null = null;

    // Snapshots are taken when a frame is delivered, not for every transition
    // it replaces: copying the file-index sets is linear in the selection.
    const progressPublisher = createAnimationFrameProgressCoalescer(
      (
        takeSnapshot: () => {
          activeFileIndex: number | null;
          activeFileUploadedBytes: number;
          completedFiles: number;
          completedFileIndexes: number[];
          activeFileIndexes: number[];
          totalBytes?: number;
          uploadedBytes: number;
        },
      ) => {
        const snapshot = takeSnapshot();
        setUploadSession((current) =>
          current?.status === "uploading"
            ? {
                ...current,
                ...(snapshot.totalBytes === undefined
                  ? {}
                  : { totalBytes: snapshot.totalBytes }),
                uploadedBytes: Math.min(
                  snapshot.totalBytes ?? current.totalBytes,
                  snapshot.uploadedBytes,
                ),
                completedFiles: snapshot.completedFiles,
                completedFileIndexes: snapshot.completedFileIndexes,
                activeFileIndexes: snapshot.activeFileIndexes,
                activeFileIndex: snapshot.activeFileIndex,
                activeFileUploadedBytes: snapshot.activeFileUploadedBytes,
                updatedAt: Date.now(),
              }
            : current,
        );
      },
    );
    let publishedTotalBytes: number | undefined;
    const takeProgressSnapshot = () => {
      const fileBytes =
        activeFileIndex === null
          ? 0
          : (uploadedByFile.get(activeFileIndex) ?? 0);
      return {
        activeFileIndex,
        activeFileUploadedBytes:
          activeFileIndex === null
            ? 0
            : Math.min(
                files[activeFileIndex]?.file.size ?? fileBytes,
                fileBytes,
              ),
        completedFiles: completedFileIndexes.size,
        completedFileIndexes: Array.from(completedFileIndexes),
        activeFileIndexes: Array.from(activeFileIndexes),
        totalBytes: publishedTotalBytes,
        uploadedBytes,
      };
    };
    const publishProgress = (immediate = false, totalBytes?: number) => {
      publishedTotalBytes = totalBytes ?? publishedTotalBytes;
      progressPublisher.publish(takeProgressSnapshot, immediate);
    };

    // File transitions arrive far faster than frames once small files publish
    // in batches, so they share the coalesced progress frame.
    const startFile = (fileIndex: number) => {
      activeFileIndexes.add(fileIndex);
      activeFileIndex = fileIndex;
      publishProgress();
    };
    const completeFile = (fileIndex: number) => {
      const fileSize = files[fileIndex]?.file.size ?? 0;
      const recordedBytes = uploadedByFile.get(fileIndex) ?? 0;
      uploadedBytes += Math.max(0, fileSize - recordedBytes);
      uploadedByFile.set(fileIndex, fileSize);
      completedFileIndexes.add(fileIndex);
      activeFileIndexes.delete(fileIndex);
      if (activeFileIndex === fileIndex) {
        activeFileIndex = Array.from(activeFileIndexes).at(-1) ?? null;
      }
      publishProgress();
    };

    try {
      if (!vault.client) {
        throw new Error("The encrypted vault worker is not available.");
      }
      await uploadEncryptedSelections({
        selections: files,
        parentFolderId: parentFolderId ?? null,
        resolution,
        csrfToken,
        client: vault.client,
        openNode: vault.openNode,
        signal: controller.signal,
        onFileStart: startFile,
        onFileComplete: completeFile,
        onFileError: (fileIndex) => {
          failedFileIndex = fileIndex;
        },
        onProgress: (
          processedBytes,
          encryptedTotalBytes,
          fileIndex,
          fileProcessedBytes,
        ) => {
          activeFileIndex = fileIndex;
          uploadedBytes = processedBytes;
          uploadedByFile.set(fileIndex, fileProcessedBytes);
          publishProgress(false, encryptedTotalBytes);
        },
      });
      progressPublisher.flush();
      await finishSuccessfulUpload(controller.signal);
    } catch (uploadFailure) {
      uploadAbortRef.current = null;

      if (controller.signal.aborted || isAbortError(uploadFailure)) {
        setIsUploading(false);
        setUploadSession(null);
        return;
      }

      activeFileIndex = failedFileIndex ?? activeFileIndex;
      publishProgress(true);
      finishUploadWithError(
        getUploadFailureMessage(uploadFailure),
        activeFileIndex,
      );
    } finally {
      progressPublisher.cancel();
    }
  }

  async function finishSuccessfulUpload(signal: AbortSignal) {
    // The upload is committed, so this refresh will include it. Keep the
    // finalizing panel up until the list shows it instead of leaving a gap.
    await waitForListRefresh(
      refreshRoute([{ scope: "files", folderIds: [parentFolderId ?? ""] }]),
      signal,
    );
    setIsUploading(false);
    setUploadSession(null);
    uploadAbortRef.current = null;
  }

  function finishUploadWithError(
    message: string,
    activeFileIndex: number | null,
  ) {
    setIsUploading(false);
    setUploadSession((current) =>
      current
        ? {
            ...current,
            activeFileIndex,
            activeFileUploadedBytes:
              activeFileIndex === null ? 0 : current.activeFileUploadedBytes,
            status: "failed",
            error: message,
            updatedAt: Date.now(),
          }
        : current,
    );
  }

  async function handleSelection(files: UploadSelection[]) {
    if (files.length === 0 || isBusy) {
      return;
    }

    setUploadError(null);

    const folderSelection = isFolderSelection(files);
    if (folderSelection) {
      setPreparingMessage("Checking upload exclusions");
      setIsPreparingSelection(true);
      let prepared: PreparedFolderUploadSelection<UploadSelection>;
      try {
        [prepared] = await Promise.all([
          prepareFolderUploadSelection(files),
          loadUploadExclusionReviewDialog().catch(() => {
            throw new Error(
              "The folder could not be checked. Reload the page, then choose it again.",
            );
          }),
        ]);
      } catch (error) {
        setUploadError(
          error instanceof Error && error.message
            ? error.message
            : "The upload exclusion rules could not be read.",
        );
        return;
      } finally {
        setIsPreparingSelection(false);
      }

      if (prepared.error) {
        setUploadError(prepared.error);
        return;
      }

      if (prepared.reviewItems.length > 0) {
        setPendingUploadExclusionReview({ prepared });
        return;
      }

      if (prepared.files.length === 0) {
        setUploadError("No uploadable files remain in this folder.");
        return;
      }

      queueFolderOrUpload(prepared.files);
      return;
    }

    queueFolderOrUpload(files);
  }

  function confirmUploadExclusionReview(selectedFiles: UploadSelection[]) {
    if (!pendingUploadExclusionReview) return;

    const finalized = finalizeFolderUploadSelection(
      pendingUploadExclusionReview.prepared,
      selectedFiles,
    );
    if (finalized.error) {
      setUploadError(finalized.error);
      return;
    }

    setPendingUploadExclusionReview(null);
    queueFolderOrUpload(finalized.files, finalized.ignoredFiles);
  }

  function queueFolderOrUpload(files: UploadSelection[], ignoredFiles = 0) {
    if (folderZipPromptEnabled && isFolderSelection(files)) {
      setCompressionError(null);
      setPendingFolderUpload({
        files,
        archiveName: getFolderArchiveName(files),
        totalBytes: files.reduce(
          (total, selection) => total + selection.file.size,
          0,
        ),
        ignoredFiles,
      });
      return;
    }

    if (isFolderSelection(files)) {
      void prepareFolderUpload(files, ignoredFiles);
      return;
    }

    submitFiles(files, ignoredFiles);
  }

  async function prepareFolderUpload(
    files: UploadSelection[],
    ignoredFiles: number,
    replacementConfirmed = false,
  ) {
    if (vault.state !== "unlocked") {
      queuedVaultActionRef.current = {
        kind: "prepare-folder",
        upload: {
          files,
          ignoredFiles,
          replacementConfirmed,
        },
      };
      vault.requestUnlock();
      return;
    }

    preparationAbortRef.current?.abort();
    const controller = new AbortController();
    preparationAbortRef.current = controller;
    setPreparingMessage("Checking existing files");
    setIsPreparingSelection(true);
    setUploadError(null);

    try {
      const resolution = await resolveFolderUploadConflicts({
        relativePaths: files.map(({ relativePath }) => relativePath),
        parentFolderId: parentFolderId ?? null,
        loadChildren: (folderId) =>
          listUploadTreeChildren(folderId, controller.signal),
      });
      assertEncryptedResolutionReady(resolution);
      await loadReplacementGenerations(resolution, controller.signal);

      if (resolution.conflictPaths.length > 0 && !replacementConfirmed) {
        setPendingReplacementUpload({
          files,
          folderName: getFolderSelectionName(files),
          ignoredFiles,
          resolution,
        });
        return;
      }

      submitFiles(files, ignoredFiles, resolution, replacementConfirmed);
    } catch (error) {
      if (!isAbortError(error)) {
        setUploadError(
          error instanceof Error && error.message
            ? error.message
            : "Existing files could not be checked. Try the upload again.",
        );
      }
    } finally {
      if (preparationAbortRef.current === controller) {
        preparationAbortRef.current = null;
      }
      setIsPreparingSelection(false);
    }
  }

  function listUploadTreeChildren(
    folderId: string | null,
    signal: AbortSignal,
  ) {
    return loadUploadTreeChildren(folderId, {
      client: vault.client,
      resolveMetadata: vault.resolveMetadata,
      signal,
    });
  }

  /**
   * A replacement continues the generation of the file it replaces. The
   * listing already carries that number for every plan that fit its page; only
   * matched files it left out are read here, in batches.
   */
  async function loadReplacementGenerations(
    resolution: FolderUploadResolution,
    signal: AbortSignal,
  ) {
    const pending = Array.from(resolution.replacementFiles.values()).filter(
      (file) =>
        file.e2eeState === "encrypted" && file.generationNumber === undefined,
    );
    if (pending.length === 0) return;
    const byId = new Map(pending.map((file) => [file.id, file]));
    for (
      let offset = 0;
      offset < pending.length;
      offset += UPLOAD_REPLACEMENT_PLAN_BATCH_SIZE
    ) {
      const nodeIds = pending
        .slice(offset, offset + UPLOAD_REPLACEMENT_PLAN_BATCH_SIZE)
        .map((file) => file.id);
      let continuation: number | undefined;
      do {
        // Each continuation is issued by the previous page of the same batch.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const page = await getVaultMetadataPlans(
          csrfToken,
          nodeIds,
          continuation,
          signal,
        );
        for (const plan of page.plans) {
          const file = byId.get(plan.nodeId);
          if (!file) continue;
          if (
            plan.recordHash !== file.recordHash ||
            plan.recordVersion !== file.recordVersion
          ) {
            throw new Error(
              `“${file.name}” changed while the upload was being prepared. Upload the folder again.`,
            );
          }
          file.generationNumber = plan.generationNumber;
        }
        if (
          page.continuation !== undefined &&
          (!Number.isSafeInteger(page.continuation) ||
            page.continuation <= (continuation ?? -1))
        ) {
          throw new Error("The existing file listing could not be continued.");
        }
        continuation = page.continuation;
      } while (continuation !== undefined);
    }
    // getEncryptedReplacementVersion rejects any file still left without one.
  }

  function assertEncryptedResolutionReady(resolution: FolderUploadResolution) {
    const matched = [
      ...resolution.existingFolders.values(),
      ...resolution.replacementFiles.values(),
    ];
    if (matched.some(({ e2eeState }) => e2eeState !== "encrypted")) {
      throw new Error(
        "This existing folder is still being encrypted. Wait for vault migration to finish, then upload it again.",
      );
    }
  }

  function confirmReplacementUpload() {
    if (!pendingReplacementUpload) return;
    const pending = pendingReplacementUpload;
    setPendingReplacementUpload(null);
    submitFiles(pending.files, pending.ignoredFiles, pending.resolution, true);
  }

  const handlePaste = useEffectEvent((event: ClipboardEvent) => {
    if (event.defaultPrevented || !isPasteUploadTarget(event.target)) return;
    const { files, skippedFolders } = filesFromClipboard(event.clipboardData);
    if (files.length === 0) {
      if (skippedFolders > 0) {
        event.preventDefault();
        setUploadError("Folders cannot be pasted. Use Upload folder instead.");
      }
      return;
    }
    event.preventDefault();
    if (isBusy) {
      setUploadError(
        "Wait for the current upload to finish before pasting more files.",
      );
      return;
    }
    void handleSelection(
      files.map((file) => ({ file, relativePath: file.name })),
    );
  });

  useEffect(() => {
    const listener = (event: ClipboardEvent) => handlePaste(event);
    document.addEventListener("paste", listener);
    return () => document.removeEventListener("paste", listener);
  }, []);

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []).map((file) => ({
      file,
      relativePath: getBrowserRelativePath(file),
    }));

    event.currentTarget.value = "";
    void handleSelection(files);
  }

  function startFolderCompression() {
    if (!pendingFolderUpload || isCompressing) {
      return;
    }

    if (typeof Worker === "undefined") {
      setCompressionError(
        "This browser cannot create ZIP archives in the background.",
      );
      return;
    }

    setCompressionError(null);
    setIsCompressing(true);
    setCompressionProgress({
      processedBytes: 0,
      totalBytes: pendingFolderUpload.totalBytes,
      currentPath: "",
    });

    let worker: Worker;

    try {
      worker = new Worker(FOLDER_ZIP_WORKER_URL, {
        type: "module",
        name: "aeralyth-folder-zip",
      });
    } catch {
      setIsCompressing(false);
      setCompressionError(
        "The browser blocked the background ZIP worker. Upload the folder without compression instead.",
      );
      return;
    }

    zipWorkerRef.current = worker;
    worker.addEventListener(
      "message",
      (event: MessageEvent<FolderZipWorkerResponse>) => {
        if (zipWorkerRef.current !== worker) {
          return;
        }

        if (event.data.type === "progress") {
          setCompressionProgress(event.data);
          return;
        }

        if (event.data.type === "complete") {
          worker.terminate();
          zipWorkerRef.current = null;
          setIsCompressing(false);

          if (event.data.archive.size > MAX_UPLOAD_BYTES) {
            setCompressionError(
              "The generated ZIP is larger than the 2 GB upload limit.",
            );
            return;
          }

          const archiveFile = new File(
            [event.data.archive],
            pendingFolderUpload.archiveName,
            {
              type: "application/zip",
              lastModified: Date.now(),
            },
          );
          setPendingFolderUpload(null);
          submitFiles(
            [
              {
                file: archiveFile,
                relativePath: archiveFile.name,
              },
            ],
            pendingFolderUpload.ignoredFiles,
          );
          return;
        }

        if (event.data.type === "canceled") {
          worker.terminate();
          zipWorkerRef.current = null;
          setIsCompressing(false);
          setPendingFolderUpload(null);
          return;
        }

        worker.terminate();
        zipWorkerRef.current = null;
        setIsCompressing(false);
        setCompressionError(
          event.data.message || "The ZIP archive could not be created.",
        );
      },
    );
    const failZipWorker = () => {
      if (zipWorkerRef.current !== worker) return;
      worker.terminate();
      zipWorkerRef.current = null;
      setIsCompressing(false);
      setCompressionError(
        "The ZIP worker could not run. Upload the folder without compression, or reload the application and select the folder again.",
      );
    };
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      failZipWorker();
    });
    worker.addEventListener("messageerror", failZipWorker);
    try {
      worker.postMessage({
        type: "compress",
        compressionMode: "speed",
        sources: pendingFolderUpload.files.map(({ file, relativePath }) => ({
          file,
          path: relativePath,
        })),
      });
    } catch {
      failZipWorker();
    }
  }

  function uploadPendingFolder() {
    if (!pendingFolderUpload || isCompressing) {
      return;
    }

    const files = pendingFolderUpload.files;
    const ignoredFiles = pendingFolderUpload.ignoredFiles;
    setPendingFolderUpload(null);
    void prepareFolderUpload(files, ignoredFiles);
  }

  function cancelCompression() {
    zipWorkerRef.current?.postMessage({ type: "cancel" });
    zipWorkerRef.current?.terminate();
    zipWorkerRef.current = null;
    setIsCompressing(false);
    setPendingFolderUpload(null);
  }

  /**
   * Creates a folder, or writes a text file through the normal encrypted
   * upload path. Throws (keeping the dialog open) when the name is taken or
   * the vault is locked.
   */
  async function createNewItem(
    kind: NewItemKind,
    name: string,
    content: string,
  ) {
    if (!csrfToken) {
      throw new Error("Your session has expired. Sign in again.");
    }
    if (vault.state !== "unlocked" || !vault.client) {
      vault.requestUnlock();
      throw new Error("Unlock the vault, then press Create again.");
    }
    if (kind === "text" && isBusy) {
      throw new Error("Wait for the current upload to finish.");
    }
    const client = vault.client;
    const siblings = await readNewItemSiblings();
    const controller = new AbortController();
    const conflict = getSiblingConflict(
      name,
      siblings.map((entry) => entry.name),
    );
    if (conflict) throw new Error(conflict);

    if (kind === "text") {
      submitFiles([{ file: newTextFile(name, content), relativePath: name }]);
      return;
    }
    await createEncryptedFolder({
      name,
      parentId: parentFolderId ?? null,
      csrfToken,
      client,
      openNode: vault.openNode,
      signal: controller.signal,
    });
    await waitForListRefresh(
      refreshRoute([{ scope: "files", folderIds: [parentFolderId ?? ""] }]),
      controller.signal,
    );
  }

  function cancelUpload() {
    uploadAbortRef.current?.abort();
  }

  return {
    uploadError,
    activity,
    preparingMessage,
    uploadSession,
    fileInputRef,
    folderInputRef,
    handleFileChange,
    pendingUploadExclusionReview,
    pendingFolderUpload,
    pendingReplacementUpload,
    compressionError,
    compressionProgress,
    closePendingUploadExclusionReview: () =>
      setPendingUploadExclusionReview(null),
    closePendingFolderUpload: () => setPendingFolderUpload(null),
    closePendingReplacementUpload: () => setPendingReplacementUpload(null),
    confirmReplacementUpload,
    confirmUploadExclusionReview,
    uploadPendingFolder,
    startFolderCompression,
    cancelCompression,
    cancelUpload,
    dismissUploadSession: () => setUploadSession(null),
    newItemKind,
    openNewItem: setNewItemKind,
    closeNewItem: () => setNewItemKind(null),
    createNewItem,
  };
}

function UploadPanelView({
  uploadError,
  activity,
  preparingMessage,
  uploadSession,
  fileInputRef,
  folderInputRef,
  handleFileChange,
  pendingUploadExclusionReview,
  pendingFolderUpload,
  pendingReplacementUpload,
  compressionError,
  compressionProgress,
  closePendingUploadExclusionReview,
  closePendingFolderUpload,
  closePendingReplacementUpload,
  confirmReplacementUpload,
  confirmUploadExclusionReview,
  uploadPendingFolder,
  startFolderCompression,
  cancelCompression,
  cancelUpload,
  dismissUploadSession,
  newItemKind,
  openNewItem,
  closeNewItem,
  createNewItem,
}: ReturnType<typeof useUploadPanelController>) {
  const isBusy = activity !== "idle";
  const isCompressing = activity === "compressing";

  return (
    <div className="flex min-w-0 flex-col items-end gap-2 sm:flex-row sm:items-center">
      {uploadError ? (
        <div
          role="alert"
          className="flex max-w-sm items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <CircleAlert
            className="mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          <span className="leading-4">{uploadError}</span>
        </div>
      ) : null}

      {activity === "preparing" ? (
        <GhostLoader label={preparingMessage} />
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" disabled={isBusy}>
              <Plus className="size-4" aria-hidden="true" />
              New
              <ChevronDown className="size-4 opacity-70" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuItem onSelect={() => openNewItem("folder")}>
              <FolderPlus className="size-4" aria-hidden="true" />
              New folder
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openNewItem("text")}>
              <FilePlus className="size-4" aria-hidden="true" />
              New text file
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
              <FileUp className="size-4" aria-hidden="true" />
              Upload files
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => folderInputRef.current?.click()}>
              <FolderUp className="size-4" aria-hidden="true" />
              Upload folder
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      <input
        ref={fileInputRef}
        type="file"
        aria-label="Choose files to upload"
        multiple
        disabled={isBusy}
        className="sr-only"
        tabIndex={-1}
        onChange={handleFileChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        aria-label="Choose a folder to upload"
        multiple
        disabled={isBusy}
        className="sr-only"
        tabIndex={-1}
        onChange={handleFileChange}
        {...({
          webkitdirectory: "",
          directory: "",
        } as React.InputHTMLAttributes<HTMLInputElement>)}
      />

      {uploadSession ? (
        <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-end sm:right-6 sm:left-auto sm:bottom-6">
          <div className="pointer-events-auto">
            <UploadProgressPanel
              key={uploadSession.status}
              session={uploadSession}
              onCancel={cancelUpload}
              onDismiss={dismissUploadSession}
            />
          </div>
        </div>
      ) : null}

      {pendingUploadExclusionReview ? (
        <UploadExclusionReviewDialog
          items={pendingUploadExclusionReview.prepared.reviewItems}
          autoIncludedFiles={pendingUploadExclusionReview.prepared.files}
          gitIgnoreFileCount={
            pendingUploadExclusionReview.prepared.gitIgnoreFileCount
          }
          onClose={closePendingUploadExclusionReview}
          onContinue={confirmUploadExclusionReview}
        />
      ) : null}

      {pendingReplacementUpload ? (
        <FolderReplacementDialog
          pendingUpload={pendingReplacementUpload}
          onClose={closePendingReplacementUpload}
          onReplace={confirmReplacementUpload}
        />
      ) : null}

      {newItemKind ? (
        <NewItemDialog
          key={newItemKind}
          kind={newItemKind}
          onCreate={(name, content) =>
            createNewItem(newItemKind, name, content)
          }
          onClose={closeNewItem}
        />
      ) : null}

      {pendingFolderUpload ? (
        <FolderUploadDecisionDialog
          pendingUpload={pendingFolderUpload}
          isCompressing={isCompressing}
          compressionError={compressionError}
          compressionProgress={compressionProgress}
          onClose={closePendingFolderUpload}
          onUploadFolder={uploadPendingFolder}
          onCreateZip={startFolderCompression}
          onCancelCompression={cancelCompression}
        />
      ) : null}
    </div>
  );
}

function FolderReplacementDialog({
  pendingUpload,
  onClose,
  onReplace,
}: {
  pendingUpload: PendingReplacementUpload;
  onClose: () => void;
  onReplace: () => void;
}) {
  const conflictCount = pendingUpload.resolution.conflictPaths.length;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Replace {conflictCount.toLocaleString()} existing{" "}
            {conflictCount === 1 ? "file" : "files"}?
          </DialogTitle>
          <DialogDescription>
            In “{pendingUpload.folderName}”, matching files will be replaced and
            new files will be added. Everything else will stay unchanged.
          </DialogDescription>
        </DialogHeader>

        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={onReplace}>
            Replace and upload
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FolderUploadDecisionDialog({
  pendingUpload,
  isCompressing,
  compressionError,
  compressionProgress,
  onClose,
  onUploadFolder,
  onCreateZip,
  onCancelCompression,
}: {
  pendingUpload: PendingFolderUpload;
  isCompressing: boolean;
  compressionError: string | null;
  compressionProgress: CompressionProgress;
  onClose: () => void;
  onUploadFolder: () => void;
  onCreateZip: () => void;
  onCancelCompression: () => void;
}) {
  const progress = getProgressPercentage(
    compressionProgress.processedBytes,
    compressionProgress.totalBytes,
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isCompressing) {
          onClose();
        }
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        showCloseButton={!isCompressing}
        onEscapeKeyDown={(event) => {
          if (isCompressing) {
            event.preventDefault();
          }
        }}
        onPointerDownOutside={(event) => {
          if (isCompressing) {
            event.preventDefault();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {isCompressing
              ? "Creating ZIP archive"
              : "How should this folder be uploaded?"}
          </DialogTitle>
          <DialogDescription>
            {isCompressing
              ? "Compression stays in this browser. The server receives only the finished archive."
              : "Keep the folder browsable in Aeralyth or combine it into one ZIP before uploading."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-3 rounded-md border p-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Folder className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {pendingUpload.archiveName}
            </p>
            <p className="text-xs text-muted-foreground">
              {formatFolderSelectionSummary(pendingUpload)}
            </p>
          </div>
        </div>

        {isCompressing ? (
          <div className="space-y-4" role="status" aria-live="polite">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-4 text-xs">
                <span className="min-w-0 truncate text-muted-foreground">
                  {compressionProgress.currentPath || "Preparing files"}
                </span>
                <span className="shrink-0 font-medium tabular-nums">
                  {Math.round(progress)}%
                </span>
              </div>
              <Progress
                value={progress}
                aria-label="ZIP compression progress"
              />
              <p className="text-xs text-muted-foreground">
                {formatCompressionProgress(compressionProgress)}
              </p>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                onClick={onCancelCompression}
              >
                <X className="size-4" aria-hidden="true" />
                Cancel compression
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <>
            {compressionError ? (
              <p role="alert" className="text-sm text-destructive">
                {compressionError}
              </p>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="h-auto min-h-16 justify-start gap-3 rounded-md border border-transparent px-4 py-3 text-left whitespace-normal"
                onClick={onUploadFolder}
              >
                <FolderUp
                  className="size-5 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span className="min-w-0">
                  <span className="block font-semibold">
                    Upload uncompressed
                  </span>
                  <span className="mt-0.5 block text-xs font-normal leading-4 text-muted-foreground">
                    Keep the folder browsable
                  </span>
                </span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="h-auto min-h-16 justify-start gap-3 rounded-md border border-primary/70 px-4 py-3 text-left whitespace-normal hover:border-primary"
                onClick={onCreateZip}
              >
                <FileArchive
                  className="size-5 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span className="min-w-0">
                  <span className="block font-semibold">Compress to ZIP</span>
                  <span className="mt-0.5 block text-xs font-normal leading-4 text-muted-foreground">
                    Store it as one archive
                  </span>
                </span>
              </Button>
            </div>

            <DialogFooter>
              <Button type="button" variant="secondary" onClick={onClose}>
                Cancel
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function getBrowserRelativePath(file: File) {
  const relativePath = (file as File & { webkitRelativePath?: string })
    .webkitRelativePath;

  return relativePath || file.name;
}

/** A hidden tab or slow route must not hold the finished upload panel open. */
function waitForListRefresh(
  refresh: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Upload canceled", "AbortError"));
      return;
    }
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timeout);
      reject(new DOMException("Upload canceled", "AbortError"));
    };
    const timeout = setTimeout(finish, UPLOAD_LIST_REFRESH_WAIT_MS);
    signal.addEventListener("abort", abort, { once: true });
    void refresh.then(finish);
  });
}

function isFolderSelection(files: UploadSelection[]) {
  return files.some(({ relativePath }) =>
    relativePath.replaceAll("\\", "/").includes("/"),
  );
}

function getFolderArchiveName(files: UploadSelection[]) {
  const normalizedPaths = files.map(({ relativePath }) =>
    relativePath.replaceAll("\\", "/").replace(/^\/+/, ""),
  );
  const hasTopLevelFile = normalizedPaths.some((path) => !path.includes("/"));
  const roots = new Set<string>();
  for (const path of normalizedPaths) {
    if (!path.includes("/")) continue;
    const root = path.split("/", 1)[0];
    if (root) roots.add(root);
  }
  const fallbackName = `folder-upload-${new Date().toISOString().slice(0, 10)}`;
  const rootName =
    !hasTopLevelFile && roots.size === 1 ? Array.from(roots)[0] : fallbackName;
  const safeName = rootName
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Windows archive names must exclude ASCII control characters.
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 120);
  const archiveBaseName = (safeName || fallbackName).replace(/\.zip$/i, "");

  return `${archiveBaseName}.zip`;
}

function createUploadProgressSession(
  files: UploadSelection[],
  ignoredFiles: number,
): UploadProgressSession {
  const now = Date.now();
  const items = files.map(({ file, relativePath }) => ({
    name: file.name,
    path: relativePath.replaceAll("\\", "/") || file.name,
    sizeBytes: file.size,
  }));

  return {
    items,
    ignoredFiles,
    totalBytes: items.reduce((total, item) => total + item.sizeBytes, 0),
    uploadedBytes: 0,
    completedFiles: 0,
    completedFileIndexes: [],
    activeFileIndexes: [],
    activeFileIndex: null,
    activeFileUploadedBytes: 0,
    startedAt: now,
    updatedAt: now,
    status: "uploading",
    error: null,
  };
}

function getFolderSelectionName(files: UploadSelection[]) {
  const roots = new Set<string>();
  for (const { relativePath } of files) {
    const root = normalizeUploadPath(relativePath).split("/", 1)[0];
    if (root) roots.add(root);
  }
  return roots.size === 1
    ? (roots.values().next().value ?? "Selected folder")
    : "Selected folder";
}

function formatFolderSelectionSummary(pendingUpload: PendingFolderUpload) {
  const fileCount =
    pendingUpload.files.length === 1
      ? "1 file"
      : `${String(pendingUpload.files.length)} files`;

  const ignoredSummary =
    pendingUpload.ignoredFiles > 0
      ? ` · ${formatIgnoredFiles(pendingUpload.ignoredFiles)} excluded`
      : "";

  return `${fileCount} · ${formatUploadBytes(pendingUpload.totalBytes)}${ignoredSummary}`;
}

function formatIgnoredFiles(fileCount: number) {
  return `${fileCount.toLocaleString()} ${fileCount === 1 ? "file" : "files"}`;
}

function formatCompressionProgress(progress: CompressionProgress) {
  return `${formatUploadBytes(progress.processedBytes)} of ${formatUploadBytes(progress.totalBytes)} processed`;
}

function getProgressPercentage(processedBytes: number, totalBytes: number) {
  if (totalBytes <= 0) {
    return 0;
  }

  return Math.min(100, Math.max(0, (processedBytes / totalBytes) * 100));
}

function formatUploadBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let unitIndex = 0;
  let size = value;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }

  const formattedSize =
    size >= 10 || unitIndex === 0 ? size.toFixed(0) : size.toFixed(1);

  return `${formattedSize} ${units[unitIndex]}`;
}
