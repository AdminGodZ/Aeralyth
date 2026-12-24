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
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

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
  displayPreview,
  hasCachedPreview,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LOOKAHEAD_BYTES,
  openPreview,
  type PreviewKind,
  type PreviewVault,
  prefetchPreview,
  previewBlobType,
  previewStreams,
  readPreview,
  rememberPlayedPreview,
} from "@/features/vault/file-preview";
import { EncryptedMediaFile } from "@/features/vault/media-stream";
import { useOptionalVault } from "@/features/vault/vault-provider";
import { isAbortError } from "@/lib/abort";
import { randomFileToken } from "@/lib/browser-download";
import { formatBytes } from "@/lib/format";
import { canStreamMedia, mediaPaths, serveMedia } from "@/lib/stream-download";
import { cn } from "@/lib/utils";

/** Long text files show their beginning; the rest is a download away. */
const MAX_TEXT_PREVIEW_CHARACTERS = 1_000_000;

/**
 * What previews read through outside the owner's vault, such as on a
 * share-link page. Without one they read through the signed-in owner's vault.
 */
export const PreviewVaultContext = createContext<PreviewVault | null>(null);

function usePreviewVault(): PreviewVault | null {
  const provided = useContext(PreviewVaultContext);
  const owner = useOptionalVault();
  return provided ?? owner;
}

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
  | {
      status: "streaming";
      media: EncryptedMediaFile;
      type: string;
      /** Reads the whole file instead when the player frame cannot load. */
      onUnavailable(): void;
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
    return <PreviewLoading kind={entry.kind} progress={state.progress} />;
  }

  if (state.status === "streaming" && !renderFailed) {
    const player = (
      <StreamedPlayer
        entry={entry}
        media={state.media}
        type={state.type}
        onUnavailable={state.onUnavailable}
        onError={() => setRenderFailed(true)}
      />
    );
    return entry.kind === "audio" ? <AudioFrame>{player}</AudioFrame> : player;
  }

  if (state.status === "ready" && !renderFailed) {
    switch (entry.kind) {
      case "image":
        return (
          // biome-ignore lint/performance/noImgElement: a decrypted image cannot go through the image optimizer.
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
          <AudioFrame>
            {/* biome-ignore lint/a11y/useMediaCaption: files from the vault carry no caption tracks. */}
            <audio
              src={state.url}
              controls
              className="w-full"
              onError={() => setRenderFailed(true)}
            />
          </AudioFrame>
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

function PreviewLoading({
  kind,
  progress,
}: {
  kind: PreviewKind;
  progress: number | null;
}) {
  return (
    <p
      role="status"
      className="flex items-center gap-2 text-sm text-muted-foreground"
    >
      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
      Decrypting {KIND_LABELS[kind]}
      {progress === null ? "…" : ` ${Math.round(progress)}%`}
    </p>
  );
}

function AudioFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex w-full max-w-md flex-col items-center gap-4">
      <Music className="size-10 text-muted-foreground" aria-hidden="true" />
      {children}
    </div>
  );
}

/** The player document answers at once; past this it is not coming. */
const PLAYER_FRAME_TIMEOUT_MS = 5_000;

/**
 * Plays a file that is still downloading. The player sits in an empty document
 * inside the download worker's scope, because only from there does the browser
 * ask the worker for its bytes (see public/download-sw.js). It looks and
 * behaves like a player in this page: same size, same colors, same keys.
 */
function StreamedPlayer({
  entry,
  media,
  type,
  onUnavailable,
  onError,
}: {
  entry: FilePreviewEntry;
  media: EncryptedMediaFile;
  type: string;
  onUnavailable(): void;
  onError(): void;
}) {
  const [id] = useState(randomFileToken);
  const [ready, setReady] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const paths = mediaPaths(id);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!stopRef.current) onUnavailable();
    }, PLAYER_FRAME_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      stopRef.current?.();
      stopRef.current = null;
    };
  }, [onUnavailable]);

  const start = (frame: HTMLIFrameElement) => {
    const { contentWindow: view, contentDocument: page } = frame;
    if (stopRef.current) return;
    if (!view || !page || view.location.pathname !== paths.player) {
      onUnavailable();
      return;
    }
    stopRef.current = serveMedia(view, media, type);
    const style = getComputedStyle(frame);
    // Matching color schemes keep the frame's background transparent.
    page.documentElement.style.cssText = `height:100%;color-scheme:${style.colorScheme}`;
    page.body.style.cssText =
      "margin:0;height:100%;display:flex;align-items:center;justify-content:center";
    const player = page.createElement(
      entry.kind === "audio" ? "audio" : "video",
    ) as HTMLVideoElement;
    player.controls = true;
    player.playsInline = true;
    player.style.cssText =
      entry.kind === "audio"
        ? "width:100%"
        : `max-width:100%;max-height:100%;background:black;border-radius:${style.borderRadius}`;
    player.addEventListener("loadedmetadata", () => setReady(true));
    player.addEventListener("error", onError);
    // Escape closes the preview and arrows step through files, except on the
    // player itself, which keeps its arrow keys.
    view.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" && event.target === player) return;
      const forwarded = new KeyboardEvent("keydown", {
        key: event.key,
        code: event.code,
        bubbles: true,
        cancelable: true,
      });
      if (!frame.dispatchEvent(forwarded)) event.preventDefault();
    });
    player.src = paths.media;
    page.body.append(player);
  };

  return (
    <>
      {ready ? null : <PreviewLoading kind={entry.kind} progress={null} />}
      <iframe
        src={paths.player}
        title={entry.name}
        allow="autoplay; fullscreen; picture-in-picture"
        className={cn(
          "w-full rounded-md",
          entry.kind === "audio" ? "h-14" : "h-full",
          !ready && "invisible absolute",
        )}
        onLoad={(event) => start(event.currentTarget)}
      />
    </>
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
  const vault = usePreviewVault();
  const client = vault?.client ?? null;
  const openNode = vault?.openNode ?? null;
  const getPlan = vault?.getPlan;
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
        prefetchPreview(neighbour, { client, openNode, getPlan });
      }
    }
  }, [client, getPlan, nextKey, openNode, previousKey, ready]);
}

function useFilePreview(entry: FilePreviewEntry | null): PreviewState {
  const vault = usePreviewVault();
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
  const getPlan = vault?.getPlan;
  const streams = previewStreams(kind, entry?.sizeBytes ?? 0);
  // The one file whose player frame could not load, if any.
  const [unstreamedKey, setUnstreamedKey] = useState<string | null>(null);
  // The record hash restarts the preview when the file is replaced while open.
  const previewKey = entryId ? `${entryId}:${recordHash ?? ""}` : null;
  const streamable =
    streams && e2eeState === "encrypted" && unstreamedKey !== previewKey;
  const readWhole = useCallback(
    () => setUnstreamedKey(previewKey),
    [previewKey],
  );

  useEffect(() => {
    if (!entryId || !previewKey || !kind) return;
    const setState = (state: PreviewState) =>
      setTagged({ key: previewKey, state });
    if (tooLarge) {
      setState({ status: "too-large" });
      return;
    }
    const controller = new AbortController();
    let releaseUrl: (() => void) | null = null;
    let media: EncryptedMediaFile | null = null;
    const fail = (failure: unknown) => {
      if (controller.signal.aborted || isAbortError(failure)) return;
      setState({
        status: "error",
        message:
          failure instanceof Error && failure.message
            ? failure.message
            : "The file could not be previewed.",
      });
    };
    setState({ status: "loading", progress: null });
    void (async () => {
      try {
        if (!openNode) throw new Error("Unlock the vault to open this file.");
        const access = { client, openNode, getPlan };
        const target = {
          id: entryId,
          e2eeState,
          vaultRecordHash: recordHash,
        };
        if (streamable && !hasCachedPreview(target)) {
          const [supported, opened] = await Promise.all([
            canStreamMedia(),
            openPreview(target, access, controller.signal),
          ]);
          controller.signal.throwIfAborted();
          if (supported) {
            media = new EncryptedMediaFile(opened);
            rememberPlayedPreview(target, opened, media);
            // The whole file is verified once it has arrived. A file that
            // fails then stops playing.
            media.verified.catch(fail);
            setState({
              status: "streaming",
              media,
              type: previewBlobType(kind, opened.manifest.mimeType ?? mimeType),
              onUnavailable: readWhole,
            });
            return;
          }
        }
        const options = {
          signal: controller.signal,
          onProgress(progress: number) {
            if (!controller.signal.aborted) {
              setState({ status: "loading", progress });
            }
          },
        };
        const read = await readPreview(target, access, options);
        let text: string | null = null;
        let truncated = false;
        if (kind === "text") {
          const full = await read.blob.text();
          truncated = full.length > MAX_TEXT_PREVIEW_CHARACTERS;
          text = truncated ? full.slice(0, MAX_TEXT_PREVIEW_CHARACTERS) : full;
        }
        controller.signal.throwIfAborted();
        // The blob gets the type it is shown as: a PDF opens in the viewer and
        // text never renders as markup.
        const { url, blob, release } = await displayPreview(
          kind,
          read.blob,
          read.mimeType ?? mimeType,
        );
        if (controller.signal.aborted) {
          release();
          return;
        }
        releaseUrl = release;
        setState({ status: "ready", url, blob, text, truncated });
      } catch (failure) {
        fail(failure);
      }
    })();
    return () => {
      controller.abort();
      media?.close();
      releaseUrl?.();
    };
  }, [
    client,
    e2eeState,
    entryId,
    getPlan,
    kind,
    mimeType,
    openNode,
    previewKey,
    readWhole,
    recordHash,
    streamable,
    tooLarge,
  ]);

  return tagged && tagged.key === previewKey
    ? tagged.state
    : { status: "loading", progress: null };
}
