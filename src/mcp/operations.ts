import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type FolderUploadResolution,
  resolveFolderUploadConflicts,
  type UploadTreeEntry,
} from "@/features/dashboard/folder-upload-conflicts";
import { partitionGitIgnoredSelections } from "@/features/dashboard/gitignore-filter";
import {
  readEncryptedFilePrefix,
  readEncryptedFileStream,
} from "@/features/vault/encrypted-download";
import {
  createEncryptedFolder,
  uploadEncryptedSelections,
} from "@/features/vault/encrypted-upload";
import {
  type FileTreeMutation,
  getVaultMetadataPlans,
  mutateFileTree,
  mutateFileTrees,
} from "@/features/vault/vault-api";
import { moveVaultNode } from "@/features/vault/vault-move";
import {
  getItemNameError,
  normalizeItemName,
  renameVaultNode,
} from "@/features/vault/vault-rename";
import {
  collectLocalSelections,
  guessMimeType,
  type LocalSelection,
  localNameFor,
  pathKind,
  resolveLocalPath,
  writeStreamAtomically,
} from "@/mcp/local-files";
import {
  type AeralythSession,
  type Connection,
  type FolderListing,
  type ListView,
  messageOf,
  type VaultEntry,
} from "@/mcp/session";

export type Target = { path?: string; id?: string };

/** A resolved file or folder; the root folder has a null id. */
export type ResolvedNode = {
  id: string | null;
  type: "file" | "folder";
  name: string;
  /** Absolute vault path when known (always when resolved from a path). */
  path: string | null;
  parentId: string | null;
  size: number | null;
  mimeType: string | null;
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

export function joinVaultPath(
  parent: string | null,
  name: string,
): string | null {
  if (parent === null) return null;
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

export class VaultOperations {
  constructor(private readonly session: AeralythSession) {}

  async resolve(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<ResolvedNode> {
    if (target.id !== undefined && target.path !== undefined) {
      throw new Error("Pass either path or id, not both.");
    }
    if (target.id !== undefined) {
      const { manifest } = await this.session.describe(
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
      };
    }
    const segments = splitVaultPath(target.path ?? "/");
    let node: ResolvedNode = {
      id: null,
      type: "folder",
      name: "",
      path: "/",
      parentId: null,
      size: null,
      mimeType: null,
    };
    for (const [index, segment] of segments.entries()) {
      if (node.type !== "folder") {
        throw new VaultNotFoundError(`${node.path} is a file, not a folder.`);
      }
      // Each level is listed once, after its parent is known.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const entry = await this.findChild(connection, node, segment, signal);
      node = {
        id: entry.id,
        type: entry.type,
        name: entry.name,
        path: `/${segments.slice(0, index + 1).join("/")}`,
        parentId: node.id,
        size: entry.size,
        mimeType: entry.mimeType,
      };
    }
    return node;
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
        : await this.resolve(connection, target, signal);
    if (folder && folder.type !== "folder") {
      throw new Error(`${folder.path ?? folder.name} is a file, not a folder.`);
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
    const start = await this.resolve(connection, target, signal);
    if (start.type !== "folder")
      throw new Error(`${start.path} is not a folder.`);
    const needle = query.toLocaleLowerCase();
    const matches: Array<VaultEntry & { path: string | null }> = [];
    const queue: Array<{ id: string | null; path: string | null }> = [
      { id: start.id, path: start.path },
    ];
    let foldersSearched = 0;
    while (queue.length > 0 && matches.length < maxResults) {
      if (foldersSearched >= maxFolders) {
        return { matches, foldersSearched, complete: false };
      }
      const folder = queue.shift() as {
        id: string | null;
        path: string | null;
      };
      // Breadth first keeps shallow matches first and bounds the walk.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const listing = await this.session.list(connection, {
        folderId: folder.id,
        signal,
      });
      foldersSearched += 1;
      progress(
        foldersSearched,
        undefined,
        `Searched ${foldersSearched} folders`,
      );
      for (const entry of listing.entries) {
        const entryPath = joinVaultPath(folder.path, entry.name);
        if (
          entry.name.toLocaleLowerCase().includes(needle) &&
          (!type || entry.type === type)
        ) {
          matches.push({ ...entry, path: entryPath });
          if (matches.length >= maxResults) break;
        }
        if (entry.type === "folder")
          queue.push({ id: entry.id, path: entryPath });
      }
    }
    return { matches, foldersSearched, complete: queue.length === 0 };
  }

  async readFile(
    connection: Connection,
    target: Target,
    { maxBytes, signal }: { maxBytes: number; signal?: AbortSignal },
  ): Promise<
    ResolvedNode & {
      kind: "text" | "image" | "binary";
      text?: string;
      base64?: string;
      truncated: boolean;
    }
  > {
    const node = await this.resolve(connection, target, signal);
    if (node.type !== "file" || !node.id) {
      throw new Error(
        `${node.path ?? node.name} is a folder; use list_folder.`,
      );
    }
    const { plan, manifest } = await this.session.describe(
      connection,
      node.id,
      signal,
    );
    const mimeType = manifest.mimeType || guessMimeType(manifest.name) || null;
    const described = { ...node, mimeType, size: manifest.plaintextBytes };
    if (manifest.plaintextBytes === 0) {
      return { ...described, kind: "text", text: "", truncated: false };
    }
    const image = mimeType !== null && IMAGE_TYPES.has(mimeType);
    if (image && manifest.plaintextBytes > maxBytes) {
      return { ...described, kind: "image", truncated: true };
    }
    const { blob } = await readEncryptedFilePrefix({
      plan,
      manifest,
      client: connection.client,
      maxPlaintextBytes: Math.min(maxBytes, manifest.plaintextBytes),
      signal,
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const truncated = bytes.length < manifest.plaintextBytes;
    if (image) {
      return {
        ...described,
        kind: "image",
        base64: Buffer.from(bytes).toString("base64"),
        truncated: false,
      };
    }
    const text = decodeText(bytes);
    if (text === null) return { ...described, kind: "binary", truncated };
    return { ...described, kind: "text", text, truncated };
  }

  /** Downloads a file, or a folder with everything in it, to this machine. */
  async download(
    connection: Connection,
    target: Target,
    {
      destination,
      overwrite,
      signal,
      progress,
    }: {
      destination: string;
      overwrite: boolean;
      signal?: AbortSignal;
      progress: Progress;
    },
  ): Promise<{ localPath: string; files: number; bytes: number }> {
    const node = await this.resolve(connection, target, signal);
    const requested = resolveLocalPath(destination);
    const kind = await pathKind(requested);
    const localPath =
      kind === "directory"
        ? path.join(requested, localNameFor(node.name || "Aeralyth"))
        : requested;
    if (kind === "other")
      throw new Error(`${requested} is not a file or folder.`);
    const totals = { files: 0, bytes: 0 };
    if (node.type === "file") {
      await this.downloadFile(connection, node.id as string, localPath, {
        overwrite,
        signal,
        onBytes: (bytes) => progress(bytes, node.size ?? undefined),
      });
      return { localPath, files: 1, bytes: node.size ?? 0 };
    }
    if (!overwrite && (await pathKind(localPath)) !== null) {
      throw new Error(
        `${localPath} already exists. Pass overwrite to merge into it.`,
      );
    }
    const walk = async (folderId: string | null, directory: string) => {
      const listing = await this.session.list(connection, {
        folderId,
        signal,
        maxEntries: MAX_DOWNLOAD_FILES,
      });
      if (listing.truncated) {
        throw new Error("A folder holds too many items to download at once.");
      }
      await mkdir(directory, { recursive: true });
      for (const entry of listing.entries) {
        signal?.throwIfAborted();
        const childPath = path.join(directory, localNameFor(entry.name));
        if (entry.type === "folder") {
          // Folders are walked one at a time to keep the request rate modest.
          // react-doctor-disable-next-line react-doctor/async-await-in-loop
          await walk(entry.id, childPath);
          continue;
        }
        if (entry.unreadable) {
          throw new Error(
            `An item in ${directory} could not be decrypted: ${entry.unreadable}`,
          );
        }
        if (totals.files >= MAX_DOWNLOAD_FILES) {
          throw new Error(
            `The folder holds more than ${MAX_DOWNLOAD_FILES} files.`,
          );
        }
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await this.downloadFile(connection, entry.id, childPath, {
          overwrite,
          signal,
          onBytes: () => undefined,
        });
        totals.files += 1;
        totals.bytes += entry.size ?? 0;
        progress(totals.files, undefined, `Downloaded ${totals.files} files`);
      }
    };
    await walk(node.id, localPath);
    return { localPath, ...totals };
  }

  private async downloadFile(
    connection: Connection,
    nodeId: string,
    localPath: string,
    {
      overwrite,
      signal,
      onBytes,
    }: {
      overwrite: boolean;
      signal?: AbortSignal;
      onBytes(bytes: number): void;
    },
  ): Promise<void> {
    const { plan, manifest } = await this.session.describe(
      connection,
      nodeId,
      signal,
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
    await writeStreamAtomically(localPath, stream, { overwrite });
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
      signal,
      progress,
    }: {
      source: string;
      destination: Target;
      name?: string;
      overwrite: boolean;
      includeIgnored: boolean;
      signal: AbortSignal;
      progress: Progress;
    },
  ): Promise<{
    destinationPath: string | null;
    files: number;
    bytes: number;
    skipped: number;
  }> {
    const localSource = resolveLocalPath(source);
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
    const folder = await this.ensureFolder(connection, destination, signal);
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
    const name = checkedName(fileName);
    const bytes =
      encoding === "base64"
        ? Buffer.from(content, "base64")
        : Buffer.from(content, "utf8");
    const folder = await this.ensureFolder(
      connection,
      { path: `/${segments.join("/")}` },
      signal,
    );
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
      path: joinVaultPath(folder.path, name) ?? name,
      bytes: bytes.length,
    };
  }

  /** Creates a folder and any missing parents; existing folders are reused. */
  async ensureFolder(
    connection: Connection,
    target: Target,
    signal: AbortSignal | undefined,
  ): Promise<ResolvedNode & { created: number }> {
    if (target.id !== undefined) {
      const node = await this.resolve(connection, target, signal);
      if (node.type !== "folder")
        throw new Error(`${node.name} is not a folder.`);
      return { ...node, created: 0 };
    }
    const segments = splitVaultPath(target.path ?? "/");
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
      const name = checkedName(segment);
      // Each level depends on its parent's id.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const existing = await this.findChild(
        connection,
        node,
        name,
        signal,
        true,
      );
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
    const node = await this.resolve(connection, target, signal);
    if (!node.id) throw new Error("The root folder cannot be renamed.");
    const siblings = await this.session.list(connection, {
      folderId: node.parentId,
      signal,
      maxEntries: 100_000,
    });
    if (
      siblings.entries.some(
        (entry) => entry.id !== node.id && entry.name === name,
      )
    ) {
      throw new Error(
        `Something named “${name}” already exists in that folder.`,
      );
    }
    await renameVaultNode(
      {
        client: connection.client,
        csrfToken: connection.csrfToken,
        openNode: (nodeId, plan, nodeSignal) =>
          this.session.openNode(connection, nodeId, plan, nodeSignal),
      },
      node.id,
      name,
      signal,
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
    const node = await this.resolve(connection, target, signal);
    if (!node.id) throw new Error("The root folder cannot be moved.");
    const folder = await this.resolve(connection, destination, signal);
    if (folder.type !== "folder") {
      throw new Error(`${folder.path ?? folder.name} is not a folder.`);
    }
    if (folder.id === node.parentId) {
      throw new Error(`${node.name} is already in that folder.`);
    }
    if (folder.id === node.id) {
      throw new Error("A folder cannot be moved into itself.");
    }
    const siblings = await this.session.list(connection, {
      folderId: folder.id,
      signal,
      maxEntries: 100_000,
    });
    if (siblings.entries.some((entry) => entry.name === node.name)) {
      throw new Error(
        `Something named “${node.name}” already exists in that folder.`,
      );
    }
    await moveVaultNode(
      {
        client: connection.client,
        csrfToken: connection.csrfToken,
        openNode: (nodeId, plan, nodeSignal) =>
          this.session.openNode(connection, nodeId, plan, nodeSignal),
      },
      node.id,
      folder.id,
      signal,
    );
    return {
      from: node.path ?? node.name,
      to: joinVaultPath(folder.path ?? siblings.path, node.name),
    };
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
    for (const target of targets) {
      try {
        // Paths share folder listings, so they resolve one after another.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        const node = await this.resolve(connection, target, signal);
        if (!node.id) throw new Error("The top level cannot be changed here.");
        nodes.push(node);
      } catch (error) {
        if (signal?.aborted) throw error;
        failed.push({
          item: target.path ?? target.id ?? "?",
          error: messageOf(error),
        });
      }
    }
    return { nodes, failed };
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

  /** Deletes items for good, moving any that are not yet trashed first. */
  async deleteForever(
    connection: Connection,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<{ done: string[]; failed: ItemFailure[] }> {
    // Items already in the trash report as missing here, which is fine.
    await this.mutateMany(connection, ids, "trash", signal);
    return this.mutateMany(connection, ids, "delete", signal);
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
        maxEntries: 100_000,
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
    const folder = await this.ensureFolder(connection, destination, signal);
    const existing = await this.findChild(
      connection,
      folder,
      copyName,
      signal,
      true,
    );
    if (existing && !overwrite) {
      throw new Error(
        `${joinVaultPath(folder.path, copyName) ?? copyName} already exists. Pass overwrite to ${
          existing.type === "folder" ? "merge into it" : "replace it"
        }, or give the copy another name.`,
      );
    }
    const to = joinVaultPath(folder.path, copyName);
    const temporary = await mkdtemp(path.join(tmpdir(), "aeralyth-copy-"));
    try {
      const local = path.join(temporary, "item");
      const downloaded = await this.download(
        connection,
        { id: node.id },
        { destination: local, overwrite: false, signal, progress },
      );
      if (node.type === "folder" && downloaded.files === 0) {
        if (!existing) {
          await createEncryptedFolder({
            name: copyName,
            parentId: folder.id,
            csrfToken: connection.csrfToken,
            client: connection.client,
            signal,
          });
        }
        return { from: node.path ?? node.name, to, files: 0, bytes: 0 };
      }
      await this.upload(connection, {
        source: local,
        destination: folder.id === null ? { path: "/" } : { id: folder.id },
        name: copyName,
        overwrite,
        includeIgnored: true,
        signal,
        progress,
      });
      return {
        from: node.path ?? node.name,
        to,
        files: downloaded.files,
        bytes: downloaded.bytes,
      };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  /**
   * Edits a text file in place: exact replacements, then text added at the
   * start or end. The result is saved as a new version of the same file.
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
    const node = await this.resolve(connection, target, signal);
    if (node.type !== "file" || !node.id) {
      throw new Error(`${node.path ?? node.name} is a folder, not a file.`);
    }
    const { plan, manifest } = await this.session.describe(
      connection,
      node.id,
      signal,
    );
    if (manifest.plaintextBytes > MAX_EDIT_BYTES) {
      throw new Error(
        `${manifest.name} is larger than ${MAX_EDIT_BYTES / 1024 / 1024} MB; download, edit and upload it instead.`,
      );
    }
    let original = "";
    if (manifest.plaintextBytes > 0) {
      const { blob } = await readEncryptedFilePrefix({
        plan,
        manifest,
        client: connection.client,
        maxPlaintextBytes: manifest.plaintextBytes,
        signal,
      });
      const decoded = decodeText(new Uint8Array(await blob.arrayBuffer()));
      if (decoded === null) {
        throw new Error(`${manifest.name} is not a text file.`);
      }
      original = decoded;
    }
    const { text: edited, replacements } = applyTextEdits(original, edits);
    const updated = `${prepend ?? ""}${edited}${append ?? ""}`;
    const parent = await this.session.list(connection, {
      folderId: node.parentId,
      signal,
      maxEntries: 100_000,
    });
    const filePath =
      node.path ?? joinVaultPath(parent.path, manifest.name) ?? manifest.name;
    if (updated === original) {
      return { path: filePath, bytes: manifest.plaintextBytes, replacements };
    }
    const current = parent.entries.find((entry) => entry.id === node.id);
    if (!current || current.record?.hash !== plan.recordHash) {
      throw new Error(
        `${filePath} changed while it was being edited. Read it again and retry.`,
      );
    }
    const bytes = Buffer.from(updated, "utf8");
    const file = new File([bytes], manifest.name, {
      type: manifest.mimeType || guessMimeType(manifest.name),
      lastModified: Date.now(),
    });
    await this.uploadSelections(
      connection,
      [{ file, relativePath: manifest.name }],
      node.parentId,
      { overwrite: true, signal, progress: () => undefined },
    );
    return { path: filePath, bytes: bytes.length, replacements };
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
  ): Promise<{
    matches: GrepMatch[];
    filesSearched: number;
    skipped: number;
    complete: boolean;
  }> {
    const start = await this.resolve(connection, target, signal);
    const matcher = lineMatcher(pattern, { regex, caseSensitive });
    const nameFilter = fileGlob ? globMatcher(fileGlob) : null;
    const matches: GrepMatch[] = [];
    let filesSearched = 0;
    let skipped = 0;
    const searchFile = async (entry: {
      id: string;
      name: string;
      size: number | null;
      mimeType: string | null;
      path: string | null;
    }) => {
      if (nameFilter && !nameFilter(entry.name)) return;
      const type = entry.mimeType || guessMimeType(entry.name);
      if (
        (entry.size ?? 0) > maxFileBytes ||
        BINARY_TYPES.has(type) ||
        BINARY_TYPE_PREFIXES.some((prefix) => type.startsWith(prefix))
      ) {
        skipped += 1;
        return;
      }
      filesSearched += 1;
      if (entry.size === 0) return;
      const { plan, manifest } = await this.session.describe(
        connection,
        entry.id,
        signal,
      );
      const { blob } = await readEncryptedFilePrefix({
        plan,
        manifest,
        client: connection.client,
        maxPlaintextBytes: Math.min(maxFileBytes, manifest.plaintextBytes),
        signal,
      });
      const text = decodeText(new Uint8Array(await blob.arrayBuffer()));
      if (text === null) return;
      const lines = text.split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (!matcher(line)) continue;
        matches.push({
          path: entry.path ?? entry.name,
          id: entry.id,
          line: index + 1,
          text: line.length > 400 ? `${line.slice(0, 400)}…` : line,
        });
        if (matches.length >= maxMatches) return;
      }
    };
    if (start.type === "file") {
      await searchFile({
        id: start.id as string,
        name: start.name,
        size: start.size,
        mimeType: start.mimeType,
        path: start.path,
      });
      return { matches, filesSearched, skipped, complete: true };
    }
    const queue: Array<{ id: string | null; path: string | null }> = [
      { id: start.id, path: start.path },
    ];
    while (queue.length > 0) {
      const folder = queue.shift() as {
        id: string | null;
        path: string | null;
      };
      // Breadth first keeps shallow files first and bounds the walk.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const listing = await this.session.list(connection, {
        folderId: folder.id,
        signal,
        maxEntries: 100_000,
      });
      const folderPath = folder.path ?? listing.path;
      for (const entry of listing.entries) {
        const entryPath = joinVaultPath(folderPath, entry.name);
        if (entry.type === "folder") {
          queue.push({ id: entry.id, path: entryPath });
          continue;
        }
        if (entry.unreadable) continue;
        if (filesSearched >= maxFiles || matches.length >= maxMatches) {
          return { matches, filesSearched, skipped, complete: false };
        }
        // Files are decrypted one at a time to keep memory and requests low.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await searchFile({ ...entry, path: entryPath });
        progress(filesSearched, undefined, `Searched ${filesSearched} files`);
      }
    }
    return {
      matches,
      filesSearched,
      skipped,
      complete: matches.length < maxMatches,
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
      maxEntries: 100_000,
    });
    const matches = listing.entries.filter((entry) => entry.name === name);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `${folder.path} holds ${matches.length} items named “${name}” (ids ${matches
          .map((entry) => entry.id)
          .join(", ")}). Pass the id instead of the path.`,
      );
    }
    if (optional) return null;
    const lower = name.toLocaleLowerCase();
    const similar = listing.entries
      .filter((entry) => entry.name.toLocaleLowerCase().includes(lower))
      .slice(0, 5)
      .map((entry) => `“${entry.name}”`);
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
    }: { overwrite: boolean; signal: AbortSignal; progress: Progress },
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
        const conflicts = [...resolution.replacementFiles.keys()].slice(0, 10);
        throw new Error(
          `${resolution.replacementFiles.size} file(s) already exist (${conflicts.join(", ")}${
            resolution.replacementFiles.size > conflicts.length ? ", …" : ""
          }). Pass overwrite to replace them with new versions.`,
        );
      }
      await this.loadReplacementGenerations(connection, resolution, signal);
    }
    const total = selections.reduce((sum, item) => sum + item.file.size, 0);
    await uploadEncryptedSelections({
      selections,
      parentFolderId,
      resolution,
      csrfToken: connection.csrfToken,
      client: connection.client,
      signal,
      onProgress: (processed) => progress(processed, total),
      onFileStart: () => undefined,
      onFileComplete: () => undefined,
    });
  }

  private async uploadTreeChildren(
    connection: Connection,
    folderId: string | null,
    signal: AbortSignal,
  ): Promise<UploadTreeEntry[]> {
    const listing = await this.session.list(connection, {
      folderId,
      signal,
      maxEntries: 100_000,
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
    const files = [...resolution.replacementFiles.values()];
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
              `“${file.name}” changed while the upload was being prepared. Try again.`,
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

export type TextEdit = {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
};

export type GrepMatch = {
  path: string;
  id: string;
  line: number;
  text: string;
};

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

export function lineMatcher(
  pattern: string,
  { regex, caseSensitive }: { regex: boolean; caseSensitive: boolean },
): (line: string) => boolean {
  if (regex) {
    let expression: RegExp;
    try {
      expression = new RegExp(pattern, caseSensitive ? "u" : "iu");
    } catch (error) {
      throw new Error(
        `The pattern is not a valid regular expression: ${messageOf(error)}`,
      );
    }
    return (line) => expression.test(line);
  }
  if (caseSensitive) return (line) => line.includes(pattern);
  const needle = pattern.toLocaleLowerCase();
  return (line) => line.toLocaleLowerCase().includes(needle);
}

/** Matches a file name against a glob with * and ? (case-insensitive). */
export function globMatcher(glob: string): (name: string) => boolean {
  const source = glob
    .split("")
    .map((character) =>
      character === "*"
        ? ".*"
        : character === "?"
          ? "."
          : character.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  const expression = new RegExp(`^${source}$`, "iu");
  return (name) => expression.test(name);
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
  if (problem) throw new Error(`“${name}”: ${problem}`);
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
