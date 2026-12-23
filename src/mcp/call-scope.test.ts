import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CallScope,
  type FolderPage,
  FolderReading,
  MAX_FOLDER_ENTRIES,
} from "@/mcp/call-scope";
import type { VaultEntry } from "@/mcp/session";

function entry(name: string, type: "file" | "folder" = "file"): VaultEntry {
  return { id: `fil_${name}`, name, type } as VaultEntry;
}

/** A folder split into pages; a cursor names the page it opens. */
function pagesOf(pages: Record<string, string[]>, order: string[]) {
  return vi.fn(async (cursor: string | null): Promise<FolderPage> => {
    const key = cursor ?? order[0];
    const next = order[order.indexOf(key) + 1] ?? null;
    return {
      entries: (pages[key] ?? []).map((name) => entry(name)),
      path: cursor === null ? "/Folder" : null,
      nextCursor: next,
    };
  });
}

const names = (entries: VaultEntry[]) => entries.map((item) => item.name);

describe("FolderReading", () => {
  it("requests each page once, however often the folder is read", async () => {
    const request = pagesOf({ a: ["2", "10"], b: ["1"] }, ["a", "b"]);
    const reading = new FolderReading(request);
    const [first, second] = await Promise.all([
      reading.read(MAX_FOLDER_ENTRIES),
      reading.read(MAX_FOLDER_ENTRIES),
    ]);
    expect(names(first.entries)).toEqual(["1", "2", "10"]);
    expect(second).toBe(first);
    expect(first).toMatchObject({ path: "/Folder", truncated: false });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("requests remembered pages along with the first one", async () => {
    const waiting: Array<() => void> = [];
    const answer = pagesOf({ a: ["1"], b: ["2"], c: ["3"] }, ["a", "b", "c"]);
    const request = vi.fn(async (cursor: string | null) => {
      await new Promise<void>((resolve) => waiting.push(resolve));
      return answer(cursor);
    });
    const read = new FolderReading(request, ["b", "c"]).read(
      MAX_FOLDER_ENTRIES,
    );
    expect(request.mock.calls.map(([cursor]) => cursor)).toEqual([
      null,
      "b",
      "c",
    ]);
    for (const resolve of waiting) resolve();
    expect(names((await read).entries)).toEqual(["1", "2", "3"]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("ignores a remembered page once the boundary before it moved", async () => {
    const request = pagesOf({ a: ["1"], old: ["wrong"], b: ["2"] }, ["a", "b"]);
    const contents = await new FolderReading(request, ["old", "older"]).read(
      MAX_FOLDER_ENTRIES,
    );
    expect(names(contents.entries)).toEqual(["1", "2"]);
  });

  it("copes with a folder that lost its later pages", async () => {
    const request = pagesOf({ a: ["1"] }, ["a"]);
    const contents = await new FolderReading(request, ["b", "c"]).read(
      MAX_FOLDER_ENTRIES,
    );
    expect(names(contents.entries)).toEqual(["1"]);
    expect(contents.truncated).toBe(false);
  });

  it("reads no further than the limit and says when there is more", async () => {
    const request = pagesOf({ a: ["1", "2"], b: ["3"] }, ["a", "b"]);
    const cut = await new FolderReading(request).read(1);
    expect(names(cut.entries)).toEqual(["1"]);
    expect(cut.truncated).toBe(true);
    const full = await new FolderReading(request).read(2);
    expect(names(full.entries)).toEqual(["1", "2"]);
    expect(full.truncated).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect((await new FolderReading(request).read(3)).truncated).toBe(false);
  });

  it("stops only when every call that follows it was aborted", () => {
    let pageSignal: AbortSignal | undefined;
    const reading = new FolderReading((_cursor, signal) => {
      pageSignal = signal;
      return new Promise(() => undefined);
    });
    const [first, second] = [new AbortController(), new AbortController()];
    reading.follow(first.signal);
    reading.follow(second.signal);
    void reading.read(MAX_FOLDER_ENTRIES);
    first.abort();
    expect(pageSignal?.aborted).toBe(false);
    second.abort();
    expect(pageSignal?.aborted).toBe(true);
  });
});

describe("CallScope", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses a listing briefly, and never past a change", async () => {
    const scope = new CallScope(false);
    const reading = new FolderReading(pagesOf({ a: ["1"] }, ["a"]));
    scope.holdReading("fil_folder", reading, 1);
    const read = reading.read(MAX_FOLDER_ENTRIES);
    expect(scope.reading("fil_folder", 1)).toBe(reading);
    expect(scope.reading("fil_folder", 2)).toBeNull();
    expect(scope.reading(null, 1)).toBeNull();
    await read;
    expect(scope.reading("fil_folder", 1)).toBe(reading);
    vi.advanceTimersByTime(2_001);
    expect(scope.reading("fil_folder", 1)).toBeNull();
  });

  it("does not reuse a listing that failed", async () => {
    const scope = new CallScope(false);
    const reading = new FolderReading(async () => {
      throw new Error("offline");
    });
    scope.holdReading(null, reading, 0);
    await expect(reading.read(MAX_FOLDER_ENTRIES)).rejects.toThrow("offline");
    expect(scope.reading(null, 0)).toBeNull();
  });

  it("asks for a plan again after a change, a failure or a while", async () => {
    const scope = new CallScope(false);
    const request = vi.fn(async () => ({ nodeId: "fil_a" }) as never);
    await scope.plan("fil_a", 0, request);
    await scope.plan("fil_a", 0, request);
    expect(request).toHaveBeenCalledTimes(1);
    await scope.plan("fil_a", 1, request);
    expect(request).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2_001);
    await scope.plan("fil_a", 1, request);
    expect(request).toHaveBeenCalledTimes(3);
    const failing = vi.fn(async () => {
      throw new Error("gone");
    });
    await expect(scope.plan("fil_b", 1, failing)).rejects.toThrow("gone");
    await expect(scope.plan("fil_b", 1, failing)).rejects.toThrow("gone");
    expect(failing).toHaveBeenCalledTimes(2);
  });
});
