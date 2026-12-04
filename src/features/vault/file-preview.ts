import { readEncryptedFileBlob } from "@/features/vault/encrypted-download";
import type { VaultManifest } from "@/features/vault/protocol";
import { getVaultDownloadPlan } from "@/features/vault/vault-api";
import type { VaultCryptoClient } from "@/features/vault/vault-client";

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

/** How a file can be shown in the browser, or null when it only downloads. */
export function previewKindOf(
  name: string,
  mimeType: string | null,
): PreviewKind | null {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/") || TEXT_MIME_TYPES.has(mime)) return "text";

  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const extension = dot > 0 ? lower.slice(dot + 1) : "";
  if (extension in EXTENSION_KINDS) return EXTENSION_KINDS[extension];
  if (TEXT_EXTENSIONS.has(extension) || TEXT_NAMES.has(lower)) return "text";
  return null;
}

export function canPreview(
  kind: PreviewKind | null,
  sizeBytes: number,
): kind is PreviewKind {
  return kind !== null && sizeBytes <= MAX_PREVIEW_BYTES[kind];
}

/**
 * The blob type a preview renders with. Text always renders as plain text, so
 * an HTML or SVG file shown as text never becomes a document of this site.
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
    default:
      return mimeType ?? "application/octet-stream";
  }
}

export type PreviewSource = {
  id: string;
  e2eeState: "legacy" | "staged" | "encrypted";
};

export type PreviewVault = {
  client: VaultCryptoClient | null;
  openNode(
    nodeId: string,
    plan?: Awaited<ReturnType<typeof getVaultDownloadPlan>>,
    signal?: AbortSignal,
  ): Promise<VaultManifest>;
};

/** Reads a whole file into memory, decrypting it when it is encrypted. */
export async function readFileForPreview(
  entry: PreviewSource,
  vault: PreviewVault,
  {
    signal,
    onProgress,
  }: { signal?: AbortSignal; onProgress?(value: number): void } = {},
): Promise<{ blob: Blob; mimeType: string | null }> {
  if (entry.e2eeState === "encrypted") {
    if (!vault.client) throw new Error("Unlock the vault to open this file.");
    const plan = await getVaultDownloadPlan(entry.id, signal);
    const manifest = await vault.openNode(entry.id, plan, signal);
    const blob = await readEncryptedFileBlob({
      plan,
      manifest,
      client: vault.client,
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
