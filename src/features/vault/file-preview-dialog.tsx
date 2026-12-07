"use client";

import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileX,
  LoaderCircle,
  Music,
  X,
} from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  clipboardWriteSupported,
  copyFileToClipboard,
  copyKindOf,
} from "@/features/vault/copy-to-clipboard";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LOOKAHEAD_BYTES,
  type PreviewKind,
  prefetchPreview,
  previewBlobType,
  readPreview,
} from "@/features/vault/file-preview";
import { useOptionalVault } from "@/features/vault/vault-provider";
import { isAbortError } from "@/lib/abort";
import { formatBytes } from "@/lib/format";

/** Long text files show their beginning; the rest is a download away. */
const MAX_TEXT_PREVIEW_CHARACTERS = 1_000_000;

/**
 * Reads a file for preview outside the owner's vault, such as on a share-link
 * page. Without one, previews read through the signed-in owner's vault.
 */
export type FilePreviewReader = (
  entryId: string,
  options: { signal: AbortSignal; onProgress(value: number): void },
) => Promise<{ blob: Blob; mimeType: string | null }>;

export const FilePreviewReaderContext = createContext<FilePreviewReader | null>(
  null,
);

export type FilePreviewEntry = {
  id: string;
  name: string;
  sizeBytes: number;
  kind: PreviewKind;
  mimeType: string | null;
  e2eeState: "legacy" | "staged" | "encrypted";
  vaultRecordHash: string | null;
};

type PreviewState =
  | { status: "loading"; progress: number | null }
  | {
      status: "ready";
      url: string;
      blob: Blob;
      text: string | null;
      truncated: boolean;
    }
  | { status: "too-large" }
  | { status: "error"; message: string };

const KIND_LABELS: Record<PreviewKind, string> = {
  image: "image",
  video: "video",
  audio: "audio file",
  pdf: "PDF",
  text: "file",
};

export function FilePreviewDialog({
  entries,
  activeId,
  downloading,
  onActiveIdChange,
  onClose,
  onDownload,
}: {
  /** Every previewable file in the listing, in display order. */
  entries: FilePreviewEntry[];
  activeId: string;
  downloading: boolean;
  onActiveIdChange(id: string): void;
  onClose(): void;
  onDownload(entry: FilePreviewEntry): void;
}) {
  const index = entries.findIndex((entry) => entry.id === activeId);
  const entry = index === -1 ? null : entries[index];
  const previous = index > 0 ? entries[index - 1] : null;
  const next =
    index !== -1 && index + 1 < entries.length ? entries[index + 1] : null;
  const preview = useFilePreview(entry);
  usePreviewLookahead(preview.status === "ready", next, previous);
  const copy = useCopyFeedback(entry?.id ?? null);
  const copyKind = entry ? copyKindOf(entry.kind, entry.sizeBytes) : null;

  useEffect(() => {
    if (!entry) onClose();
  }, [entry, onClose]);

  if (!entry) return null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(90dvh,960px)] max-w-[calc(100%-1rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(calc(100%-4rem),1280px)]"
        onKeyDown={(event) => {
          // Media controls and text selection keep their own arrow keys.
          if (
            event.target instanceof HTMLMediaElement ||
            entry.kind === "text"
          ) {
            return;
          }
          if (event.key === "ArrowLeft" && previous) {
            event.preventDefault();
            onActiveIdChange(previous.id);
          } else if (event.key === "ArrowRight" && next) {
            event.preventDefault();
            onActiveIdChange(next.id);
          }
        }}
      >
        <div className="flex min-h-14 shrink-0 items-center gap-3 border-b px-4 py-2">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate leading-5">
              {entry.name}
            </DialogTitle>
            <DialogDescription className="text-xs tabular-nums">
              {formatBytes(entry.sizeBytes)}
              {entries.length > 1 ? ` · ${index + 1} of ${entries.length}` : ""}
              {copy.message ? ` · ${copy.message}` : ""}
            </DialogDescription>
          </div>
          {copyKind && clipboardWriteSupported() ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={preview.status !== "ready"}
              onClick={() => {
                if (preview.status !== "ready") return;
                copy.run(
                  copyFileToClipboard(copyKind, Promise.resolve(preview.blob)),
                );
              }}
              aria-label={`Copy ${entry.name}`}
              title={copyKind === "image" ? "Copy image" : "Copy text"}
            >
              {copy.copied ? (
                <Check className="size-4" aria-hidden="true" />
              ) : (
                <Copy className="size-4" aria-hidden="true" />
              )}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={downloading}
            onClick={() => onDownload(entry)}
            aria-label={`Download ${entry.name}`}
            title="Download"
          >
            {downloading ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <Download className="size-4" aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close preview"
            title="Close"
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>

        <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black/[3%] p-4 dark:bg-white/[2%]">
          <PreviewBody
            key={`${entry.id}:${entry.vaultRecordHash ?? ""}`}
            entry={entry}
            state={preview}
            downloading={downloading}
            onDownload={() => onDownload(entry)}
          />
          {previous ? (
            <PreviewStepButton
              side="left"
              label={`Previous file: ${previous.name}`}
              onClick={() => onActiveIdChange(previous.id)}
            />
          ) : null}
          {next ? (
            <PreviewStepButton
              side="right"
              label={`Next file: ${next.name}`}
              onClick={() => onActiveIdChange(next.id)}
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PreviewBody({
  entry,
  state,
  downloading,
  onDownload,
}: {
  entry: FilePreviewEntry;
  state: PreviewState;
  downloading: boolean;
  onDownload(): void;
}) {
  const [renderFailed, setRenderFailed] = useState(false);

  if (state.status === "loading") {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        Decrypting {KIND_LABELS[entry.kind]}
        {state.progress === null ? "…" : ` ${Math.round(state.progress)}%`}
      </p>
    );
  }

  if (state.status === "ready" && !renderFailed) {
    switch (entry.kind) {
      case "image":
        return (
          // biome-ignore lint/performance/noImgElement: a decrypted blob URL cannot go through the image optimizer.
          <img
            src={state.url}
            alt={entry.name}
            className="max-h-full max-w-full object-contain select-none"
            draggable={false}
            onError={() => setRenderFailed(true)}
          />
        );
      case "video":
        return (
          // biome-ignore lint/a11y/useMediaCaption: files from the vault carry no caption tracks.
          <video
            src={state.url}
            controls
            playsInline
            className="max-h-full max-w-full rounded-md bg-black"
            onError={() => setRenderFailed(true)}
          />
        );
      case "audio":
        return (
          <div className="flex w-full max-w-md flex-col items-center gap-4">
            <Music
              className="size-10 text-muted-foreground"
              aria-hidden="true"
            />
            {/* biome-ignore lint/a11y/useMediaCaption: files from the vault carry no caption tracks. */}
            <audio
              src={state.url}
              controls
              className="w-full"
              onError={() => setRenderFailed(true)}
            />
          </div>
        );
      case "pdf":
        return (
          <iframe
            src={state.url}
            title={entry.name}
            className="size-full rounded-md border bg-white"
          />
        );
      case "text":
        return (
          <div className="flex size-full flex-col gap-2">
            <pre className="min-h-0 flex-1 overflow-auto rounded-md border bg-background p-4 text-left font-mono text-xs leading-relaxed break-words whitespace-pre-wrap select-text sm:text-sm">
              {state.text}
            </pre>
            {state.truncated ? (
              <p className="shrink-0 text-xs text-muted-foreground">
                Showing the beginning of this file. Download it to see the rest.
              </p>
            ) : null}
          </div>
        );
    }
  }

  const message =
    state.status === "too-large"
      ? `Files like this larger than ${formatBytes(MAX_PREVIEW_BYTES[entry.kind])} open as a download.`
      : state.status === "error"
        ? state.message
        : `This browser cannot play or display this ${KIND_LABELS[entry.kind]}.`;
  return (
    <div className="flex max-w-sm flex-col items-center gap-3 text-center">
      <FileX className="size-6 text-muted-foreground" aria-hidden="true" />
      <p role="alert" className="text-sm text-muted-foreground">
        {message}
      </p>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={downloading}
        onClick={onDownload}
      >
        <Download className="size-4" aria-hidden="true" />
        Download instead
      </Button>
    </div>
  );
}

function PreviewStepButton({
  side,
  label,
  onClick,
}: {
  side: "left" | "right";
  label: string;
  onClick(): void;
}) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <Button
      type="button"
      variant="secondary"
      size="icon-lg"
      className={`absolute top-1/2 -translate-y-1/2 rounded-full shadow-sm ${side === "left" ? "left-3" : "right-3"}`}
      onClick={onClick}
      aria-label={label}
      title={side === "left" ? "Previous (←)" : "Next (→)"}
    >
      <Icon className="size-5" aria-hidden="true" />
    </Button>
  );
}

/** A short-lived "Copied" confirmation for the file it belongs to. */
function useCopyFeedback(entryId: string | null) {
  const [state, setState] = useState<{
    id: string;
    copied: boolean;
    message: string;
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const current = state && state.id === entryId ? state : null;
  return {
    copied: current?.copied ?? false,
    message: current?.message ?? null,
    run(copying: Promise<void>) {
      if (!entryId) return;
      const id = entryId;
      copying.then(
        () => setState({ id, copied: true, message: "Copied" }),
        (failure: unknown) =>
          setState({
            id,
            copied: false,
            message:
              failure instanceof Error && failure.message
                ? failure.message
                : "Copying failed",
          }),
      );
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setState(null), 2500);
    },
  };
}

/**
 * Once the open file is on screen, reads the files either side of it, so the
 * arrow keys show the next one from memory. Video and audio are left out:
 * they are the large ones, and stepping past them should not download them.
 */
function usePreviewLookahead(
  ready: boolean,
  next: FilePreviewEntry | null,
  previous: FilePreviewEntry | null,
): void {
  // A share-link page reads through its own reader and has no vault to
  // read ahead with.
  const reader = useContext(FilePreviewReaderContext);
  const vault = useOptionalVault();
  const client = reader ? null : (vault?.client ?? null);
  const openNode = vault?.openNode ?? null;
  // The listing rebuilds these objects on every render; the effect follows
  // the files they name instead.
  const neighboursRef = useRef({ next, previous });
  neighboursRef.current = { next, previous };
  const nextKey = next ? `${next.id}:${next.vaultRecordHash ?? ""}` : null;
  const previousKey = previous
    ? `${previous.id}:${previous.vaultRecordHash ?? ""}`
    : null;
  useEffect(() => {
    if (!ready || !client || !openNode || (!nextKey && !previousKey)) return;
    const neighbours = neighboursRef.current;
    // The next file first: it is the likelier step.
    for (const neighbour of [neighbours.next, neighbours.previous]) {
      if (
        neighbour &&
        (neighbour.kind === "image" ||
          neighbour.kind === "pdf" ||
          neighbour.kind === "text") &&
        neighbour.sizeBytes <= MAX_PREVIEW_LOOKAHEAD_BYTES
      ) {
        prefetchPreview(neighbour, { client, openNode });
      }
    }
  }, [client, nextKey, openNode, previousKey, ready]);
}

function useFilePreview(entry: FilePreviewEntry | null): PreviewState {
  const reader = useContext(FilePreviewReaderContext);
  const vault = useOptionalVault();
  // Each state names the file it belongs to, so switching files never shows
  // the previous file's revoked URL.
  const [tagged, setTagged] = useState<{
    key: string;
    state: PreviewState;
  } | null>(null);
  const entryId = entry?.id ?? null;
  const recordHash = entry?.vaultRecordHash ?? null;
  const e2eeState = entry?.e2eeState ?? "encrypted";
  const kind = entry?.kind ?? null;
  const mimeType = entry?.mimeType ?? null;
  const tooLarge = kind
    ? (entry?.sizeBytes ?? 0) > MAX_PREVIEW_BYTES[kind]
    : false;
  const client = vault?.client ?? null;
  const openNode = vault?.openNode ?? null;
  // The record hash restarts the preview when the file is replaced while open.
  const previewKey = entryId ? `${entryId}:${recordHash ?? ""}` : null;

  useEffect(() => {
    if (!entryId || !previewKey || !kind) return;
    const setState = (state: PreviewState) =>
      setTagged({ key: previewKey, state });
    if (tooLarge) {
      setState({ status: "too-large" });
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setState({ status: "loading", progress: null });
    void (async () => {
      try {
        const options = {
          signal: controller.signal,
          onProgress(progress: number) {
            if (!controller.signal.aborted) {
              setState({ status: "loading", progress });
            }
          },
        };
        let read: { blob: Blob; mimeType: string | null };
        if (reader) {
          read = await reader(entryId, options);
        } else if (openNode) {
          read = await readPreview(
            { id: entryId, e2eeState, vaultRecordHash: recordHash },
            { client, openNode },
            options,
          );
        } else {
          throw new Error("Unlock the vault to open this file.");
        }
        // The blob gets the type it is shown as: a PDF opens in the viewer and
        // text never renders as markup.
        const blob = new Blob([read.blob], {
          type: previewBlobType(kind, read.mimeType ?? mimeType),
        });
        let text: string | null = null;
        let truncated = false;
        if (kind === "text") {
          const full = await blob.text();
          truncated = full.length > MAX_TEXT_PREVIEW_CHARACTERS;
          text = truncated ? full.slice(0, MAX_TEXT_PREVIEW_CHARACTERS) : full;
        }
        controller.signal.throwIfAborted();
        objectUrl = URL.createObjectURL(blob);
        setState({ status: "ready", url: objectUrl, blob, text, truncated });
      } catch (failure) {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setState({
          status: "error",
          message:
            failure instanceof Error && failure.message
              ? failure.message
              : "The file could not be previewed.",
        });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    client,
    e2eeState,
    entryId,
    kind,
    mimeType,
    openNode,
    previewKey,
    reader,
    recordHash,
    tooLarge,
  ]);

  return tagged && tagged.key === previewKey
    ? tagged.state
    : { status: "loading", progress: null };
}
