import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { requestFolderArchiveManifest } from "@/features/files/folder-archive";
import type { FolderArchiveEntry } from "@/lib/api";

function entry(
  id: string,
  name: string,
  entryType: "file" | "folder",
  parentId: string,
): FolderArchiveEntry {
  return {
    id,
    name,
    mimeType: entryType === "file" ? "text/plain" : null,
    entryType,
    parentId,
    sizeBytes: entryType === "file" ? 12 : 0,
    e2eeState: "legacy",
    updatedAt: "2026-08-17T00:00:00Z",
    contentVersion: "2026-08-17T00:00:00.123456Z",
    vaultGenerationId: null,
    vaultRecordVersion: null,
    vaultRecordHash: null,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("folder archive manifest", () => {
  it("requests and validates the bounded recursive manifest", async () => {
    const child = entry("child", "empty", "folder", "root");
    const fetchMock = vi.fn(async () =>
      Response.json({ rootId: "root", entries: [child], totalBytes: 0 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(requestFolderArchiveManifest("root")).resolves.toEqual({
      rootId: "root",
      entries: [child],
      totalBytes: 0,
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/files/root/archive-manifest", {
      signal: undefined,
      cache: "no-store",
    });
  });

  it("rejects duplicate or root entries in a manifest", async () => {
    const child = entry("child", "child.txt", "file", "root");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          rootId: "root",
          entries: [child, child],
          totalBytes: 24,
        }),
      ),
    );
    await expect(requestFolderArchiveManifest("root")).rejects.toThrow(
      "manifest is invalid",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          rootId: "root",
          entries: [entry("root", "root", "folder", "outside")],
          totalBytes: 0,
        }),
      ),
    );
    await expect(requestFolderArchiveManifest("root")).rejects.toThrow(
      "manifest is invalid",
    );
  });

  it("rejects manifests without an immutable content version", async () => {
    const { contentVersion: _contentVersion, ...unversioned } = entry(
      "child",
      "child.txt",
      "file",
      "root",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          rootId: "root",
          entries: [unversioned],
          totalBytes: 12,
        }),
      ),
    );

    await expect(requestFolderArchiveManifest("root")).rejects.toThrow(
      "manifest is invalid",
    );
  });

  it("keeps the folder action and archive code split behind a dynamic import", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../vault/vault-file-list.tsx"),
      "utf8",
    );

    expect(source).toContain('"Download ZIP"');
    expect(source).toMatch(
      /import\(\s*"@\/features\/files\/folder-archive"\s*\)/u,
    );
    expect(source).toContain("downloadAbortRef.current?.abort()");
    expect(source).toContain("VAULT_LOCKING_EVENT");
    expect(source).toContain("activeDownloadIdRef");
    expect(source).toContain("isUnlocked:");
    const archiveSource = readFileSync(
      resolve(import.meta.dirname, "folder-archive.ts"),
      "utf8",
    );
    expect(archiveSource).toContain("entry.contentVersion");
    expect(archiveSource).toContain("createStreamingZipDestination");
    expect(archiveSource).toContain("readEncryptedArchiveFileStream");
    expect(archiveSource).not.toContain("downloadedFiles");
    expect(archiveSource).not.toContain("new Map<string, VaultDownloadPlan>");
  });
});
