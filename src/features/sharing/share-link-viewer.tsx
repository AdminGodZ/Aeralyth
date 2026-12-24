"use client";

import {
  ArrowRight,
  CalendarClock,
  ChevronRight,
  CircleAlert,
  Download,
  Eye,
  File,
  Folder,
  Globe2,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatShareExpiration } from "@/features/sharing/share-dates";
import { takeEarlyLinkRoot } from "@/features/sharing/share-link-early-start";
import {
  getVaultLinkChildren,
  getVaultLinkDownloadPlan,
  getVaultLinkRoot,
  type VaultLinkChildrenPage,
  VaultLinkError,
  type VaultLinkFailure,
  type VaultLinkRoot,
} from "@/features/sharing/vault-link-api";
import { downloadEncryptedFile } from "@/features/vault/encrypted-download";
import {
  canPreview,
  clearPreviewCache,
  type PreviewVault,
  previewKindOf,
  warmPreview,
} from "@/features/vault/file-preview";
import {
  FilePreviewDialog,
  type FilePreviewEntry,
  PreviewVaultContext,
} from "@/features/vault/file-preview-dialog";
import { toBase64Url, type VaultManifest } from "@/features/vault/protocol";
import {
  deriveShareLinkAccessToken,
  parseShareLinkFragment,
  SHARE_LINK_PATH_PREFIX,
  type ShareLinkSecret,
  shareLinkFragment,
} from "@/features/vault/share-link-key";
import { VaultCryptoClient } from "@/features/vault/vault-client";
import { isAbortError } from "@/lib/abort";
import { formatBytes } from "@/lib/format";

/** How long the pointer rests on a file before its preview is prepared. */
const PREVIEW_REST_MS = 80;

/** Holds a link's key across the sign-in redirect, which drops the fragment. */
const PENDING_KEY_STORAGE_PREFIX = "aeralyth:share-link-key:";

const dateFormatter = new Intl.DateTimeFormat("en", { dateStyle: "medium" });

type ViewerFailure = VaultLinkFailure | "missing-key" | "damaged";

type LinkSession = {
  shareId: string;
  accessToken: string;
  root: VaultLinkRoot;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  /** A shared folder's first page, requested while its name was decrypted. */
  firstPage: Promise<VaultLinkChildrenPage> | null;
};

type SessionState =
  | { status: "loading" }
  | { status: "failed"; failure: ViewerFailure; message: string | null }
  | { status: "ready"; session: LinkSession };

type LinkEntry = {
  id: string;
  name: string;
  entryType: "file" | "folder";
  sizeBytes: number;
  mimeType: string | null;
  lastModified: number;
  recordHash: string;
};

export function ShareLinkViewer({ shareId }: { shareId: string }) {
  const state = useLinkSession(shareId);
  if (state.status === "loading") return <LoadingCard />;
  if (state.status === "failed") {
    return (
      <FailureCard
        shareId={shareId}
        failure={state.failure}
        message={state.message}
      />
    );
  }
  return <SharedItem session={state.session} />;
}

function useLinkSession(shareId: string): SessionState {
  const [state, setState] = useState<SessionState>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    let client: VaultCryptoClient | null = null;
    void (async () => {
      const secret = readLinkSecret(shareId);
      if (!secret) {
        setState({ status: "failed", failure: "missing-key", message: null });
        return;
      }
      const { linkKey, owner } = secret;
      try {
        // The worker compiles while the item is requested.
        client = new VaultCryptoClient();
        const token = await deriveShareLinkAccessToken(linkKey, shareId);
        const accessToken = toBase64Url(token);
        token.fill(0);
        const root = await getVaultLinkRoot(
          shareId,
          accessToken,
          controller.signal,
          takeEarlyLinkRoot(shareId),
        );
        controller.signal.throwIfAborted();
        const firstPage =
          root.entryType === "folder"
            ? getVaultLinkChildren(
                shareId,
                accessToken,
                root.rootNodeId,
                null,
                controller.signal,
              )
            : null;
        // The listing reports a failure when it asks for this page.
        firstPage?.catch(() => undefined);
        await client.openLinkSession({
          shareId,
          epoch: root.epoch,
          linkKey,
          owner,
        });
        const [opened] = await client.openMetadataPlans([root.plan], {
          concurrency: 1,
          priorityCount: 0,
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (opened?.status !== "ready") {
          setState({ status: "failed", failure: "damaged", message: null });
          return;
        }
        setState({
          status: "ready",
          session: {
            shareId,
            accessToken,
            root,
            manifest: opened.manifest,
            client,
            firstPage,
          },
        });
      } catch (failure) {
        if (controller.signal.aborted || isAbortError(failure)) return;
        if (failure instanceof VaultLinkError) {
          if (failure.failure === "sign-in") {
            rememberLinkSecret(shareId, secret);
          }
          setState({
            status: "failed",
            failure: failure.failure,
            message: failure.message,
          });
        } else {
          setState({
            status: "failed",
            failure: "damaged",
            message: failure instanceof Error ? failure.message : null,
          });
        }
      } finally {
        linkKey.fill(0);
      }
    })();
    return () => {
      controller.abort();
      void client?.close();
    };
  }, [shareId]);

  return state;
}

function readLinkSecret(shareId: string): ShareLinkSecret | null {
  const fromFragment = parseShareLinkFragment(window.location.hash);
  if (fromFragment) return fromFragment;
  try {
    const storageKey = PENDING_KEY_STORAGE_PREFIX + shareId;
    const stored = window.sessionStorage.getItem(storageKey);
    window.sessionStorage.removeItem(storageKey);
    const restored = stored ? parseShareLinkFragment(stored) : null;
    if (restored && stored) {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}#${stored}`,
      );
    }
    return restored;
  } catch {
    return null;
  }
}

function rememberLinkSecret(shareId: string, secret: ShareLinkSecret): void {
  try {
    window.sessionStorage.setItem(
      PENDING_KEY_STORAGE_PREFIX + shareId,
      shareLinkFragment(secret),
    );
  } catch {
    // Without session storage the person opens the link again after signing in.
  }
}

function SharedItem({ session }: { session: LinkSession }) {
  const { root, manifest } = session;
  const isFolder = manifest.entryType === "folder";
  const rootEntry = useMemo<LinkEntry>(
    () => entryFromManifest(root.rootNodeId, root.plan.recordHash, manifest),
    [manifest, root.plan.recordHash, root.rootNodeId],
  );
  const transfers = useTransfers(session);

  return (
    <PreviewVaultContext.Provider value={transfers.previewVault}>
      <section className="overflow-hidden rounded-3xl bg-card/90 shadow-2xl shadow-black/10 backdrop-blur-xl dark:bg-card/80 dark:shadow-black/30">
        <header className="min-w-0 px-5 py-6 sm:px-8 sm:py-7">
          <div className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              {isFolder ? (
                <Folder className="size-5" aria-hidden="true" />
              ) : (
                <File className="size-5" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <h1 className="truncate font-display text-2xl font-semibold">
                {manifest.name}
              </h1>
              <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
                <ShieldCheck className="size-4" aria-hidden="true" />
                End-to-end encrypted. Decrypted in your browser.
              </p>
            </div>
          </div>
          <LinkFacts
            accessScope={root.accessScope}
            expiresAt={root.expiresAt}
          />
        </header>

        <div className="bg-muted/40 p-3 sm:p-5">
          {transfers.error ? (
            <p
              role="alert"
              className="mb-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive"
            >
              {transfers.error}
            </p>
          ) : null}
          {isFolder ? (
            <FolderBrowser
              session={session}
              rootName={manifest.name}
              transfers={transfers}
            />
          ) : (
            <FileCard entry={rootEntry} transfers={transfers} />
          )}
        </div>
      </section>
      <p className="mx-auto mt-4 max-w-xl px-5 text-center text-xs text-muted-foreground">
        The address of this page contains the key that opens the item, and your
        browser keeps it in its history. On a computer you share, remove it
        there when you are done.
      </p>
      {transfers.previewId ? (
        <FilePreviewDialog
          entries={transfers.previewEntries}
          activeId={transfers.previewId}
          downloading={transfers.downloadingId === transfers.previewId}
          onActiveIdChange={transfers.setPreviewId}
          onClose={transfers.closePreview}
          onDownload={(target) => {
            const entry = transfers.previewEntries.find(
              (candidate) => candidate.id === target.id,
            );
            if (entry) {
              void transfers.download({
                id: entry.id,
                name: entry.name,
                entryType: "file",
                sizeBytes: entry.sizeBytes,
                mimeType: entry.mimeType,
                lastModified: 0,
                recordHash: entry.vaultRecordHash ?? "",
              });
            }
          }}
        />
      ) : null}
    </PreviewVaultContext.Provider>
  );
}

type Transfers = ReturnType<typeof useTransfers>;

function useTransfers(session: LinkSession) {
  const { client, shareId, accessToken } = session;
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewEntries, setPreviewEntries] = useState<FilePreviewEntry[]>([]);
  const downloadControllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => downloadControllerRef.current?.abort(), []);

  // Previews and interrupted downloads get their plans through the link.
  const getPlan = useCallback(
    (nodeId: string, signal?: AbortSignal) =>
      getVaultLinkDownloadPlan(shareId, accessToken, nodeId, signal),
    [accessToken, shareId],
  );
  const previewVault = useMemo<PreviewVault>(
    () => ({
      client,
      getPlan,
      async openNode(nodeId, plan, signal) {
        const opened = await client.openPlan(
          plan ?? (await getPlan(nodeId, signal)),
        );
        signal?.throwIfAborted();
        return opened.manifest;
      },
    }),
    [client, getPlan],
  );
  // Decrypted previews go with the link they came through.
  useEffect(() => clearPreviewCache, []);

  const download = useCallback(
    async (entry: LinkEntry) => {
      if (downloadControllerRef.current) return;
      const controller = new AbortController();
      downloadControllerRef.current = controller;
      setDownloadingId(entry.id);
      setProgress(0);
      setError(null);
      try {
        const plan = await getPlan(entry.id, controller.signal);
        const { manifest } = await client.openPlan(plan);
        await downloadEncryptedFile({
          plan,
          manifest,
          client,
          renewPlan: getPlan,
          signal: controller.signal,
          onProgress: setProgress,
        });
      } catch (failure) {
        if (!controller.signal.aborted && !isAbortError(failure)) {
          setError(
            failure instanceof Error && failure.message
              ? failure.message
              : "The file could not be downloaded.",
          );
        }
      } finally {
        if (downloadControllerRef.current === controller) {
          downloadControllerRef.current = null;
          setDownloadingId(null);
          setProgress(null);
        }
      }
    },
    [client, getPlan],
  );

  /** The pointer reached what opens this file's preview, or left it (null). */
  const previewIntentTimerRef =
    useRef<ReturnType<typeof setTimeout>>(undefined);
  const previewIntent = useCallback(
    (entry: LinkEntry | null) => {
      clearTimeout(previewIntentTimerRef.current);
      const [target] = entry ? previewEntriesOf([entry]) : [];
      if (!target) return;
      previewIntentTimerRef.current = setTimeout(
        () => warmPreview(target, previewVault, target.sizeBytes),
        PREVIEW_REST_MS,
      );
    },
    [previewVault],
  );
  useEffect(() => () => clearTimeout(previewIntentTimerRef.current), []);

  const preview = useCallback((entries: LinkEntry[], id: string) => {
    setPreviewEntries(previewEntriesOf(entries));
    setPreviewId(id);
  }, []);

  const closePreview = useCallback(() => setPreviewId(null), []);

  return {
    downloadingId,
    progress,
    error,
    download,
    previewVault,
    previewIntent,
    preview,
    previewId,
    previewEntries,
    setPreviewId,
    closePreview,
  };
}

function previewEntriesOf(entries: LinkEntry[]): FilePreviewEntry[] {
  return entries.flatMap((entry) => {
    if (entry.entryType !== "file") return [];
    const kind = previewKindOf(entry.name, entry.mimeType);
    if (!canPreview(kind, entry.sizeBytes)) return [];
    return [
      {
        id: entry.id,
        name: entry.name,
        sizeBytes: entry.sizeBytes,
        kind,
        mimeType: entry.mimeType,
        e2eeState: "encrypted",
        vaultRecordHash: entry.recordHash,
      },
    ];
  });
}

function LinkFacts({
  accessScope,
  expiresAt,
}: {
  accessScope: VaultLinkRoot["accessScope"];
  expiresAt: string | null;
}) {
  return (
    <dl
      aria-label="Share details"
      className="mt-5 grid gap-4 rounded-2xl bg-muted/45 px-4 py-3 sm:grid-cols-3"
    >
      <LinkFact
        icon={accessScope === "public" ? Globe2 : LockKeyhole}
        label="Access"
        value={
          accessScope === "public"
            ? "Anyone with the link"
            : "Signed-in Aeralyth users"
        }
      />
      <LinkFact icon={Eye} label="Permission" value="View and download" />
      <LinkFact
        icon={CalendarClock}
        label="Expires"
        value={formatShareExpiration(expiresAt)}
      />
    </dl>
  );
}

function LinkFact({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Globe2;
  label: string;
  value: string;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-background/65 text-primary">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <dt className="text-xs leading-4 text-muted-foreground">{label}</dt>
        <dd className="break-words text-sm font-medium">{value}</dd>
      </div>
    </div>
  );
}

function FileCard({
  entry,
  transfers,
}: {
  entry: LinkEntry;
  transfers: Transfers;
}) {
  const previewable = previewEntriesOf([entry]).length > 0;
  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-background/80 px-4 py-4 shadow-sm shadow-black/5 sm:flex-row sm:items-center sm:justify-between dark:bg-background/50">
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
          <File className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="truncate font-medium">{entry.name}</p>
          <p className="text-sm text-muted-foreground">
            {formatBytes(entry.sizeBytes)}
            {" · "}
            Updated {dateFormatter.format(new Date(entry.lastModified))}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2">
        {previewable ? (
          <Button
            type="button"
            variant="outline"
            onPointerEnter={() => transfers.previewIntent(entry)}
            onPointerLeave={() => transfers.previewIntent(null)}
            onClick={() => transfers.preview([entry], entry.id)}
          >
            <Eye className="size-4" aria-hidden="true" />
            Preview
          </Button>
        ) : null}
        <DownloadButton entry={entry} transfers={transfers} variant="default" />
      </div>
    </div>
  );
}

function DownloadButton({
  entry,
  transfers,
  variant,
}: {
  entry: LinkEntry;
  transfers: Transfers;
  variant: "default" | "ghost";
}) {
  const active = transfers.downloadingId === entry.id;
  return (
    <Button
      type="button"
      variant={variant}
      size={variant === "ghost" ? "sm" : "default"}
      disabled={transfers.downloadingId !== null}
      onClick={() => void transfers.download(entry)}
    >
      {active ? (
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
      ) : (
        <Download className="size-4" aria-hidden="true" />
      )}
      {active && transfers.progress !== null && transfers.progress > 0
        ? `${Math.round(transfers.progress)}%`
        : "Download"}
    </Button>
  );
}

type FolderListing = {
  status: "loading" | "ready" | "failed";
  entries: LinkEntry[];
  nextCursor: string | null;
  pendingCount: number;
  message: string | null;
};

function FolderBrowser({
  session,
  rootName,
  transfers,
}: {
  session: LinkSession;
  rootName: string;
  transfers: Transfers;
}) {
  const [path, setPath] = useState<Array<{ id: string; name: string }>>([
    { id: session.root.rootNodeId, name: rootName },
  ]);
  const folder = path[path.length - 1];
  const { listing, loadMore, loadingMore } = useFolderListing(
    session,
    folder.id,
  );

  return (
    <div className="space-y-3">
      <nav
        aria-label="Shared folder breadcrumbs"
        className="flex min-w-0 flex-wrap items-center gap-1 rounded-xl bg-background/70 px-3 py-2.5 text-sm dark:bg-background/45"
      >
        {path.map((crumb, index) => (
          <span key={crumb.id} className="flex min-w-0 items-center gap-1">
            {index > 0 ? (
              <ChevronRight
                className="size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
            ) : null}
            <button
              type="button"
              className="max-w-52 truncate rounded px-1 py-0.5 hover:bg-muted"
              aria-current={index === path.length - 1 ? "page" : undefined}
              onClick={() => setPath((current) => current.slice(0, index + 1))}
            >
              {crumb.name}
            </button>
          </span>
        ))}
      </nav>

      {listing.status === "loading" ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl bg-background/70 px-5 py-12 text-sm text-muted-foreground dark:bg-background/45">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Decrypting folder…
        </div>
      ) : listing.status === "failed" ? (
        <p
          role="alert"
          className="rounded-2xl bg-destructive/10 px-5 py-6 text-sm text-destructive"
        >
          {listing.message ?? "This folder could not be opened."}
        </p>
      ) : listing.entries.length === 0 ? (
        <div className="rounded-2xl bg-background/70 px-5 py-12 text-center dark:bg-background/45">
          <Folder
            className="mx-auto size-8 text-muted-foreground"
            aria-hidden="true"
          />
          <p className="mt-3 font-medium">This folder is empty</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {listing.pendingCount > 0
              ? "The owner's device is still preparing items for this link."
              : "There is nothing to download yet."}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {listing.entries.map((entry) => (
            <EntryRow
              key={entry.id}
              entry={entry}
              transfers={transfers}
              onOpenFolder={() =>
                setPath((current) => [
                  ...current,
                  { id: entry.id, name: entry.name },
                ])
              }
              onPreview={() => transfers.preview(listing.entries, entry.id)}
            />
          ))}
        </div>
      )}

      {listing.status === "ready" && listing.pendingCount > 0 ? (
        <p className="px-1 text-xs text-muted-foreground">
          {listing.pendingCount === 1
            ? "1 more item appears once the owner's device prepares it."
            : `${listing.pendingCount} more items appear once the owner's device prepares them.`}
        </p>
      ) : null}

      {listing.status === "ready" && listing.nextCursor ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function EntryRow({
  entry,
  transfers,
  onOpenFolder,
  onPreview,
}: {
  entry: LinkEntry;
  transfers: Transfers;
  onOpenFolder(): void;
  onPreview(): void;
}) {
  const isFolder = entry.entryType === "folder";
  const previewable = !isFolder && previewEntriesOf([entry]).length > 0;
  return (
    <div className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-xl bg-background/70 px-3 py-3 shadow-sm shadow-black/5 transition-colors hover:bg-background/95 dark:bg-background/45 dark:hover:bg-background/70">
      <button
        type="button"
        className="flex min-w-0 items-center gap-3 text-left"
        onPointerEnter={() => transfers.previewIntent(entry)}
        onPointerLeave={() => transfers.previewIntent(null)}
        onClick={isFolder ? onOpenFolder : previewable ? onPreview : undefined}
        disabled={!isFolder && !previewable}
      >
        {isFolder ? (
          <Folder className="size-5 shrink-0 text-primary" aria-hidden="true" />
        ) : (
          <File className="size-5 shrink-0 text-primary" aria-hidden="true" />
        )}
        <span className="min-w-0">
          <span className="block truncate font-medium">{entry.name}</span>
          <span className="text-xs text-muted-foreground">
            {isFolder
              ? "Folder"
              : `${formatBytes(entry.sizeBytes)} · ${dateFormatter.format(new Date(entry.lastModified))}`}
          </span>
        </span>
      </button>
      <div className="flex items-center gap-1">
        {isFolder ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenFolder}
          >
            Open
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        ) : (
          <>
            {previewable ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onPointerEnter={() => transfers.previewIntent(entry)}
                onPointerLeave={() => transfers.previewIntent(null)}
                onClick={onPreview}
                aria-label={`Preview ${entry.name}`}
              >
                <Eye className="size-4" aria-hidden="true" />
              </Button>
            ) : null}
            <DownloadButton
              entry={entry}
              transfers={transfers}
              variant="ghost"
            />
          </>
        )}
      </div>
    </div>
  );
}

function useFolderListing(session: LinkSession, folderId: string) {
  const { client, shareId, accessToken, root } = session;
  // Used once: going back to the top folder lists it again.
  const firstPageRef = useRef(session.firstPage);
  const [tagged, setTagged] = useState<{
    folderId: string;
    listing: FolderListing;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadMoreRef = useRef<AbortController | null>(null);

  const loadPage = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const early =
        folderId === root.rootNodeId && cursor === null
          ? firstPageRef.current
          : null;
      firstPageRef.current = null;
      const page = await (early ??
        getVaultLinkChildren(shareId, accessToken, folderId, cursor, signal));
      const results =
        page.entries.length === 0
          ? []
          : await client.openMetadataPlans(page.entries, {
              concurrency: 4,
              priorityCount: page.entries.length,
              signal,
            });
      const plans = new Map(page.entries.map((plan) => [plan.nodeId, plan]));
      const entries: LinkEntry[] = [];
      let unreadable = 0;
      for (const result of results) {
        const plan = plans.get(result.nodeId);
        // The manifest names its parent, so a listing cannot move an item
        // into a folder it was never in.
        if (
          result.status !== "ready" ||
          !plan ||
          result.manifest.parentId !== folderId
        ) {
          unreadable += 1;
          continue;
        }
        entries.push(
          entryFromManifest(plan.nodeId, plan.recordHash, result.manifest),
        );
      }
      return {
        entries,
        nextCursor: page.hasMore ? page.nextCursor : null,
        pendingCount: page.pendingCount + unreadable,
      };
    },
    [accessToken, client, folderId, root.rootNodeId, shareId],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadMoreRef.current?.abort();
    loadMoreRef.current = null;
    setLoadingMore(false);
    void loadPage(null, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setTagged({
          folderId,
          listing: {
            status: "ready",
            entries: sortEntries(page.entries),
            nextCursor: page.nextCursor,
            pendingCount: page.pendingCount,
            message: null,
          },
        });
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setTagged({
          folderId,
          listing: {
            status: "failed",
            entries: [],
            nextCursor: null,
            pendingCount: 0,
            message: failure instanceof Error ? failure.message : null,
          },
        });
      });
    return () => controller.abort();
  }, [folderId, loadPage]);

  const listing: FolderListing =
    tagged && tagged.folderId === folderId
      ? tagged.listing
      : {
          status: "loading",
          entries: [],
          nextCursor: null,
          pendingCount: 0,
          message: null,
        };

  const loadMore = useCallback(async () => {
    const cursor = listing.nextCursor;
    if (!cursor || loadMoreRef.current) return;
    const controller = new AbortController();
    loadMoreRef.current = controller;
    setLoadingMore(true);
    try {
      const page = await loadPage(cursor, controller.signal);
      if (controller.signal.aborted) return;
      setTagged((current) =>
        current && current.folderId === folderId
          ? {
              folderId,
              listing: {
                ...current.listing,
                entries: sortEntries([
                  ...current.listing.entries,
                  ...page.entries.filter(
                    (entry) =>
                      !current.listing.entries.some(
                        (existing) => existing.id === entry.id,
                      ),
                  ),
                ]),
                nextCursor: page.nextCursor,
                pendingCount: current.listing.pendingCount + page.pendingCount,
              },
            }
          : current,
      );
    } catch (failure) {
      if (!controller.signal.aborted && !isAbortError(failure)) {
        setTagged((current) =>
          current && current.folderId === folderId
            ? {
                folderId,
                listing: {
                  ...current.listing,
                  message: failure instanceof Error ? failure.message : null,
                },
              }
            : current,
        );
      }
    } finally {
      if (loadMoreRef.current === controller) {
        loadMoreRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [folderId, listing.nextCursor, loadPage]);

  return { listing, loadMore, loadingMore };
}

function entryFromManifest(
  id: string,
  recordHash: string,
  manifest: VaultManifest,
): LinkEntry {
  return {
    id,
    name: manifest.name,
    entryType: manifest.entryType,
    sizeBytes: manifest.plaintextBytes,
    mimeType: manifest.mimeType,
    lastModified: manifest.lastModified,
    recordHash,
  };
}

const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function sortEntries(entries: LinkEntry[]): LinkEntry[] {
  return [...entries].sort((left, right) => {
    if (left.entryType !== right.entryType) {
      return left.entryType === "folder" ? -1 : 1;
    }
    return nameCollator.compare(left.name, right.name);
  });
}

function LoadingCard() {
  return (
    <section className="mx-auto max-w-lg rounded-3xl bg-card/90 px-6 py-12 text-center shadow-2xl shadow-black/10 backdrop-blur-xl dark:bg-card/80 dark:shadow-black/30">
      <LoaderCircle
        className="mx-auto size-6 animate-spin text-muted-foreground"
        aria-hidden="true"
      />
      <p className="mt-4 text-sm text-muted-foreground" role="status">
        Decrypting the shared item in your browser…
      </p>
    </section>
  );
}

const FAILURE_COPY: Record<ViewerFailure, { title: string; body: string }> = {
  "missing-key": {
    title: "This link is incomplete",
    body: "The part of the link after # holds the key that decrypts the item. Copy the whole link and open it again.",
  },
  damaged: {
    title: "This link can't be decrypted",
    body: "The link doesn't match this item: its key doesn't open it, or someone other than the link's owner made it. Ask the owner to copy the link again.",
  },
  "not-found": {
    title: "Share link unavailable",
    body: "This link is invalid, was turned off, or its item was removed.",
  },
  expired: {
    title: "This link has expired",
    body: "Ask the owner for a new link.",
  },
  "sign-in": {
    title: "Sign in to open this link",
    body: "The owner limited this link to people signed in to Aeralyth.",
  },
  preparing: {
    title: "This item is still being prepared",
    body: "The owner's device hasn't finished preparing this item for the link. Try again in a moment.",
  },
  unavailable: {
    title: "Sharing service unavailable",
    body: "Aeralyth could not open this link. Try again shortly.",
  },
};

function FailureCard({
  shareId,
  failure,
  message,
}: {
  shareId: string;
  failure: ViewerFailure;
  message: string | null;
}) {
  const copy = FAILURE_COPY[failure];
  const Icon =
    failure === "sign-in"
      ? LockKeyhole
      : failure === "missing-key" || failure === "damaged"
        ? KeyRound
        : CircleAlert;
  return (
    <section className="mx-auto max-w-lg overflow-hidden rounded-3xl bg-card/90 text-center shadow-2xl shadow-black/10 backdrop-blur-xl dark:bg-card/80 dark:shadow-black/30">
      <div className="flex flex-col items-center px-6 py-12 sm:px-10">
        <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon className="size-5" aria-hidden="true" />
        </span>
        <h1 className="mt-5 font-display text-2xl font-semibold">
          {copy.title}
        </h1>
        <p className="mt-2 max-w-md text-sm text-muted-foreground">
          {copy.body}
        </p>
        {failure === "unavailable" && message ? (
          <p className="mt-2 max-w-md text-xs text-muted-foreground">
            {message}
          </p>
        ) : null}
        {failure === "sign-in" ? (
          <Button asChild className="mt-6">
            <Link
              href={`/login?${new URLSearchParams({
                next: `${SHARE_LINK_PATH_PREFIX}${shareId}`,
              })}`}
            >
              Sign in
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
        ) : failure === "preparing" || failure === "unavailable" ? (
          <Button
            type="button"
            variant="outline"
            className="mt-6"
            onClick={() => window.location.reload()}
          >
            Try again
          </Button>
        ) : (
          <Button asChild variant="outline" className="mt-6">
            <Link href="/login">Go to Aeralyth</Link>
          </Button>
        )}
      </div>
    </section>
  );
}
