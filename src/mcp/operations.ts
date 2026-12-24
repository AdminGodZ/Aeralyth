import path from "node:path";

import {
  type FolderUploadResolution,
  resolveFolderUploadConflicts,
  type UploadTreeEntry,
} from "@/features/dashboard/folder-upload-conflicts";
import { partitionGitIgnoredSelections } from "@/features/dashboard/gitignore-filter";
import {
  mapWithConcurrency,
  WeightedSemaphore,
} from "@/features/vault/bounded-async";
import {
  readEncryptedFilePrefix,
  readEncryptedFileStream,
} from "@/features/vault/encrypted-download";
import {
  createEncryptedFolder,
  uploadEncryptedSelections,
} from "@/features/vault/encrypted-upload";
import type {
  VaultAccess,
  VaultDownloadPlan,
  VaultManifest,
} from "@/features/vault/protocol";
import {
  type FileTreeMutation,
  getVaultMetadataPlans,
  mutateFileTree,
  mutateFileTrees,
  VaultApiError,
} from "@/features/vault/vault-api";
import { moveVaultNode } from "@/features/vault/vault-move";
import {
  getItemNameError,
  isStaleHead,
  normalizeItemName,
  renameVaultNode,
} from "@/features/vault/vault-rename";
import { CallScope, MAX_FOLDER_ENTRIES } from "@/mcp/call-scope";
import {
  globMatcher,
  type LineMatch,
  lineMatcher,
  matchingLines,
} from "@/mcp/line-search";
import { LocalAccess } from "@/mcp/local-access";
import {
  collectLocalSelections,
  createLocalFolder,
  guessMimeType,
  type LocalNaming,
  type LocalSelection,
  localNameFor,
  localNameKey,
  localNamesFor,
  pathKind,
  pathSegmentFor,
  resolveLocalPath,
  writeStreamAtomically,
} from "@/mcp/local-files";
import { inBatches, inOrder } from "@/mcp/ordered";
import { PatternSearch, type StartPatternWorker } from "@/mcp/pattern-search";
import {
  isNamed,
  labelOf,
  mayBePrinted,
  printable,
  printableName,
  printablePath,
} from "@/mcp/printable";
import {
  type AeralythSession,
  type Connection,
  type FolderListing,
  type ListView,
  messageOf,
  type VaultEntry,
} from "@/mcp/session";
import { temporaryFiles } from "@/mcp/temporary-files";

export type Target = { path?: string; id?: string };

/** A resolved file or folder; the root folder has a null id. */
export type ResolvedNode = {
  id: string | null;
  type: "file" | "folder";
  name: string;
  /** Absolute vault path as printed, when known (always from a path). */
  path: string | null;
  parentId: string | null;
  size: number | null;
  mimeType: string | null;
  /** The version of the content, when the lookup read it from a listing. */
  generationId?: string;
  /** Set when the item belongs to someone else who shared it. */
  share?: { rootNodeId: string; senderId: string };
};

/** What the caller will ask about the resolved item, to request it early. */
type Ahead = {
  /** The listing, if it is a folder, up to this many entries. */
  listing?: number;
  /**
   * The plan: always, only if it is a file, or only if it is a file whose
   * content is not already here.
   */
  plan?: "always" | "file" | "content";
};

export type Progress = (done: number, total?: number, message?: string) => void;

const MAX_PATH_SEGMENTS = 64;
const MAX_UPLOAD_FILES = 50_000;
const MAX_DOWNLOAD_FILES = 50_000;
/** The largest file edit_file reads whole and writes back. */
export const MAX_EDIT_BYTES = 32 * 1024 * 1024;
const BINARY_TYPE_PREFIXES = ["image/", "video/", "audio/", "font/"];
const BINARY_TYPES = new Set([
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/x-tar",
  "application/octet-stream",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
]);
const REPLACEMENT_PLAN_BATCH = 100;
const LOOKUP_CONCURRENCY = 16;
// One batch of plans holds 100, and one of those is the destination's.
const MOVE_BATCH = 99;
const MOVE_CONCURRENCY = 4;
const FOLDERS_AHEAD = 6;
const PLAN_BATCH_FILES = 50;
const PLAN_BATCH_BYTES = 64 * 1024 * 1024;
const PLAN_BATCHES_AHEAD = 2;
const PLAN_USE_MS = 5 * 60_000;
const GREP_FILES_AHEAD = 8;
/** Above this, files are searched one at a time to keep memory low. */
const LARGE_GREP_BYTES = 8 * 1024 * 1024;
// Eight small files download side by side; one of 32 MB or more goes alone.
const DOWNLOAD_WEIGHT = 8;
const DOWNLOAD_BYTES_PER_WEIGHT = 4 * 1024 * 1024;
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export class VaultNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultNotFoundError";
  }
}

/** Splits a vault path into names; "/" and "" are the root folder. */
export function splitVaultPath(value: string): string[] {
  const segments = value
    .trim()
    .split("/")
    .filter((segment) => segment !== "")
    // Vault names are stored in NFC; macOS paths often arrive decomposed.
    .map((segment) => segment.normalize("NFC"));
  if (segments.length > MAX_PATH_SEGMENTS) {
    throw new Error("That vault path is too deep.");
  }
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new Error(
        "Vault paths are absolute, like /Documents/notes.md; “.” and “..” are not supported.",
      );
    }
  }
  return segments;
}

/** Adds a name to a path. Paths hold names as printed, and are never edited. */
export function joinVaultPath(
  parent: string | null,
  name: string,
): string | null {
  if (parent === null) return null;
  return `${parent === "/" ? "" : parent}/${printableName(name)}`;
}

export type OperationsConfig = {
  /** Without it, every local folder can be used. */
  localAccess?: LocalAccess;
  /** Regular expressions are refused without it. */
  startPatternWorker?: StartPatternWorker;
};

export class VaultOperations {
  private readonly localAccess: LocalAccess;

  constructor(
    private readonly session: AeralythSession,
    private readonly config: OperationsConfig = {},
  ) {
    this.localAccess = config.localAccess ?? new LocalAccess();
  }

  /**
   * Finds an item. Every level of a path is checked against a listing
   * requested for this call, however the requests were ordered.
   */
  async resolve(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
    ahead: Ahead = {},
  ): Promise<ResolvedNode> {
    if (target.id !== undefined && target.path !== undefined) {
      throw new Error("Pass either path or id, not both.");
    }
    if (target.id !== undefined) {
      if (ahead.listing) {
        this.session.prefetch(connection, target.id, signal, ahead.listing);
      }
      const { plan, manifest } = await this.session.describe(
        connection,
        target.id,
        signal,
      );
      return {
        id: target.id,
        type: manifest.entryType,
        name: manifest.name,
        path: null,
        parentId: manifest.parentId,
        size: manifest.entryType === "file" ? manifest.plaintextBytes : null,
        mimeType: manifest.mimeType,
        ...(plan.share
          ? {
              share: {
                rootNodeId: plan.share.rootNodeId,
                senderId: plan.share.senderId,
              },
            }
          : {}),
      };
    }
    const segments = splitVaultPath(target.path ?? "/");
    this.requestPath(connection, segments, ahead, signal);
    let node: ResolvedNode = {
      id: null,
      type: "folder",
      name: "",
      path: "/",
      parentId: null,
      size: null,
      mimeType: null,
    };
    for (const segment of segments) {
      if (node.type !== "folder") {
        throw new VaultNotFoundError(`${node.path} is a file, not a folder.`);
      }
      // Each level is read once its parent is known; most are requested by now.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const entry = await this.findChild(connection, node, segment, signal);
      node = {
        id: entry.id,
        type: entry.type,
        name: entry.name,
        path: joinVaultPath(node.path, entry.name),
        parentId: node.id,
        size: entry.size,
        mimeType: entry.mimeType,
        generationId: entry.record?.generationId,
      };
    }
    return node;
  }

  /**
   * Requests the listings a path needs side by side, going by where its names
   * were last seen. The walk that follows trusts none of that: it reads each
   * level's fresh listing from the top, so an outdated hint costs a request
   * and never leads to the wrong item.
   */
  private requestPath(
    connection: Connection,
    segments: string[],
    ahead: Ahead,
    signal: AbortSignal | undefined,
  ): void {
    let id: string | null = null;
    let type: "file" | "folder" = "folder";
    for (const segment of segments) {
      if (type === "file") return;
      this.session.prefetch(connection, id, signal);
      const hint = this.session.hint(id, segment);
      if (!hint) return;
      ({ id, type } = hint);
    }
    if (type === "folder" && ahead.listing) {
      this.session.prefetch(connection, id, signal, ahead.listing);
    }
    const wantsPlan =
      ahead.plan === "always" ||
      (type === "file" &&
        (ahead.plan === "file" ||
          (ahead.plan === "content" &&
            !this.session.contents.has(id as string))));
    if (id && wantsPlan) {
      this.session.plan(connection, id, signal).catch(() => undefined);
    }
  }

  async list(
    connection: Connection,
    target: Target,
    {
      view,
      maxEntries,
      signal,
    }: { view: ListView; maxEntries: number; signal?: AbortSignal },
  ): Promise<FolderListing> {
    if (view !== "files" && view !== "shared") {
      if (target.path || target.id) {
        throw new Error(
          `The ${view} view is not a folder; leave out path and id.`,
        );
      }
      return this.session.list(connection, {
        folderId: null,
        view,
        signal,
        maxEntries,
      });
    }
    const folder =
      view === "shared" && !target.id && !target.path
        ? null
        : await this.resolve(connection, target, signal, {
            listing: view === "files" ? maxEntries : undefined,
          });
    if (folder && folder.type !== "folder") {
      throw new Error(`${labelOf(folder)} is a file, not a folder.`);
    }
    const listing = await this.session.list(connection, {
      folderId: folder?.id ?? null,
      view,
      signal,
      maxEntries,
    });
    return view === "files" ? listing : { ...listing, path: null };
  }

  /** Walks folders breadth first and returns entries whose names match. */
  async search(
    connection: Connection,
    target: Target,
    {
      query,
      type,
      maxResults,
      maxFolders,
      signal,
      progress,
    }: {
      query: string;
      type?: "file" | "folder";
      maxResults: number;
      maxFolders: number;
      signal?: AbortSignal;
      progress: Progress;
    },
  ): Promise<{
    matches: Array<VaultEntry & { path: string | null }>;
    foldersSearched: number;
    complete: boolean;
  }> {
    const start = await this.resolve(connection, target, signal, {
      listing: MAX_FOLDER_ENTRIES,
    });
    if (start.type !== "folder")
      throw new Error(`${labelOf(start)} is not a folder.`);
    const needle = query.toLocaleLowerCase();
    const matches: Array<VaultEntry & { path: string | null }> = [];
    let foldersSearched = 0;
    for await (const folder of this.walk(connection, start, signal)) {
      foldersSearched += 1;
      progress(
        foldersSearched,
        undefined,
        `Searched ${foldersSearched} folders`,
      );
      for (const entry of folder.entries) {
        if (matches.length >= maxResults) break;
        if (
          entry.name.toLocaleLowerCase().includes(needle) &&
          (!type || entry.type === type)
        ) {
          matches.push({
            ...entry,
            path: joinVaultPath(folder.path, entry.name),
          });
        }
      }
      if (matches.length >= maxResults || foldersSearched >= maxFolders) {
        return { matches, foldersSearched, complete: folder.remaining === 0 };
      }
    }
    return { matches, foldersSearched, complete: true };
  }

  /**
   * Lists a folder and everything below it breadth first, which keeps shallow
   * items first and bounds the walk. A few folders are requested ahead of the
   * one being handed over; `remaining` counts those still to come.
   */
  private async *walk(
    connection: Connection,
    start: { id: string | null; path: string | null },
    signal: AbortSignal | undefined,
  ): AsyncGenerator<FolderListing & { remaining: number }, void, undefined> {
    const queue = [{ id: start.id, path: start.path }];
    const requested: Promise<FolderListing>[] = [];
    while (queue.length > 0) {
      while (requested.length < Math.min(FOLDERS_AHEAD, queue.length)) {
        const listing = this.session.list(connection, {
          folderId: queue[requested.length].id,
          signal,
          maxEntries: MAX_FOLDER_ENTRIES,
        });
        listing.catch(() => undefined);
        requested.push(listing);
      }
      const folder = queue.shift() as (typeof queue)[number];
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const listing = (await requested.shift()) as FolderListing;
      const path = folder.path ?? listing.path;
      for (const entry of listing.entries) {
        if (entry.type === "folder") {
          queue.push({ id: entry.id, path: joinVaultPath(path, entry.name) });
        }
      }
      yield { ...listing, path, remaining: queue.length };
    }
  }

  /** Adds each file's plan, asked for in batches a little ahead of its use. */
  private async *withPlans<Item extends { id: string; size: number | null }>(
    connection: Connection,
    files: AsyncIterable<Item>,
    needsPlan: (file: Item) => boolean,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<
    { file: Item; plan: VaultDownloadPlan | undefined; plannedAt: number },
    void,
    undefined
  > {
    const batches = inBatches(files, {
      maxItems: PLAN_BATCH_FILES,
      maxWeight: PLAN_BATCH_BYTES,
      weigh: (file) => file.size ?? 0,
    });
    const planned = inOrder(batches, PLAN_BATCHES_AHEAD, async (batch) => ({
      batch,
      plannedAt: Date.now(),
      plans: await this.session.plans(
        connection,
        batch.filter(needsPlan).map((file) => file.id),
        signal,
      ),
    }));
    for await (const { batch, plannedAt, plans } of planned) {
      for (const file of batch) {
        yield { file, plan: plans.get(file.id), plannedAt };
      }
    }
  }

  /**
   * A file's plan and manifest with the start of its content. Small files read
   * whole are remembered by their generation.
   */
  private async readContent(
    connection: Connection,
    nodeId: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
    access: VaultAccess,
    fetchedPlan?: VaultDownloadPlan,
  ): Promise<{
    plan: VaultDownloadPlan;
    manifest: VaultManifest;
    bytes: Uint8Array;
    size: number;
  }> {
    const plan =
      fetchedPlan ?? (await this.session.plan(connection, nodeId, signal));
    const manifest = await this.session.openNode(
      connection,
      nodeId,
      plan,
      signal,
      access,
    );
    const size = manifest.plaintextBytes;
    if (size === 0) return { plan, manifest, bytes: new Uint8Array(), size };
    const held = this.session.contents.get(nodeId, plan.generationId);
    if (held) {
      return { plan, manifest, bytes: held.subarray(0, maxBytes), size };
    }
    const { blob, verification } = await readEncryptedFilePrefix({
      plan,
      manifest,
      client: connection.client,
      maxPlaintextBytes: Math.min(maxBytes, size),
      signal,
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (verification === "full" && bytes.byteLength === size) {
      this.session.contents.set(nodeId, plan.generationId, bytes);
    }
    return { plan, manifest, bytes, size };
  }

  async readFile(
    connection: Connection,
    target: Target,
    { maxBytes, signal }: { maxBytes: number; signal?: AbortSignal },
  ): Promise<
    ResolvedNode & {
      kind: "text" | "image" | "binary";
      text?: string;
      /** The text stands in "�" for bytes that are not UTF-8. */
      lossy?: boolean;
      base64?: string;
      truncated: boolean;
      /** Whose file it is, when it is not this account's. */
      owner: string | null;
    }
  > {
    const node = await this.resolve(connection, target, signal, {
      plan: "content",
    });
    if (node.type !== "file" || !node.id) {
      throw new Error(`${labelOf(node)} is a folder; use list_folder.`);
    }
    const ownerLookup = this.ownerOf(connection, node, signal);
    ownerLookup.catch(() => undefined);
    const mimeType = node.mimeType || guessMimeType(node.name) || null;
    const image = mimeType !== null && IMAGE_TYPES.has(mimeType);
    if (image && (node.size ?? 0) > maxBytes) {
      const owner = await ownerLookup;
      return { ...node, mimeType, kind: "image", truncated: true, owner };
    }
    // The lookup read the file's current version from a fresh listing, so
    // content held for that version needs no further request.
    const held = this.session.contents.get(node.id, node.generationId);
    const { bytes, size } = held
      ? { bytes: held.subarray(0, maxBytes), size: held.byteLength }
      : await this.readContent(
          connection,
          node.id,
          maxBytes,
          signal,
          accessOf(node),
        );
    const described = { ...node, mimeType, size, owner: await ownerLookup };
    if (size === 0) {
      return { ...described, kind: "text", text: "", truncated: false };
    }
    const truncated = bytes.length < size;
    if (image) {
      return {
        ...described,
        kind: "image",
        ...(truncated ? {} : { base64: Buffer.from(bytes).toString("base64") }),
        truncated,
      };
    }
    const text = decodeText(bytes);
    if (text === null) return { ...described, kind: "binary", truncated };
    return {
      ...described,
      kind: "text",
      text,
      lossy: !isUtf8(bytes),
      truncated,
    };
  }

  /** Whose item this is, or null when it is this account's own. */
  async ownerOf(
    connection: Connection,
    node: ResolvedNode,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!node.share || !node.id) return null;
    return this.session.ownerOf(connection, node.id, node.share, signal);
  }

  /**
   * Downloads a file, or a folder with everything in it, to this machine.
   * Items whose names mean something to the system are saved under another
   * name, unless `keepNames` or the destination itself gives that name.
   */
  async download(
    connection: Connection,
    target: Target,
    {
      destination,
      overwrite,
      keepNames = [],
      signal,
      progress,
    }: {
      destination: string;
      overwrite: boolean;
      keepNames?: string[];
      signal?: AbortSignal;
      progress: Progress;
    },
  ): Promise<DownloadResult> {
    const node = await this.resolve(connection, target, signal, {
      listing: MAX_FOLDER_ENTRIES,
      plan: "file",
    });
    const naming: LocalNaming = {
      keeps: (name) => keepNames.some((kept) => isNamed(name, kept)),
    };
    const requested = resolveLocalPath(destination);
    await this.localAccess.requireAllowed(requested);
    const kind = await pathKind(requested);
    const name = node.name || "Aeralyth";
    const localName = localNameFor(name, naming);
    const localPath =
      kind === "directory" ? path.join(requested, localName) : requested;
    if (kind === "other")
      throw new Error(`${requested} is not a file or folder.`);
    const renamed =
      kind === "directory" && localName !== pathSegmentFor(name)
        ? [{ from: name, to: localName }]
        : [];
    return this.save(connection, node, localPath, {
      overwrite,
      signal,
      progress,
      local: { naming, renamed, markAsDownload: true },
    });
  }

  /** Writes a resolved item to `localPath`. */
  private async save(
    connection: Connection,
    node: ResolvedNode,
    localPath: string,
    {
      overwrite,
      signal,
      progress,
      local,
    }: {
      overwrite: boolean;
      signal?: AbortSignal;
      progress: Progress;
      local: LocalWriting;
    },
  ): Promise<DownloadResult> {
    const { renamed } = local;
    const totals = { files: 0, bytes: 0 };
    if (node.type === "file") {
      await this.downloadFile(connection, node.id as string, localPath, {
        access: accessOf(node),
        overwrite,
        markAsDownload: local.markAsDownload,
        signal,
        onBytes: (bytes) => progress(bytes, node.size ?? undefined),
      });
      return { localPath, files: 1, bytes: node.size ?? 0, renamed };
    }
    if (!overwrite && (await pathKind(localPath)) !== null) {
      throw new Error(
        `${printablePath(localPath, path.sep)} already exists. Pass overwrite to merge into it.`,
      );
    }
    await this.downloadFolder(connection, node, localPath, {
      overwrite,
      local,
      signal,
      onFile: (size) => {
        totals.files += 1;
        totals.bytes += size;
        progress(totals.files, undefined, `Downloaded ${totals.files} files`);
      },
    });
    return { localPath, ...totals, renamed };
  }

  private async downloadFolder(
    connection: Connection,
    folder: ResolvedNode,
    localPath: string,
    {
      overwrite,
      local,
      signal: callerSignal,
      onFile,
    }: {
      overwrite: boolean;
      local: LocalWriting;
      signal?: AbortSignal;
      onFile(size: number): void;
    },
  ): Promise<void> {
    const stop = new AbortController();
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, stop.signal])
      : stop.signal;
    const room = new WeightedSemaphore(DOWNLOAD_WEIGHT);
    // Two names can stand for one local file, for example when only their case
    // differs. Such files are written one after the other.
    const writing = new Map<string, Promise<void>>();
    const files = this.withPlans(
      connection,
      this.localFiles(connection, folder, localPath, local, signal),
      () => true,
      signal,
    );
    const downloads: Promise<void>[] = [];
    try {
      for await (const { file, plan, plannedAt } of files) {
        const release = await room.acquire(
          Math.min(
            DOWNLOAD_WEIGHT,
            1 + Math.floor((file.size ?? 0) / DOWNLOAD_BYTES_PER_WEIGHT),
          ),
          signal,
        );
        const key = localNameKey(file.localPath);
        const download = (writing.get(key) ?? Promise.resolve())
          .then(() =>
            this.downloadFile(connection, file.id, file.localPath, {
              access: "owned",
              overwrite,
              markAsDownload: local.markAsDownload,
              signal,
              // Behind large files a plan's storage address can run out.
              plan: Date.now() - plannedAt < PLAN_USE_MS ? plan : undefined,
              onBytes: () => undefined,
            }),
          )
          .then(() => onFile(file.size ?? 0))
          .finally(release);
        // The first failure ends the download; the rest only follow from it.
        download.catch((failure) => stop.abort(failure));
        writing.set(key, download);
        downloads.push(download);
      }
      await Promise.all(downloads);
    } catch (failure) {
      stop.abort(failure);
      await Promise.allSettled(downloads);
      callerSignal?.throwIfAborted();
      throw stop.signal.reason;
    }
  }

  /** Creates the local folders and yields the files that go into them. */
  private async *localFiles(
    connection: Connection,
    folder: ResolvedNode,
    localPath: string,
    { naming, renamed }: LocalWriting,
    signal: AbortSignal,
  ): AsyncGenerator<
    { id: string; size: number | null; localPath: string },
    void,
    undefined
  > {
    const directories = new Map([[folder.id, localPath]]);
    let count = 0;
    for await (const listing of this.walk(connection, folder, signal)) {
      const directory = directories.get(listing.folderId) as string;
      directories.delete(listing.folderId);
      if (listing.truncated) {
        throw new Error("A folder holds too many items to download at once.");
      }
      // A folder that was there already may hold links to other places.
      await this.localAccess.requireAllowed(directory);
      await createLocalFolder(directory);
      const names = listing.entries.map((entry) => entry.name);
      const localNames = naming
        ? localNamesFor(names, naming)
        : names.map(pathSegmentFor);
      for (const [index, entry] of listing.entries.entries()) {
        const childPath = path.join(directory, localNames[index]);
        if (localNames[index] !== pathSegmentFor(entry.name)) {
          renamed.push({ from: entry.name, to: localNames[index] });
        }
        if (entry.type === "folder") {
          directories.set(entry.id, childPath);
          continue;
        }
        if (entry.unreadable) {
          throw new Error(
            `An item in ${printablePath(directory, path.sep)} could not be decrypted: ${entry.unreadable}`,
          );
        }
        if (count >= MAX_DOWNLOAD_FILES) {
          throw new Error(
            `The folder holds more than ${MAX_DOWNLOAD_FILES} files.`,
          );
        }
        count += 1;
        yield { id: entry.id, size: entry.size, localPath: childPath };
      }
    }
  }

  private async downloadFile(
    connection: Connection,
    nodeId: string,
    localPath: string,
    {
      access,
      overwrite,
      markAsDownload,
      signal,
      plan: fetchedPlan,
      onBytes,
    }: {
      access: VaultAccess;
      overwrite: boolean;
      markAsDownload: boolean;
      signal?: AbortSignal;
      plan?: VaultDownloadPlan;
      onBytes(bytes: number): void;
    },
  ): Promise<void> {
    const plan =
      fetchedPlan ?? (await this.session.plan(connection, nodeId, signal));
    const manifest = await this.session.openNode(
      connection,
      nodeId,
      plan,
      signal,
      access,
    );
    if (manifest.entryType !== "file")
      throw new Error("That item is a folder.");
    const stream =
      manifest.plaintextBytes === 0
        ? new ReadableStream<Uint8Array>({
            start: (controller) => controller.close(),
          })
        : readEncryptedFileStream({
            plan,
            manifest,
            client: connection.client,
            signal,
            onProgress: (percent) =>
              onBytes(Math.round((percent / 100) * manifest.plaintextBytes)),
          });
    await writeStreamAtomically(localPath, stream, {
      overwrite,
      markAsDownload,
    });
  }

  /** Uploads a local file or folder into a vault folder. */
  async upload(
    connection: Connection,
    {
      source,
      destination,
      name,
      overwrite,
      includeIgnored,
      includePrivate = false,
      signal,
      progress,
    }: {
      source: string;
      destination: Target;
      name?: string;
      overwrite: boolean;
      includeIgnored: boolean;
      /** The user agreed to upload files that hold keys or passwords. */
      includePrivate?: boolean;
      signal: AbortSignal;
      progress: Progress;
    },
  ): Promise<UploadResult> {
    const localSource = resolveLocalPath(source);
    await this.localAccess.requireAllowed(localSource);
    return this.uploadFrom(connection, localSource, {
      destination,
      name,
      overwrite,
      includeIgnored,
      check: includePrivate
        ? undefined
        : (selections) => this.localAccess.requireNotPrivate(selections),
      signal,
      progress,
    });
  }

  private async uploadFrom(
    connection: Connection,
    localSource: string,
    {
      destination,
      name,
      overwrite,
      includeIgnored,
      check,
      signal,
      progress,
    }: {
      destination: Target;
      name?: string;
      overwrite: boolean;
      includeIgnored: boolean;
      /** Sees the files that would be uploaded before anything is sent. */
      check?(selections: LocalSelection[]): Promise<void>;
      signal: AbortSignal;
      progress: Progress;
    },
  ): Promise<UploadResult> {
    const collected = await collectLocalSelections(localSource, {
      maxFiles: MAX_UPLOAD_FILES,
    });
    let selections = collected.selections;
    let skipped = 0;
    if (collected.isDirectory && !includeIgnored) {
      // The same rules a folder drop in the browser follows.
      const partition = await partitionGitIgnoredSelections(selections);
      selections = partition.includedSelections;
      skipped =
        partition.ignoredSelections.length +
        partition.hiddenDirectorySelections.length;
    }
    await check?.(selections);
    if (name !== undefined) {
      const renamed = checkedName(name);
      selections = selections.map((selection) => {
        const [, ...rest] = selection.relativePath.split("/");
        return collected.isDirectory
          ? { ...selection, relativePath: [renamed, ...rest].join("/") }
          : {
              file: new File([selection.file], renamed, {
                type: guessMimeType(renamed) || selection.file.type,
                lastModified: selection.file.lastModified,
              }),
              relativePath: renamed,
            };
      });
    }
    if (selections.length === 0) {
      throw new Error(
        collected.isDirectory
          ? "That folder has nothing to upload once ignored files are left out."
          : "Nothing to upload.",
      );
    }
    const folder = await this.ensureFolder(connection, destination, signal, {
      listing: MAX_FOLDER_ENTRIES,
    });
    await this.uploadSelections(connection, selections, folder.id, {
      overwrite,
      signal,
      progress,
    });
    return {
      destinationPath: folder.path,
      files: selections.length,
      bytes: selections.reduce((total, item) => total + item.file.size, 0),
      skipped,
    };
  }

  /** Creates or replaces one file from content the agent supplies. */
  async writeFile(
    connection: Connection,
    {
      vaultPath,
      content,
      encoding,
      mimeType,
      overwrite,
      signal,
    }: {
      vaultPath: string;
      content: string;
      encoding: "utf8" | "base64";
      mimeType?: string;
      overwrite: boolean;
      signal: AbortSignal;
    },
  ): Promise<{ path: string; bytes: number }> {
    const segments = splitVaultPath(vaultPath);
    const fileName = segments.pop();
    if (!fileName)
      throw new Error("Give the file's full path, like /Notes/today.md.");
    // A name as it was printed is settled below, where its folder is known.
    if (!mayBePrinted(fileName)) checkedName(fileName);
    const bytes =
      encoding === "base64"
        ? Buffer.from(content, "base64")
        : Buffer.from(content, "utf8");
    const folder = await this.ensureFolder(
      connection,
      { path: `/${segments.join("/")}` },
      signal,
      { listing: MAX_FOLDER_ENTRIES },
    );
    const existing = await this.findChild(
      connection,
      folder,
      normalizeItemName(fileName),
      signal,
      true,
    );
    const name = existing?.name ?? checkedName(fileName);
    const file = new File([bytes], name, {
      type: mimeType ?? guessMimeType(name),
      lastModified: Date.now(),
    });
    await this.uploadSelections(
      connection,
      [{ file, relativePath: name }],
      folder.id,
      {
        overwrite,
        signal,
        progress: () => undefined,
      },
    );
    return {
      path: joinVaultPath(folder.path, name) ?? printableName(name),
      bytes: bytes.length,
    };
  }

  /** Creates a folder and any missing parents; existing folders are reused. */
  async ensureFolder(
    connection: Connection,
    target: Target,
    signal: AbortSignal | undefined,
    ahead: Ahead = {},
  ): Promise<ResolvedNode & { created: number }> {
    if (target.id !== undefined) {
      const node = await this.resolve(connection, target, signal, ahead);
      if (node.type !== "folder")
        throw new Error(`${labelOf(node)} is not a folder.`);
      return { ...node, created: 0 };
    }
    const segments = splitVaultPath(target.path ?? "/");
    this.requestPath(connection, segments, ahead, signal);
    let node: ResolvedNode = {
      id: null,
      type: "folder",
      name: "",
      path: "/",
      parentId: null,
      size: null,
      mimeType: null,
    };
    let created = 0;
    for (const segment of segments) {
      // Each level depends on its parent's id.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const existing = await this.findChild(
        connection,
        node,
        normalizeItemName(segment),
        signal,
        true,
      );
      const name = existing?.name ?? checkedName(segment);
      let id: string;
      if (existing) {
        if (existing.type !== "folder") {
          throw new Error(
            `${joinVaultPath(node.path, name)} is a file, not a folder.`,
          );
        }
        id = existing.id;
      } else {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const folder = await createEncryptedFolder({
          name,
          parentId: node.id,
          csrfToken: connection.csrfToken,
          client: connection.client,
          openNode: this.nodeOpener(connection),
          signal: signal ?? new AbortController().signal,
        });
        id = folder.nodeId;
        created += 1;
      }
      node = {
        id,
        type: "folder",
        name,
        path: joinVaultPath(node.path, name),
        parentId: node.id,
        size: null,
        mimeType: null,
      };
    }
    return { ...node, created };
  }

  async rename(
    connection: Connection,
    target: Target,
    newName: string,
    signal?: AbortSignal,
  ): Promise<{ from: string; to: string; path: string | null }> {
    const name = checkedName(newName);
    const node = await this.resolve(connection, target, signal, {
      plan: "always",
    });
    if (!node.id) throw new Error("The root folder cannot be renamed.");
    const siblings = await this.session.list(connection, {
      folderId: node.parentId,
      signal,
      maxEntries: MAX_FOLDER_ENTRIES,
    });
    if (
      siblings.entries.some(
        (entry) => entry.id !== node.id && entry.name === name,
      )
    ) {
      throw new Error(
        `Something named “${printableName(name)}” already exists in that folder.`,
      );
    }
    await renameVaultNode(
      {
        client: connection.client,
        csrfToken: connection.csrfToken,
        openNode: this.nodeOpener(connection),
      },
      node.id,
      name,
      signal,
      this.session.plan(connection, node.id, signal),
    );
    const parentPath =
      node.path === null ? null : path.posix.dirname(node.path);
    return { from: node.name, to: name, path: joinVaultPath(parentPath, name) };
  }

  async move(
    connection: Connection,
    target: Target,
    destination: Target,
    signal?: AbortSignal,
  ): Promise<{ from: string; to: string | null }> {
    const { moved, failed } = await this.moveMany(
      connection,
      [target],
      destination,
      signal,
    );
    if (failed.length > 0) throw failed[0].cause;
    return moved[0];
  }

  /**
   * Moves items into one folder, reporting each one that cannot be moved.
   * Name clashes are checked against a listing read for every batch, in the
   * order the items were given.
   */
  async moveMany(
    connection: Connection,
    targets: Target[],
    destination: Target,
    signal?: AbortSignal,
  ): Promise<{
    moved: Array<{ from: string; to: string | null }>;
    failed: Array<ItemFailure & { cause: unknown }>;
  }> {
    const folderLookup = this.resolve(connection, destination, signal, {
      listing: MAX_FOLDER_ENTRIES,
      plan: "always",
    });
    folderLookup.catch(() => undefined);
    const found = await this.lookUp(connection, targets, signal, {
      plan: targets.length === 1 ? "always" : undefined,
    });
    const results = new Map<
      number,
      { from: string; to: string | null } | { cause: unknown }
    >();
    const seen = new Set<string>();
    for (let offset = 0; offset < targets.length; offset += MOVE_BATCH) {
      const batch: Array<{ index: number; node: ResolvedNode; id: string }> =
        [];
      let names: Set<string> | null = null;
      let listedPath: string | null = null;
      for (
        let index = offset;
        index < Math.min(targets.length, offset + MOVE_BATCH);
        index += 1
      ) {
        try {
          const lookup = found[index];
          if ("cause" in lookup) throw lookup.cause;
          const { node } = lookup;
          if (!node.id) throw new Error("The root folder cannot be moved.");
          const folder = await folderLookup;
          if (folder.type !== "folder") {
            throw new Error(`${labelOf(folder)} is not a folder.`);
          }
          if (folder.id === node.parentId) {
            throw new Error(
              `${printableName(node.name)} is already in that folder.`,
            );
          }
          if (folder.id === node.id) {
            throw new Error("A folder cannot be moved into itself.");
          }
          if (seen.has(node.id)) {
            throw new Error(
              `${printableName(node.name)} was named more than once.`,
            );
          }
          if (!names) {
            // Read again for every batch, after the moves of the last one.
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            const siblings = await this.session.list(connection, {
              folderId: folder.id,
              signal,
              maxEntries: MAX_FOLDER_ENTRIES,
            });
            names = new Set(siblings.entries.map((entry) => entry.name));
            listedPath = siblings.path;
          }
          if (names.has(node.name)) {
            throw new Error(
              `Something named “${printableName(node.name)}” already exists in that folder.`,
            );
          }
          names.add(node.name);
          seen.add(node.id);
          batch.push({ index, node, id: node.id });
        } catch (cause) {
          if (signal?.aborted) throw cause;
          results.set(index, { cause });
        }
      }
      if (batch.length === 0) continue;
      const folder = await folderLookup;
      const ids = batch.map((item) => item.id);
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const plans = await this.session.plans(
        connection,
        folder.id ? [...ids, folder.id] : ids,
        signal,
      );
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await mapWithConcurrency(
        batch,
        MOVE_CONCURRENCY,
        async ({ index, node, id }) => {
          try {
            await moveVaultNode(
              {
                client: connection.client,
                csrfToken: connection.csrfToken,
                openNode: this.nodeOpener(connection),
              },
              id,
              folder.id,
              signal,
              {
                plan: plans.get(id),
                destinationPlan: folder.id ? plans.get(folder.id) : undefined,
              },
            );
            results.set(index, {
              from: labelOf(node),
              to: joinVaultPath(folder.path ?? listedPath, node.name),
            });
          } catch (cause) {
            if (signal?.aborted) throw cause;
            results.set(index, { cause });
          }
        },
      );
    }
    const moved: Array<{ from: string; to: string | null }> = [];
    const failed: Array<ItemFailure & { cause: unknown }> = [];
    for (const [index, target] of targets.entries()) {
      const result = results.get(index);
      if (!result) continue;
      if ("cause" in result) {
        failed.push({
          item: target.path ?? target.id ?? "?",
          error: messageOf(result.cause),
          cause: result.cause,
        });
      } else moved.push(result);
    }
    return { moved, failed };
  }

  async moveToTrash(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<ResolvedNode> {
    const node = await this.resolve(connection, target, signal);
    if (!node.id)
      throw new Error("The root folder cannot be moved to the trash.");
    await mutateFileTree(node.id, "trash", connection.csrfToken, signal);
    return node;
  }

  async restore(
    connection: Connection,
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await mutateFileTree(id, "restore", connection.csrfToken, signal);
  }

  /** Resolves several targets, reporting each one that cannot be found. */
  async resolveMany(
    connection: Connection,
    targets: Target[],
    signal?: AbortSignal,
  ): Promise<{ nodes: ResolvedNode[]; failed: ItemFailure[] }> {
    const nodes: ResolvedNode[] = [];
    const failed: ItemFailure[] = [];
    const found = await this.lookUp(connection, targets, signal);
    for (const [index, lookup] of found.entries()) {
      if ("node" in lookup && lookup.node.id) nodes.push(lookup.node);
      else {
        failed.push({
          item: targets[index].path ?? targets[index].id ?? "?",
          error:
            "cause" in lookup
              ? messageOf(lookup.cause)
              : "The top level cannot be changed here.",
        });
      }
    }
    return { nodes, failed };
  }

  /**
   * Looks up targets side by side, in order. Paths share the call's folder
   * listings and ids are asked for in batches.
   */
  private async lookUp(
    connection: Connection,
    targets: Target[],
    signal: AbortSignal | undefined,
    ahead: Ahead = {},
  ): Promise<Array<{ node: ResolvedNode } | { cause: unknown }>> {
    const ids = targets.flatMap((target) =>
      target.id !== undefined && target.path === undefined ? [target.id] : [],
    );
    if (ids.length > 1) this.session.requestPlans(connection, ids, signal);
    return mapWithConcurrency(targets, LOOKUP_CONCURRENCY, async (target) => {
      try {
        return { node: await this.resolve(connection, target, signal, ahead) };
      } catch (cause) {
        if (signal?.aborted) throw cause;
        return { cause };
      }
    });
  }

  /**
   * Trashes, restores or permanently deletes many items. Small trees go in
   * one request per 256 ids; large trees run as durable jobs one at a time.
   */
  async mutateMany(
    connection: Connection,
    ids: string[],
    mutation: FileTreeMutation,
    signal?: AbortSignal,
  ): Promise<{ done: string[]; failed: ItemFailure[] }> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return { done: [], failed: [] };
    const batch = await mutateFileTrees(
      unique,
      mutation,
      connection.csrfToken,
      signal,
    );
    const missing =
      mutation === "trash"
        ? "not found, or already in the trash"
        : "not in the trash, or already gone";
    const failed: ItemFailure[] = batch.missing.map((item) => ({
      item,
      error: missing,
    }));
    const done = [...batch.completed];
    for (const id of batch.deferred) {
      try {
        // Large trees share one recursive lane per account on the server.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await mutateFileTree(id, mutation, connection.csrfToken, signal);
        done.push(id);
      } catch (error) {
        if (signal?.aborted) throw error;
        failed.push({ item: id, error: messageOf(error) });
      }
    }
    return { done, failed };
  }

  /**
   * Deletes items for good. A path names an item in the vault, which goes to
   * the trash first; an id only counts for an item that is in the trash
   * already. Everything is looked up before anything is deleted, so the result
   * can say what the deleted items were called.
   */
  async deleteForever(
    connection: Connection,
    targets: Target[],
    signal?: AbortSignal,
  ): Promise<{ deleted: string[]; failed: ItemFailure[] }> {
    const [placed, trashed] = await Promise.all([
      this.resolveMany(
        connection,
        targets.filter((target) => target.path !== undefined),
        signal,
      ),
      this.lookUpTrash(
        connection,
        targets.flatMap((target) =>
          target.path === undefined && target.id !== undefined
            ? [target.id]
            : [],
        ),
        signal,
      ),
    ]);
    const placedIds = placed.nodes.map((node) => node.id as string);
    const labels = new Map([
      ...placed.nodes.map(
        (node) => [node.id as string, labelOf(node)] as const,
      ),
      ...trashed.labels,
    ]);
    // Only what a path named may leave the vault here. The server deletes
    // nothing that is not in the trash.
    await this.mutateMany(connection, placedIds, "trash", signal);
    const result = await this.mutateMany(
      connection,
      [...labels.keys()],
      "delete",
      signal,
    );
    return {
      deleted: result.done.map((id) => labels.get(id) ?? printable(id)),
      failed: [
        ...placed.failed,
        ...trashed.failed,
        ...result.failed.map(({ item, error }) => ({
          item: labels.get(item) ?? item,
          error,
        })),
      ],
    };
  }

  /** The names of items in the trash, and why other ids are not among them. */
  private async lookUpTrash(
    connection: Connection,
    ids: string[],
    signal: AbortSignal | undefined,
  ): Promise<{ labels: Map<string, string>; failed: ItemFailure[] }> {
    const unique = [...new Set(ids)];
    const listed = await this.session.findInTrash(connection, unique, signal);
    const labels = new Map(
      [...listed].map(([id, entry]) => [
        id,
        `${printableName(entry.name)} (id ${printable(id)})`,
      ]),
    );
    const others = unique.filter((id) => !listed.has(id));
    const failed: ItemFailure[] = [];
    const found = await this.lookUp(
      connection,
      others.map((id) => ({ id })),
      signal,
    );
    await mapWithConcurrency(
      others.map((id, index) => ({ id, lookup: found[index] })),
      LOOKUP_CONCURRENCY,
      async ({ id, lookup }) => {
        if ("node" in lookup) {
          failed.push({
            item: id,
            error: `“${printableName(lookup.node.name)}” is not in the trash, so it was not deleted. If it is the item you mean, move it there with move_to_trash first.`,
          });
          return;
        }
        if (!isMissing(lookup.cause)) {
          failed.push({ item: id, error: messageOf(lookup.cause) });
          return;
        }
        try {
          const name = await this.session.nameInTrashedFolder(
            connection,
            id,
            signal,
          );
          labels.set(id, `${printableName(name)} (id ${printable(id)})`);
        } catch (cause) {
          if (signal?.aborted) throw cause;
          failed.push({
            item: id,
            error: isMissing(cause)
              ? "nothing with this id is in the trash"
              : messageOf(cause),
          });
        }
      },
    );
    return { labels, failed };
  }

  /** Permanently deletes everything in the trash. */
  async emptyTrash(
    connection: Connection,
    signal?: AbortSignal,
  ): Promise<{ deleted: number; failed: ItemFailure[] }> {
    let deleted = 0;
    const failed = new Map<string, string>();
    for (;;) {
      // Each round removes what the previous listing showed.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const listing = await this.session.list(connection, {
        folderId: null,
        view: "trash",
        signal,
        maxEntries: 5_000,
      });
      const ids = listing.entries
        .map((entry) => entry.id)
        .filter((id) => !failed.has(id));
      if (ids.length === 0) break;
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const result = await this.mutateMany(connection, ids, "delete", signal);
      deleted += result.done.length;
      for (const failure of result.failed) {
        failed.set(failure.item, failure.error);
      }
      if (result.done.length === 0) break;
    }
    if (failed.size > 0) {
      // Items inside a deleted folder go with it; only report what is left.
      const left = await this.session.list(connection, {
        folderId: null,
        view: "trash",
        signal,
        maxEntries: 5_000,
      });
      const remaining = new Set(left.entries.map((entry) => entry.id));
      for (const id of failed.keys()) {
        if (!remaining.has(id)) failed.delete(id);
      }
    }
    return {
      deleted,
      failed: [...failed].map(([item, error]) => ({ item, error })),
    };
  }

  /** Marks or unmarks an item as a favorite; returns the state it now has. */
  async setFavorite(
    connection: Connection,
    target: Target,
    favorite: boolean,
    signal?: AbortSignal,
  ): Promise<{ node: ResolvedNode; favorite: boolean }> {
    const node = await this.resolve(connection, target, signal);
    if (!node.id) throw new Error("The top level cannot be a favorite.");
    // The API only toggles, so toggle until the state is the one asked for.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const now = await toggleFavorite(node.id, connection.csrfToken, signal);
      if (now === favorite) return { node, favorite };
    }
    throw new Error("The favorite could not be changed.");
  }

  /** Everything the listing knows about one item, with its full path. */
  async info(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<{ node: ResolvedNode; entry: VaultEntry | null }> {
    const node = await this.resolve(connection, target, signal);
    if (!node.id) return { node, entry: null };
    let siblings: FolderListing;
    try {
      siblings = await this.session.list(connection, {
        folderId: node.parentId,
        signal,
        maxEntries: MAX_FOLDER_ENTRIES,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return { node, entry: null };
    }
    const entry = siblings.entries.find((item) => item.id === node.id) ?? null;
    return {
      node: {
        ...node,
        path: node.path ?? joinVaultPath(siblings.path, node.name),
      },
      entry,
    };
  }

  /**
   * Copies a file or folder by decrypting it to a private temporary folder
   * on this machine and encrypting it again into the destination, so the
   * copy gets fresh keys of its own. Empty folders inside are not copied.
   */
  async copy(
    connection: Connection,
    source: Target,
    destination: Target,
    {
      name,
      overwrite,
      signal,
      progress,
    }: {
      name?: string;
      overwrite: boolean;
      signal: AbortSignal;
      progress: Progress;
    },
  ): Promise<{
    from: string;
    to: string | null;
    files: number;
    bytes: number;
  }> {
    const node = await this.resolve(connection, source, signal);
    if (!node.id) {
      throw new Error("The top level cannot be copied; copy its folders.");
    }
    const copyName = checkedName(name ?? node.name);
    const folder = await this.ensureFolder(connection, destination, signal, {
      listing: MAX_FOLDER_ENTRIES,
    });
    const existing = await this.findChild(
      connection,
      folder,
      copyName,
      signal,
      true,
    );
    if (existing && !overwrite) {
      throw new Error(
        `${joinVaultPath(folder.path, copyName) ?? printableName(copyName)} already exists. Pass overwrite to ${
          existing.type === "folder" ? "merge into it" : "replace it"
        }, or give the copy another name.`,
      );
    }
    const to = joinVaultPath(folder.path, copyName);
    const temporary = temporaryFiles.createFolder();
    try {
      const local = path.join(temporary, "item");
      const downloaded = await this.save(
        connection,
        await this.resolve(connection, { id: node.id }, signal, {
          listing: MAX_FOLDER_ENTRIES,
          plan: "file",
        }),
        local,
        {
          overwrite: false,
          signal,
          progress,
          // The copy takes its names from these files.
          local: { naming: null, renamed: [], markAsDownload: false },
        },
      );
      if (node.type === "folder" && downloaded.files === 0) {
        if (!existing) {
          await createEncryptedFolder({
            name: copyName,
            parentId: folder.id,
            csrfToken: connection.csrfToken,
            client: connection.client,
            openNode: this.nodeOpener(connection),
            signal,
          });
        }
        return { from: labelOf(node), to, files: 0, bytes: 0 };
      }
      // The download took a while, so the destination is read afresh.
      const upload = { ...connection, scope: new CallScope(false) };
      await this.uploadFrom(upload, local, {
        destination: folder.id === null ? { path: "/" } : { id: folder.id },
        name: copyName,
        overwrite,
        includeIgnored: true,
        signal,
        progress,
      });
      return {
        from: labelOf(node),
        to,
        files: downloaded.files,
        bytes: downloaded.bytes,
      };
    } finally {
      await temporaryFiles.removeFolder(temporary);
    }
  }

  /**
   * Edits a text file in place: exact replacements, then text added at the
   * start or end. The result replaces the file's content for good.
   */
  async editFile(
    connection: Connection,
    target: Target,
    {
      edits,
      prepend,
      append,
      signal,
    }: {
      edits: TextEdit[];
      prepend?: string;
      append?: string;
      signal: AbortSignal;
    },
  ): Promise<{ path: string; bytes: number; replacements: number }> {
    const node = await this.resolve(connection, target, signal, {
      plan: "file",
    });
    if (node.type !== "file" || !node.id) {
      throw new Error(`${labelOf(node)} is a folder, not a file.`);
    }
    const tooLarge = `${printableName(node.name)} is larger than ${MAX_EDIT_BYTES / 1024 / 1024} MB; download, edit and upload it instead.`;
    if ((node.size ?? 0) > MAX_EDIT_BYTES) throw new Error(tooLarge);
    this.session.prefetch(connection, node.parentId, signal);
    const { plan, manifest, bytes, size } = await this.readContent(
      connection,
      node.id,
      MAX_EDIT_BYTES,
      signal,
      accessOf(node),
    );
    // It may have grown since the listing; never write back a cut-off text.
    if (bytes.length < size) throw new Error(tooLarge);
    const { byteOrderMark, text: original } = decodeEditableText(
      bytes,
      printableName(manifest.name),
    );
    const { text: edited, replacements } = applyTextEdits(original, edits);
    const updated = `${prepend ?? ""}${edited}${append ?? ""}`;
    const parent = await this.session.list(connection, {
      folderId: node.parentId,
      signal,
      maxEntries: MAX_FOLDER_ENTRIES,
    });
    const filePath =
      node.path ??
      joinVaultPath(parent.path, manifest.name) ??
      printableName(manifest.name);
    if (updated === original) {
      return { path: filePath, bytes: size, replacements };
    }
    const changed = `${filePath} changed while it was being edited. Read it again and retry.`;
    const current = parent.entries.find((entry) => entry.id === node.id);
    if (!current || current.record?.hash !== plan.recordHash) {
      throw new Error(changed);
    }
    const content = Buffer.from(`${byteOrderMark}${updated}`, "utf8");
    const file = new File([content], manifest.name, {
      type: manifest.mimeType || guessMimeType(manifest.name),
      lastModified: Date.now(),
    });
    try {
      await this.uploadSelections(
        connection,
        [{ file, relativePath: manifest.name }],
        node.parentId,
        {
          overwrite: true,
          signal,
          progress: () => undefined,
          replaces: { id: node.id, recordHash: plan.recordHash },
        },
      );
    } catch (failure) {
      // The server replaces no version but the one named here. Whichever way
      // it refused, the file itself tells whether that was the reason.
      if (signal.aborted) throw failure;
      const now = await this.session
        .list(connection, {
          folderId: node.parentId,
          signal,
          maxEntries: MAX_FOLDER_ENTRIES,
        })
        .catch(() => null);
      const record = now?.entries.find((entry) => entry.id === node.id)?.record;
      if (
        isStaleHead(failure) ||
        (now !== null && record?.hash !== plan.recordHash)
      ) {
        throw new Error(changed);
      }
      throw failure;
    }
    return { path: filePath, bytes: content.length, replacements };
  }

  /**
   * Searches inside text files below a folder. Contents are end-to-end
   * encrypted, so each file is decrypted here; the limits bound the work.
   */
  async grep(
    connection: Connection,
    target: Target,
    {
      pattern,
      regex,
      caseSensitive,
      fileGlob,
      maxFiles,
      maxMatches,
      maxFileBytes,
      signal,
      progress,
    }: {
      pattern: string;
      regex: boolean;
      caseSensitive: boolean;
      fileGlob?: string;
      maxFiles: number;
      maxMatches: number;
      maxFileBytes: number;
      signal?: AbortSignal;
      progress: Progress;
    },
  ): Promise<GrepResult> {
    const matcher = lineMatcher({ pattern, regex, caseSensitive });
    const nameFilter = fileGlob ? globMatcher(fileGlob) : null;
    let find = async (text: string): Promise<LineMatch[]> =>
      matchingLines(text, matcher, maxMatches);
    let patterns: PatternSearch | null = null;
    if (regex) {
      if (!this.config.startPatternWorker) {
        throw new Error("Regular expressions cannot be used here.");
      }
      // Its thread starts while the first listings are on their way.
      const search = new PatternSearch(this.config.startPatternWorker, {
        pattern,
        regex,
        caseSensitive,
      });
      signal?.addEventListener("abort", () => search.close(), { once: true });
      patterns = search;
      find = (text) => search.search(text, maxMatches);
    }
    try {
      return await this.grepWith(connection, target, {
        find,
        nameFilter,
        maxFiles,
        maxMatches,
        maxFileBytes,
        signal,
        progress,
      });
    } finally {
      patterns?.close();
    }
  }

  private async grepWith(
    connection: Connection,
    target: Target,
    {
      find,
      nameFilter,
      maxFiles,
      maxMatches,
      maxFileBytes,
      signal,
      progress,
    }: {
      find(text: string): Promise<LineMatch[]>;
      nameFilter: ((name: string) => boolean) | null;
      maxFiles: number;
      maxMatches: number;
      maxFileBytes: number;
      signal?: AbortSignal;
      progress: Progress;
    },
  ): Promise<GrepResult> {
    const start = await this.resolve(connection, target, signal, {
      listing: MAX_FOLDER_ENTRIES,
      plan: "content",
    });
    const read = async (entry: GrepFile, plan?: VaultDownloadPlan) => {
      if (entry.size === 0) return [];
      const bytes =
        this.session.contents.get(entry.id, entry.generationId) ??
        (
          await this.readContent(
            connection,
            entry.id,
            maxFileBytes,
            signal,
            // Only a file named by its id can be someone else's; what is
            // found in folders is this account's own.
            accessOf(start),
            plan,
          )
        ).bytes;
      const text = decodeText(bytes);
      if (text === null) return [];
      const label = labelOf(entry);
      return (await find(text)).map(
        (match): GrepMatch => ({ path: label, id: entry.id, ...match }),
      );
    };
    // Counts what was left out before each file, since files are read ahead.
    let left = 0;
    const isWanted = (file: Omit<GrepFile, "skippedBefore">) => {
      if (nameFilter && !nameFilter(file.name)) return false;
      const type = file.mimeType || guessMimeType(file.name);
      const wanted =
        (file.size ?? 0) <= maxFileBytes &&
        !BINARY_TYPES.has(type) &&
        !BINARY_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix));
      if (!wanted) left += 1;
      return wanted;
    };
    if (start.type === "file") {
      const file = { ...start, id: start.id as string, skippedBefore: 0 };
      const wanted = isWanted(file);
      return {
        matches: wanted ? await read(file) : [],
        filesSearched: wanted ? 1 : 0,
        skipped: left,
        complete: true,
        owner: await this.ownerOf(connection, start, signal),
      };
    }
    const walk = this.walk(connection, start, signal);
    const files = (async function* (): AsyncGenerator<GrepFile> {
      for await (const folder of walk) {
        for (const entry of folder.entries) {
          if (entry.type === "folder" || entry.unreadable) continue;
          const file = {
            id: entry.id,
            name: entry.name,
            size: entry.size,
            mimeType: entry.mimeType,
            generationId: entry.record?.generationId,
            path: joinVaultPath(folder.path, entry.name),
          };
          if (isWanted(file)) yield { ...file, skippedBefore: left };
        }
      }
    })();
    const results = inOrder(
      this.withPlans(
        connection,
        files,
        (file) => file.size !== 0 && !this.session.contents.has(file.id),
        signal,
      ),
      maxFileBytes > LARGE_GREP_BYTES ? 1 : GREP_FILES_AHEAD,
      async ({ file, plan }) => ({ file, found: await read(file, plan) }),
    );
    const matches: GrepMatch[] = [];
    let filesSearched = 0;
    for await (const { file, found } of results) {
      if (filesSearched >= maxFiles || matches.length >= maxMatches) {
        return {
          matches,
          filesSearched,
          skipped: file.skippedBefore,
          complete: false,
          owner: null,
        };
      }
      filesSearched += 1;
      matches.push(...found.slice(0, maxMatches - matches.length));
      progress(filesSearched, undefined, `Searched ${filesSearched} files`);
    }
    return {
      matches,
      filesSearched,
      skipped: left,
      complete: matches.length < maxMatches,
      owner: null,
    };
  }

  private async findChild(
    connection: Connection,
    folder: ResolvedNode,
    name: string,
    signal: AbortSignal | undefined,
    optional: true,
  ): Promise<VaultEntry | null>;
  private async findChild(
    connection: Connection,
    folder: ResolvedNode,
    name: string,
    signal: AbortSignal | undefined,
    optional?: false,
  ): Promise<VaultEntry>;
  private async findChild(
    connection: Connection,
    folder: ResolvedNode,
    name: string,
    signal: AbortSignal | undefined,
    optional = false,
  ): Promise<VaultEntry | null> {
    const listing = await this.session.list(connection, {
      folderId: folder.id,
      signal,
      maxEntries: MAX_FOLDER_ENTRIES,
    });
    const matches = listing.entries.filter((entry) =>
      isNamed(entry.name, name),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `${folder.path} holds ${matches.length} items named “${name}” (ids ${matches
          .map((entry) => printable(entry.id))
          .join(", ")}). Pass the id instead of the path.`,
      );
    }
    if (optional) return null;
    this.session.forgetHint(folder.id, name);
    const lower = name.toLocaleLowerCase();
    const similar = listing.entries
      .filter((entry) => entry.name.toLocaleLowerCase().includes(lower))
      .slice(0, 5)
      .map((entry) => `“${printableName(entry.name)}”`);
    throw new VaultNotFoundError(
      `Nothing named “${name}” in ${folder.path ?? "that folder"}.${
        similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : ""
      }`,
    );
  }

  private async uploadSelections(
    connection: Connection,
    selections: LocalSelection[],
    parentFolderId: string | null,
    {
      overwrite,
      signal,
      progress,
      replaces,
    }: {
      overwrite: boolean;
      signal: AbortSignal;
      progress: Progress;
      /** The one version this upload may replace. */
      replaces?: { id: string; recordHash: string };
    },
  ): Promise<void> {
    const resolution = await resolveFolderUploadConflicts({
      relativePaths: selections.map((selection) => selection.relativePath),
      parentFolderId,
      loadChildren: (folderId) =>
        this.uploadTreeChildren(connection, folderId, signal),
    });
    const existing = [
      ...resolution.existingFolders.values(),
      ...resolution.replacementFiles.values(),
    ];
    if (existing.some((entry) => entry.e2eeState !== "encrypted")) {
      throw new Error(
        "An existing item at that destination is still being encrypted. Open Aeralyth in a browser to finish the vault migration, then try again.",
      );
    }
    if (resolution.replacementFiles.size > 0) {
      if (!overwrite) {
        const conflicts = [...resolution.replacementFiles.keys()]
          .slice(0, 10)
          .map((relativePath) => printablePath(relativePath));
        throw new Error(
          `${resolution.replacementFiles.size} file(s) already exist (${conflicts.join(", ")}${
            resolution.replacementFiles.size > conflicts.length ? ", …" : ""
          }). Pass overwrite to replace them; what they hold now is then deleted for good.`,
        );
      }
      await this.loadReplacementGenerations(connection, resolution, signal);
    }
    if (replaces) {
      const [file, ...others] = resolution.replacementFiles.values();
      if (
        file?.id !== replaces.id ||
        file.recordHash !== replaces.recordHash ||
        others.length > 0
      ) {
        // Also when it is gone: the upload would then create another file.
        throw new VaultApiError("node head changed", 409);
      }
    }
    const total = selections.reduce((sum, item) => sum + item.file.size, 0);
    await uploadEncryptedSelections({
      selections,
      parentFolderId,
      resolution,
      csrfToken: connection.csrfToken,
      client: connection.client,
      openNode: this.nodeOpener(connection),
      signal,
      onProgress: (processed) => progress(processed, total),
      onFileStart: () => undefined,
      onFileComplete: () => undefined,
    });
  }

  /**
   * For writes below a folder: names are remembered longer than the worker
   * keeps folder keys, so a known folder may have to be opened again.
   */
  private nodeOpener(connection: Connection) {
    return (
      nodeId: string,
      plan?: VaultDownloadPlan,
      signal?: AbortSignal,
      access?: VaultAccess,
    ) => this.session.openNode(connection, nodeId, plan, signal, access);
  }

  private async uploadTreeChildren(
    connection: Connection,
    folderId: string | null,
    signal: AbortSignal,
  ): Promise<UploadTreeEntry[]> {
    const listing = await this.session.list(connection, {
      folderId,
      signal,
      maxEntries: MAX_FOLDER_ENTRIES,
    });
    return listing.entries.map((entry) => {
      if (entry.unreadable) {
        throw new Error(
          `An existing item at the destination could not be decrypted: ${entry.unreadable}`,
        );
      }
      return {
        id: entry.id,
        name: entry.name,
        entryType: entry.type,
        e2eeState: entry.encrypted ? "encrypted" : "legacy",
        ...(entry.record
          ? {
              recordVersion: entry.record.version,
              recordHash: entry.record.hash,
              generationNumber: entry.record.generationNumber,
            }
          : {}),
      };
    });
  }

  /** Fills in each file's generation, which replacing it must name. */
  private async loadReplacementGenerations(
    connection: Connection,
    resolution: FolderUploadResolution,
    signal: AbortSignal,
  ): Promise<void> {
    const files = [...resolution.replacementFiles.values()].filter(
      (file) => file.generationNumber === undefined,
    );
    const byId = new Map(files.map((file) => [file.id, file]));
    for (
      let offset = 0;
      offset < files.length;
      offset += REPLACEMENT_PLAN_BATCH
    ) {
      const nodeIds = files
        .slice(offset, offset + REPLACEMENT_PLAN_BATCH)
        .map((file) => file.id);
      let continuation: number | undefined;
      do {
        // Each continuation comes from the page before it.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const page = await getVaultMetadataPlans(
          connection.csrfToken,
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
              `“${printableName(file.name)}” changed while the upload was being prepared. Try again.`,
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
  }
}

export type ItemFailure = { item: string; error: string };

export type DownloadResult = {
  localPath: string;
  files: number;
  bytes: number;
  /** Items saved under another name than the one they have in the vault. */
  renamed: RenamedItem[];
};

export type RenamedItem = { from: string; to: string };

/** How a download writes its files. */
type LocalWriting = {
  /** Null keeps every name, for a folder nobody else looks into. */
  naming: LocalNaming | null;
  /** Collects the items that got another name. */
  renamed: RenamedItem[];
  markAsDownload: boolean;
};

export type UploadResult = {
  destinationPath: string | null;
  files: number;
  bytes: number;
  skipped: number;
};

export type GrepResult = {
  matches: GrepMatch[];
  filesSearched: number;
  skipped: number;
  complete: boolean;
  /** Whose file was searched, when it is not this account's. */
  owner: string | null;
};

export type TextEdit = {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
};

type GrepFile = {
  id: string;
  name: string;
  size: number | null;
  mimeType: string | null;
  path: string | null;
  generationId?: string;
  /** Binary and oversized files left out before this one. */
  skippedBefore: number;
};

export type GrepMatch = LineMatch & { path: string; id: string };

/** Applies exact replacements in order; each must match as described. */
export function applyTextEdits(
  text: string,
  edits: TextEdit[],
): { text: string; replacements: number } {
  let result = text;
  let replacements = 0;
  for (const [index, edit] of edits.entries()) {
    const label = edits.length > 1 ? `Edit ${index + 1}: ` : "";
    if (edit.oldText === "") {
      throw new Error(`${label}old_text must not be empty.`);
    }
    const count = result.split(edit.oldText).length - 1;
    if (count === 0) {
      throw new Error(`${label}old_text was not found in the file.`);
    }
    if (count > 1 && !edit.replaceAll) {
      throw new Error(
        `${label}old_text occurs ${count} times. Include more surrounding text to pick one, or set replace_all.`,
      );
    }
    result = edit.replaceAll
      ? result.split(edit.oldText).join(edit.newText)
      : result.replace(edit.oldText, () => edit.newText);
    replacements += edit.replaceAll ? count : 1;
  }
  return { text: result, replacements };
}

function accessOf(node: Pick<ResolvedNode, "share">): VaultAccess {
  return node.share ? "shared" : "owned";
}

function isMissing(failure: unknown): boolean {
  return failure instanceof VaultApiError && failure.status === 404;
}

async function toggleFavorite(
  id: string,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await fetch(
    `/api/files/${encodeURIComponent(id)}/favorite`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf_token: csrfToken }),
      signal,
    },
  );
  if (!response.ok) {
    throw new Error(
      (await response.text()).trim() || "The favorite could not be changed.",
    );
  }
  const payload = (await response.json()) as { favorite?: unknown };
  if (typeof payload.favorite !== "boolean") {
    throw new Error("The favorite endpoint answered unexpectedly.");
  }
  return payload.favorite;
}

function checkedName(name: string): string {
  const problem = getItemNameError(name);
  if (problem) throw new Error(`“${printableName(name)}”: ${problem}`);
  return normalizeItemName(name);
}

/** Decodes UTF-8 text, or returns null when the bytes look binary. */
export function decodeText(bytes: Uint8Array): string | null {
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0)) return null;
  // Streaming mode holds back a character cut in half by a truncated read.
  const text = new TextDecoder("utf-8").decode(bytes, { stream: true });
  let replaced = 0;
  for (const character of text) if (character === "�") replaced += 1;
  return replaced > Math.max(8, text.length / 50) ? null : text;
}

/** Whether text is UTF-8, up to a last character that may be cut in half. */
export function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Decodes a file whose text is written back afterwards. An edit encodes the
 * whole file again, so bytes that are not UTF-8 are refused: decodeText shows
 * them as "�", and saving that would replace the original characters for good.
 */
export function decodeEditableText(
  bytes: Uint8Array,
  name: string,
): { byteOrderMark: string; text: string } {
  if (bytes.subarray(0, 8192).includes(0)) {
    throw new Error(`${name} is not a text file.`);
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new Error(
      decodeText(bytes) === null
        ? `${name} is not a text file.`
        : `${name} is not saved as UTF-8, so editing it here would damage its special characters. Nothing was changed. Download it, edit it in its own encoding and upload it instead.`,
    );
  }
  const byteOrderMark = decoded.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { byteOrderMark, text: decoded.slice(byteOrderMark.length) };
}
