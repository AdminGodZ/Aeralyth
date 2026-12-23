import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openFolderListing } from "@/features/vault/vault-folder-listing";

type Page = { entries: unknown[]; hasMore: boolean; nextCursor: string | null };

const folder = (id: string) => ({
  id,
  name: id,
  entryType: "folder",
  parentId: "top",
  e2eeState: "legacy",
});
const file = (id: string) => ({ ...folder(id), entryType: "file" });
const page = (entries: unknown[], nextCursor: string | null = null): Page => ({
  entries,
  hasMore: nextCursor !== null,
  nextCursor,
});
const names = (contents: { entries: { name: string }[] }) =>
  contents.entries.map((entry) => entry.name);

let pages: Record<string, Page>;
let fetcher = vi.fn<typeof fetch>();
const resolveMetadata = vi.fn(async () => []);

beforeEach(() => {
  fetcher = vi.fn(async (input) => {
    const cursor = new URL(String(input), "http://app").searchParams.get(
      "cursor",
    );
    return Response.json({
      breadcrumbs: [{ id: "top", name: "Top", e2eeState: "legacy" }],
      ...pages[cursor ?? "first"],
    });
  });
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

describe("openFolderListing", () => {
  it("stops reading subfolders at the first page that reaches a file", async () => {
    pages = {
      first: page([folder("b"), folder("a10"), folder("a2")], "second"),
      second: page([folder("c"), file("d.txt")], "third"),
      third: page([file("e.txt")]),
    };
    const listing = openFolderListing("top", resolveMetadata);
    expect(listing.settledFolders).toBeNull();

    const folders = await listing.folders;
    expect(names(folders)).toEqual(["a2", "a10", "b", "c"]);
    expect(folders.path).toEqual([{ id: "top", name: "Top" }]);
    expect(listing.settledFolders).toBe(folders);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("continues to the full listing without reading a page twice", async () => {
    pages = {
      first: page([folder("a"), file("b.txt")], "second"),
      second: page([file("c.txt")]),
    };
    const listing = openFolderListing("top", resolveMetadata);
    // Asking for everything before the subfolders arrived shares their page.
    const all = await listing.all();

    expect(names(all)).toEqual(["a", "b.txt", "c.txt"]);
    expect(names(await listing.folders)).toEqual(["a"]);
    await expect(listing.all()).resolves.toBe(all);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects both reads when the folder is gone", async () => {
    fetcher.mockImplementation(async () => new Response(null, { status: 404 }));
    const listing = openFolderListing("top", resolveMetadata);

    await expect(listing.folders).rejects.toThrow(
      "This folder no longer exists.",
    );
    await expect(listing.all()).rejects.toThrow(
      "This folder no longer exists.",
    );
    expect(listing.settledFolders).toBeNull();
  });
});
