import { readEncryptedFileBlob } from "@/features/vault/encrypted-download";
import type { EncryptedMediaFile } from "@/features/vault/media-stream";
import {
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultManifest,
} from "@/features/vault/protocol";
import type { RenewDownloadPlan } from "@/features/vault/resumable-download";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";
import { VAULT_LOCKING_EVENT } from "@/features/vault/vault-events";
import { abortReason } from "@/lib/abort";

export type PreviewKind = "image" | "video" | "audio" | "pdf" | "text";

/**
 * Decrypted previews are held in memory, so larger files download instead.
 * Text stops lower because it is rendered as one block of characters.
 */
export const MAX_PREVIEW_BYTES: Record<PreviewKind, number> = {
  image: 64 * 1024 * 1024,
  video: 512 * 1024 * 1024,
  audio: 256 * 1024 * 1024,
  pdf: 128 * 1024 * 1024,
  text: 4 * 1024 * 1024,
};

const EXTENSION_KINDS: Record<string, PreviewKind> = {
  apng: "image",
  avif: "image",
  bmp: "image",
  gif: "image",
  ico: "image",
  jpeg: "image",
  jpg: "image",
  png: "image",
  svg: "image",
  webp: "image",
  m4v: "video",
  mov: "video",
  mp4: "video",
  ogv: "video",
  webm: "video",
  aac: "audio",
  flac: "audio",
  m4a: "audio",
  mp3: "audio",
  oga: "audio",
  ogg: "audio",
  opus: "audio",
  wav: "audio",
  pdf: "pdf",
};

const TEXT_EXTENSIONS = new Set([
  "bash",
  "c",
  "cfg",
  "conf",
  "cpp",
  "cs",
  "css",
  "csv",
  "diff",
  "env",
  "go",
  "h",
  "hpp",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsonc",
  "jsx",
  "kt",
  "log",
  "lua",
  "md",
  "mjs",
  "patch",
  "php",
  "pl",
  "properties",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "svelte",
  "swift",
  "toml",
  "ts",
  "tsv",
  "tsx",
  "txt",
  "vue",
  "xml",
  "yaml",
  "yml",
  "zsh",
]);

const TEXT_NAMES = new Set([
  "dockerfile",
  "license",
  "makefile",
  "readme",
  ".gitignore",
  ".editorconfig",
]);

const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/javascript",
  "application/sql",
  "application/toml",
  "application/x-sh",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
]);

/** Pictures made of pixels, which browsers only ever draw. */
const RASTER_IMAGE_TYPES = new Set([
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/jpeg",
  "image/jxl",
  "image/png",
  "image/tiff",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/x-icon",
]);

/** Video and audio containers, which browsers only ever play. */
const PLAYER_TYPES = new Set([
  "application/mp4",
  "application/ogg",
  "audio/3gpp",
  "audio/aac",
  "audio/aacp",
  "audio/aiff",
  "audio/flac",
  "audio/m4a",
  "audio/mp3",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/opus",
  "audio/vnd.wave",
  "audio/wav",
  "audio/wave",
  "audio/webm",
  "audio/x-aac",
  "audio/x-aiff",
  "audio/x-caf",
  "audio/x-flac",
  "audio/x-m4a",
  "audio/x-wav",
  "video/3gpp",
  "video/3gpp2",
  "video/avi",
  "video/mp2t",
  "video/mp4",
  "video/mpeg",
  "video/ogg",
  "video/quicktime",
  "video/webm",
  "video/x-m4v",
  "video/x-matroska",
  "video/x-msvideo",
]);

const SVG_TYPE = "image/svg+xml";

/** A media type without its parameters, in lower case; empty when absent. */
function baseMediaType(mimeType: string | null): string {
  return mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** How a file can be shown in the browser, or null when it only downloads. */
export function previewKindOf(
  name: string,
  mimeType: string | null,
): PreviewKind | null {
  const mime = baseMediaType(mimeType);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/") || TEXT_MIME_TYPES.has(mime)) return "text";

  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const extension = dot > 0 ? lower.slice(dot + 1) : "";
  if (Object.hasOwn(EXTENSION_KINDS, extension)) {
    return EXTENSION_KINDS[extension];
  }
  if (TEXT_EXTENSIONS.has(extension) || TEXT_NAMES.has(lower)) return "text";
  return null;
}

export function canPreview(
  kind: PreviewKind | null,
  sizeBytes: number,
): kind is PreviewKind {
  return kind !== null && sizeBytes <= MAX_PREVIEW_BYTES[kind];
}

/** A shorter file is complete about as soon as its first bytes can play. */
const MIN_STREAMED_PREVIEW_BYTES = 2 * VAULT_CRYPTO_CHUNK_BYTES;

/** Whether a preview plays while the rest of the file is still downloading. */
export function previewStreams(
  kind: PreviewKind | null,
  sizeBytes: number,
): boolean {
  return (
    (kind === "video" || kind === "audio") &&
    sizeBytes > MIN_STREAMED_PREVIEW_BYTES
  );
}

/**
 * The blob type a preview renders with, from a fixed list. Text always renders
 * as plain text, so an HTML or SVG file shown as text never becomes a document
 * of this site. A picture or recording of any other type gets none, and the
 * browser goes by its contents.
 */
export function previewBlobType(
  kind: PreviewKind,
  mimeType: string | null,
): string {
  switch (kind) {
    case "pdf":
      return "application/pdf";
    case "text":
      return "text/plain;charset=utf-8";
    default: {
      const mime = baseMediaType(mimeType);
      const known = kind === "image" ? RASTER_IMAGE_TYPES : PLAYER_TYPES;
      return known.has(mime) ? mime : "application/octet-stream";
    }
  }
}

/** A file ready to be shown: its address, and the typed bytes behind it. */
export type PreviewDisplay = {
  url: string;
  blob: Blob;
  release(): void;
};

/**
 * Gives a file an address its preview element can load. That is a blob address
 * with a type from the fixed list. An SVG is a document rather than a picture,
 * so it gets a data address, which belongs to no site: the image element draws
 * it the same, and opened on its own it has nothing to do with this one.
 */
export async function displayPreview(
  kind: PreviewKind,
  contents: Blob,
  mimeType: string | null,
): Promise<PreviewDisplay> {
  if (kind === "image" && baseMediaType(mimeType) === SVG_TYPE) {
    const blob = new Blob([contents], { type: SVG_TYPE });
    return { url: await readAsDataUrl(blob), blob, release: () => undefined };
  }
  const blob = new Blob([contents], { type: previewBlobType(kind, mimeType) });
  const url = URL.createObjectURL(blob);
  return { url, blob, release: () => URL.revokeObjectURL(url) };
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export type PreviewSource = {
  id: string;
  e2eeState: "legacy" | "staged" | "encrypted";
};

/** Where previews read from: the owner's vault, or the item behind a link. */
export type PreviewVault = {
  client: VaultCryptoClient | null;
  /** How a link visitor gets a download plan; the owner's request if absent. */
  getPlan?(nodeId: string, signal?: AbortSignal): Promise<VaultDownloadPlan>;
  openNode(
    nodeId: string,
    plan?: VaultDownloadPlan,
    signal?: AbortSignal,
  ): Promise<VaultManifest>;
};

export type PreviewRead = { blob: Blob; mimeType: string | null };

/** Reads a whole file into memory, decrypting it when it is encrypted. */
export async function readFileForPreview(
  entry: PreviewSource,
  vault: PreviewVault,
  {
    signal,
    onProgress,
    plan: knownPlan,
  }: {
    signal?: AbortSignal;
    onProgress?(value: number): void;
    /** A download plan the caller already holds for this file. */
    plan?: VaultDownloadPlan;
  } = {},
): Promise<PreviewRead> {
  if (entry.e2eeState === "encrypted") {
    if (!vault.client) throw new Error("Unlock the vault to open this file.");
    const plan =
      knownPlan ??
      (await (vault.getPlan ?? getVaultDownloadPlan)(entry.id, signal));
    const manifest = await vault.openNode(entry.id, plan, signal);
    const blob = await readEncryptedFileBlob({
      plan,
      manifest,
      client: vault.client,
      renewPlan: vault.getPlan,
      signal,
      onProgress,
    });
    return { blob, mimeType: manifest.mimeType };
  }
  const response = await fetch(
    `/api/files/${encodeURIComponent(entry.id)}/download`,
    { credentials: "same-origin", signal },
  );
  if (!response.ok) throw new Error("The file could not be loaded.");
  const blob = await response.blob();
  return { blob, mimeType: blob.type || null };
}

/**
 * Recently read files, kept decrypted in memory so stepping back to one, or
 * copying a file that was just previewed, does not download and decrypt it
 * again. A file larger than the per-file limit is read but not kept. The
 * cache empties when the vault locks.
 */
const PREVIEW_CACHE_MAX_ENTRIES = 8;
const PREVIEW_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const PREVIEW_CACHE_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
/** Files read ahead of a click: the neighbours of an open preview. */
export const MAX_PREVIEW_LOOKAHEAD_BYTES = 16 * 1024 * 1024;
/**
 * Files read whole while the pointer rests on them: at this size the bytes
 * take about as long as the request that fetches them.
 */
export const MAX_PREVIEW_REST_BYTES = 2 * 1024 * 1024;
/** Reads started ahead of a click that nobody is waiting on yet. */
const MAX_HELD_PREVIEW_READS = 2;
/** Presigned download URLs outlive this by a wide margin. */
const PREVIEW_PLAN_REUSE_MS = 45_000;
const MAX_WARM_PREVIEW_PLANS = 32;

/** A file as a listing names it: the record hash tells its revisions apart. */
export type PreviewTarget = PreviewSource & { vaultRecordHash: string | null };

type PreviewFlight = {
  key: string;
  promise: Promise<PreviewRead>;
  controller: AbortController;
  listeners: Set<(value: number) => void>;
  lastProgress: number | null;
  /** Callers waiting on the read, plus one while it is held ahead of a click. */
  interested: number;
};

// Map order is recency: the first key is the least recently used.
const previewCache = new Map<string, PreviewRead>();
let previewCacheBytes = 0;
const previewFlights = new Map<string, PreviewFlight>();
const heldPreviewFlights: PreviewFlight[] = [];
const warmPreviewPlans = new Map<
  string,
  { at: number; plan: Promise<VaultDownloadPlan> }
>();
// Reads that began before a lock must not repopulate the cache after it.
let previewEpoch = 0;

if (typeof window !== "undefined") {
  window.addEventListener(VAULT_LOCKING_EVENT, clearPreviewCache);
}

/** Drops every decrypted preview and stops the reads still in flight. */
export function clearPreviewCache(): void {
  previewEpoch += 1;
  previewCache.clear();
  previewCacheBytes = 0;
  warmPreviewPlans.clear();
  heldPreviewFlights.length = 0;
  for (const flight of previewFlights.values()) flight.controller.abort();
  previewFlights.clear();
}

function previewCacheKey(target: PreviewTarget): string | null {
  return target.e2eeState === "encrypted" && target.vaultRecordHash
    ? `${target.id}:${target.vaultRecordHash}`
    : null;
}

// The caller has obtained and verified a fresh authorized plan. Only full,
// Merkle-verified reads enter this cache. Prefix previews never do.
export function cachedPreviewForDownload(
  target: PreviewTarget,
  plan: VaultDownloadPlan,
): Blob | undefined {
  const key = previewCacheKey(target);
  if (
    !key ||
    plan.nodeId !== target.id ||
    plan.recordHash !== target.vaultRecordHash
  )
    return;
  return previewCache.get(key)?.blob;
}

function rememberPreview(key: string, read: PreviewRead): void {
  if (read.blob.size > PREVIEW_CACHE_MAX_ENTRY_BYTES) return;
  const previous = previewCache.get(key);
  if (previous) previewCacheBytes -= previous.blob.size;
  previewCache.delete(key);
  previewCache.set(key, read);
  previewCacheBytes += read.blob.size;
  for (const [oldestKey, oldest] of previewCache) {
    if (
      previewCache.size <= PREVIEW_CACHE_MAX_ENTRIES &&
      previewCacheBytes <= PREVIEW_CACHE_MAX_BYTES
    ) {
      break;
    }
    previewCache.delete(oldestKey);
    previewCacheBytes -= oldest.blob.size;
  }
}

function warmPreviewPlan(
  key: string,
  nodeId: string,
  vault: PreviewVault,
): Promise<VaultDownloadPlan> {
  const existing = warmPreviewPlans.get(key);
  if (existing && Date.now() - existing.at < PREVIEW_PLAN_REUSE_MS) {
    return existing.plan;
  }
  const entry = {
    at: Date.now(),
    plan: (vault.getPlan ?? getVaultDownloadPlan)(nodeId),
  };
  warmPreviewPlans.delete(key);
  warmPreviewPlans.set(key, entry);
  entry.plan.catch(() => {
    if (warmPreviewPlans.get(key) === entry) warmPreviewPlans.delete(key);
  });
  for (const oldestKey of warmPreviewPlans.keys()) {
    if (warmPreviewPlans.size <= MAX_WARM_PREVIEW_PLANS) break;
    warmPreviewPlans.delete(oldestKey);
  }
  return entry.plan;
}

function startPreviewFlight(
  key: string,
  target: PreviewTarget,
  vault: PreviewVault,
): PreviewFlight {
  const controller = new AbortController();
  const epoch = previewEpoch;
  const flight: PreviewFlight = {
    key,
    promise: Promise.resolve({ blob: new Blob(), mimeType: null }),
    controller,
    listeners: new Set(),
    lastProgress: null,
    interested: 0,
  };
  flight.promise = (async () => {
    try {
      const plan = await warmPreviewPlan(key, target.id, vault);
      controller.signal.throwIfAborted();
      const read = await readFileForPreview(target, vault, {
        signal: controller.signal,
        plan,
        onProgress(value) {
          flight.lastProgress = value;
          for (const listener of flight.listeners) listener(value);
        },
      });
      if (
        epoch === previewEpoch &&
        plan.nodeId === target.id &&
        plan.recordHash === target.vaultRecordHash
      )
        rememberPreview(key, read);
      return read;
    } finally {
      // The plan served its read; a later one starts from a fresh plan.
      warmPreviewPlans.delete(key);
      if (previewFlights.get(key) === flight) previewFlights.delete(key);
      const held = heldPreviewFlights.indexOf(flight);
      if (held !== -1) heldPreviewFlights.splice(held, 1);
    }
  })();
  // A read nobody waits on any more must not surface as an unhandled error.
  flight.promise.catch(() => undefined);
  previewFlights.set(key, flight);
  return flight;
}

function leavePreviewFlight(flight: PreviewFlight): void {
  flight.interested -= 1;
  if (flight.interested > 0) return;
  flight.controller.abort();
  if (previewFlights.get(flight.key) === flight) {
    previewFlights.delete(flight.key);
  }
}

/**
 * Reads a file for display, from memory when it was read a moment ago and
 * otherwise by joining or starting its one shared download. Aborting `signal`
 * stops this caller waiting; the download itself stops once nobody waits.
 */
export function readPreview(
  target: PreviewTarget,
  vault: PreviewVault,
  {
    signal,
    onProgress,
  }: { signal?: AbortSignal; onProgress?(value: number): void } = {},
): Promise<PreviewRead> {
  const key = previewCacheKey(target);
  if (!key) return readFileForPreview(target, vault, { signal, onProgress });
  const cached = previewCache.get(key);
  if (cached) {
    previewCache.delete(key);
    previewCache.set(key, cached);
    return Promise.resolve(cached);
  }
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const flight =
    previewFlights.get(key) ?? startPreviewFlight(key, target, vault);
  flight.interested += 1;
  if (onProgress) {
    flight.listeners.add(onProgress);
    if (flight.lastProgress !== null) onProgress(flight.lastProgress);
  }
  return new Promise<PreviewRead>((resolve, reject) => {
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      signal?.removeEventListener("abort", onAbort);
      if (onProgress) flight.listeners.delete(onProgress);
      leavePreviewFlight(flight);
    };
    const onAbort = () => {
      leave();
      reject(abortReason(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (read) => {
        leave();
        resolve(read);
      },
      (failure: unknown) => {
        leave();
        reject(failure);
      },
    );
  });
}

/** What it takes to read an encrypted file piece by piece. */
export type OpenedPreview = {
  plan: VaultDownloadPlan;
  manifest: VaultManifest;
  client: VaultCryptoClient;
  renewPlan?: RenewDownloadPlan;
};

/** Whether `readPreview` would answer from memory. */
export function hasCachedPreview(target: PreviewTarget): boolean {
  const key = previewCacheKey(target);
  return key !== null && previewCache.has(key);
}

/** Opens a file for playback, from the plan its hover fetched when it can. */
export async function openPreview(
  target: PreviewTarget,
  vault: PreviewVault,
  signal?: AbortSignal,
): Promise<OpenedPreview> {
  if (!vault.client) throw new Error("Unlock the vault to open this file.");
  const key = previewCacheKey(target);
  const plan = await (key
    ? warmPreviewPlan(key, target.id, vault)
    : (vault.getPlan ?? getVaultDownloadPlan)(target.id, signal));
  signal?.throwIfAborted();
  const manifest = await vault.openNode(target.id, plan, signal);
  return { plan, manifest, client: vault.client, renewPlan: vault.getPlan };
}

/** Keeps a played file for the next time, once all of it is verified. */
export function rememberPlayedPreview(
  target: PreviewTarget,
  { plan, manifest }: OpenedPreview,
  media: EncryptedMediaFile,
): void {
  const key = previewCacheKey(target);
  const epoch = previewEpoch;
  media.verified.then(
    (blob) => {
      if (
        key &&
        epoch === previewEpoch &&
        plan.nodeId === target.id &&
        plan.recordHash === target.vaultRecordHash
      )
        rememberPreview(key, { blob, mimeType: manifest.mimeType });
    },
    () => undefined,
  );
}

/**
 * Gets a head start on a file the pointer rests on. A small one is read, so
 * the click shows it from memory. For a larger one this fetches the download
 * plan and opens its key, which is one request and no file bytes.
 */
export function warmPreview(
  target: PreviewTarget,
  vault: PreviewVault,
  sizeBytes: number,
): void {
  if (sizeBytes <= MAX_PREVIEW_REST_BYTES) {
    prefetchPreview(target, vault);
    return;
  }
  const key = previewCacheKey(target);
  if (
    !key ||
    !vault.client ||
    previewCache.has(key) ||
    previewFlights.has(key)
  ) {
    return;
  }
  warmPreviewPlan(key, target.id, vault)
    .then((plan) => vault.openNode(target.id, plan))
    .catch(() => undefined);
}

/**
 * Starts reading a file that is about to be shown: the one being pressed, or
 * the neighbours of an open preview. Only a few such reads are held at a
 * time; an older one that nobody opened is stopped to make room.
 */
export function prefetchPreview(
  target: PreviewTarget,
  vault: PreviewVault,
): void {
  const key = previewCacheKey(target);
  if (
    !key ||
    !vault.client ||
    previewCache.has(key) ||
    previewFlights.has(key)
  ) {
    return;
  }
  const flight = startPreviewFlight(key, target, vault);
  flight.interested += 1;
  heldPreviewFlights.push(flight);
  while (heldPreviewFlights.length > MAX_HELD_PREVIEW_READS) {
    const oldest = heldPreviewFlights.shift();
    if (oldest) leavePreviewFlight(oldest);
  }
}
