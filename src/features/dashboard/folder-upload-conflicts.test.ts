import { describe, expect, it, vi } from "vitest";

import {
  resolveFolderUploadConflicts,
  UPLOAD_TREE_REQUEST_CONCURRENCY,
  type UploadTreeEntry,
} from "@/features/dashboard/folder-upload-conflicts";

function entry(
  id: string,
  name: string,
  entryType: "file" | "folder",
): UploadTreeEntry {
  return { id, name, entryType, e2eeState: "encrypted" };
}

describe("resolveFolderUploadConflicts", () => {
  it("stops traversal when the selected root folder does not exist", async () => {
    const loadChildren = vi.fn(async () => []);

    const resolution = await resolveFolderUploadConflicts({
      relativePaths: ["project/src/main.ts", "project/README.md"],
      parentFolderId: null,
      loadChildren,
    });

    expect(resolution.existingFolders.size).toBe(0);
    expect(resolution.replacementFiles.size).toBe(0);
    expect(loadChildren).toHaveBeenCalledOnce();
    expect(loadChildren).toHaveBeenCalledWith(null);
  });

  it("finds same-path files while leaving new and omitted files alone", async () => {
    const children = new Map<string, UploadTreeEntry[]>([
      ["root", [entry("folder-project", "project", "folder")]],
      [
        "folder-project",
        [
          entry("folder-src", "src", "folder"),
          entry("file-readme", "README.md", "file"),
          entry("file-omitted", "keep.txt", "file"),
        ],
      ],
      ["folder-src", [entry("file-main", "main.ts", "file")]],
    ]);

    const resolution = await resolveFolderUploadConflicts({
      relativePaths: [
        "project/src/main.ts",
        "project/README.md",
        "project/new.txt",
      ],
      parentFolderId: "root",
      loadChildren: async (parentId) => children.get(parentId ?? "") ?? [],
    });

    expect(Array.from(resolution.existingFolders.keys())).toEqual([
      "project",
      "project/src",
    ]);
    expect(resolution.conflictPaths).toEqual([
      "project/README.md",
      "project/src/main.ts",
    ]);
    expect(resolution.replacementFiles.has("project/new.txt")).toBe(false);
    expect(
      Array.from(resolution.replacementFiles.values(), ({ id }) => id).sort(),
    ).toEqual(["file-main", "file-readme"]);
  });

  it("matches existing paths case-insensitively", async () => {
    const resolution = await resolveFolderUploadConflicts({
      relativePaths: ["Project/README.md"],
      parentFolderId: null,
      loadChildren: async (parentId) =>
        parentId === null
          ? [entry("folder-project", "project", "folder")]
          : [entry("file-readme", "readme.MD", "file")],
    });

    expect(resolution.replacementFiles.get("Project/README.md")?.id).toBe(
      "file-readme",
    );
  });

  it("rejects file and folder type collisions", async () => {
    await expect(
      resolveFolderUploadConflicts({
        relativePaths: ["project/main.ts"],
        parentFolderId: null,
        loadChildren: async () => [entry("file-project", "project", "file")],
      }),
    ).rejects.toThrow("already exists as a different item type");
  });

  it("rejects ambiguous existing duplicate names", async () => {
    await expect(
      resolveFolderUploadConflicts({
        relativePaths: ["project/main.ts"],
        parentFolderId: null,
        loadChildren: async () => [
          entry("folder-one", "project", "folder"),
          entry("folder-two", "Project", "folder"),
        ],
      }),
    ).rejects.toThrow("More than one existing item matches");
  });

  it("lists every existing folder once, a bounded number side by side", async () => {
    const projectCount = UPLOAD_TREE_REQUEST_CONCURRENCY * 3;
    const projects = Array.from({ length: projectCount }, (_, index) =>
      entry(`project-${String(index)}`, `project-${String(index)}`, "folder"),
    );
    let activeLoads = 0;
    let maximumActiveLoads = 0;
    const listed: Array<string | null> = [];

    const resolution = await resolveFolderUploadConflicts({
      relativePaths: projects.flatMap((_, index) => [
        `project-${String(index)}/src/main.ts`,
        `project-${String(index)}/src/other.ts`,
        `project-${String(index)}/README.md`,
      ]),
      parentFolderId: null,
      loadChildren: async (parentId) => {
        listed.push(parentId);
        activeLoads += 1;
        maximumActiveLoads = Math.max(maximumActiveLoads, activeLoads);
        await new Promise((resolve) => setTimeout(resolve, 1));
        activeLoads -= 1;

        if (parentId === null) return projects;
        if (parentId.startsWith("project-")) {
          return [entry(`src-for-${parentId}`, "src", "folder")];
        }
        return [];
      },
    });

    expect(resolution.existingFolders.size).toBe(projectCount * 2);
    expect(maximumActiveLoads).toBe(UPLOAD_TREE_REQUEST_CONCURRENCY);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).toHaveLength(1 + projectCount * 2);
  });

  it("descends one branch while a sibling folder is still being listed", async () => {
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const listed: Array<string | null> = [];
    const resolving = resolveFolderUploadConflicts({
      relativePaths: ["slow/file.txt", "fast/deep/file.txt"],
      parentFolderId: null,
      loadChildren: async (parentId) => {
        listed.push(parentId);
        if (parentId === null) {
          return [
            entry("slow", "slow", "folder"),
            entry("fast", "fast", "folder"),
          ];
        }
        if (parentId === "slow") await slow;
        return parentId === "fast" ? [entry("deep", "deep", "folder")] : [];
      },
    });

    await vi.waitFor(() => expect(listed).toContain("deep"));
    releaseSlow();
    expect((await resolving).existingFolders.size).toBe(3);
  });

  it("stops listing further folders once a conflict decided the upload", async () => {
    const projects = Array.from({ length: 40 }, (_, index) =>
      entry(`project-${String(index)}`, `project-${String(index)}`, "folder"),
    );
    const loadChildren = vi.fn(async (parentId: string | null) => {
      if (parentId === null) return projects;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return [entry(`src-${parentId}`, "src", "file")];
    });

    await expect(
      resolveFolderUploadConflicts({
        relativePaths: projects.map(({ name }) => `${name}/src/main.ts`),
        parentFolderId: null,
        loadChildren,
      }),
    ).rejects.toThrow("already exists as a different item type");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(loadChildren.mock.calls.length).toBeLessThanOrEqual(
      1 + UPLOAD_TREE_REQUEST_CONCURRENCY * 2,
    );
  });
});
