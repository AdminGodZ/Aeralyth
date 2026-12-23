import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VaultDownloadPlan } from "@/features/vault/protocol";
import { MovePreparation } from "@/features/vault/vault-move-preparation";

let live = true;
let changed = new Set<string | null>();
let requests: string[] = [];
let failures = 0;
let signals: AbortSignal[] = [];
const getDownloadPlans = vi.fn(async (nodeIds: readonly string[]) =>
  nodeIds.map((nodeId) =>
    nodeId === "unreadable"
      ? new Error("gone")
      : ({ nodeId } as VaultDownloadPlan),
  ),
);
let preparation: MovePreparation;

beforeEach(() => {
  vi.useFakeTimers();
  live = true;
  changed = new Set();
  requests = [];
  failures = 0;
  signals = [];
  getDownloadPlans.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const query = new URL(input, "http://app").searchParams;
      const folderId = query.get("folder");
      const cursor = query.get("cursor");
      requests.push(`${folderId ?? "root"}${cursor ? ` ${cursor}` : ""}`);
      if (init?.signal) signals.push(init.signal);
      if (failures > 0) {
        failures -= 1;
        return new Response(null, { status: 500 });
      }
      const name = cursor ? "second.txt" : "first.txt";
      return Response.json({
        breadcrumbs: [],
        entries: [{ id: name, name, entryType: "file", e2eeState: "legacy" }],
        hasMore: !cursor,
        nextCursor: cursor ? null : "next",
      });
    }),
  );
  preparation = new MovePreparation(
    async () => [],
    getDownloadPlans,
    (folderId) => () => live && !changed.has(folderId),
  );
});
afterEach(() => {
  preparation.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MovePreparation", () => {
  it("has the move's reads done once the visitor rests on a folder", async () => {
    await preparation.folder("target").folders;
    expect(preparation.settledFolders("target")).not.toBeNull();
    preparation.rest(["one", "two"], "target");
    await vi.advanceTimersByTimeAsync(199);
    expect(requests).toEqual(["target"]);
    await vi.advanceTimersByTimeAsync(1);

    const { destination, plans } = await preparation.ready(
      ["one", "two"],
      "target",
    );
    expect(destination.entries.map((entry) => entry.name)).toEqual([
      "first.txt",
      "second.txt",
    ]);
    expect([...plans.keys()]).toEqual(["one", "two", "target"]);
    expect(requests).toEqual(["target", "target next"]);
    expect(getDownloadPlans).toHaveBeenCalledExactlyOnceWith([
      "one",
      "two",
      "target",
    ]);
  });

  it("only reads the rest of the folder the visitor stayed on", async () => {
    await preparation.folder("passed").folders;
    preparation.rest(["one"], "passed");
    await preparation.folder("target").folders;
    preparation.rest(["one"], "target");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requests).toEqual(["passed", "target", "target next"]);
  });

  it("stops paging through a large folder the visitor left", async () => {
    await preparation.folder("large").folders;
    preparation.rest(["one"], "large");
    vi.advanceTimersByTime(200);
    preparation.leave();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    // Coming back reads it again; a folder that was read in full is kept.
    requests = [];
    await preparation.folder("large").folders;
    preparation.rest(["one"], "large");
    await vi.advanceTimersByTimeAsync(1_000);
    preparation.leave();
    await preparation.ready(["one"], "large");
    expect(requests).toEqual(["large", "large next"]);
  });

  it("reads a folder again after a change to it", async () => {
    await preparation.ready(["one"], "target");
    changed.add("target");
    expect(preparation.settledFolders("target")).toBeNull();
    requests = [];
    await preparation.ready(["one"], "target");

    expect(requests).toEqual(["target", "target next"]);
    // Plans may go stale: the move itself retries against a fresh one.
    expect(getDownloadPlans).toHaveBeenCalledOnce();
  });

  it("reads a destination once more when it changed while it was read", async () => {
    const reading = preparation.ready(["one"], "target");
    await preparation.folder("target").folders;
    changed.add("target");
    setTimeout(() => changed.delete("target"), 0);
    await vi.advanceTimersByTimeAsync(1);
    await reading;

    expect(requests.filter((request) => request === "target")).toHaveLength(2);
  });

  it("reads nothing ahead while the event stream is down", async () => {
    live = false;
    preparation.prefetch("target");
    expect(requests).toEqual([]);
    await preparation.folder("target").folders;
    preparation.rest(["one"], "target");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toEqual(["target"]);
    expect(getDownloadPlans).not.toHaveBeenCalled();
  });

  it("leaves out unreadable plans and does not keep a failed listing", async () => {
    failures = 1;
    await expect(
      preparation.ready(["unreadable", "one"], null),
    ).rejects.toThrow("The folder could not be opened.");
    const { plans } = await preparation.ready(["unreadable", "one"], null);

    expect([...plans.keys()]).toEqual(["one"]);
    expect(requests).toEqual(["root", "root", "root next"]);
  });

  it("cancels and forgets everything when cleared", async () => {
    await preparation.ready(["one"], "target");
    preparation.rest(["one"], "target");
    preparation.clear();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(preparation.settledFolders("target")).toBeNull();
    requests = [];
    await preparation.ready(["one"], "target");
    expect(requests).toEqual(["target", "target next"]);
    expect(getDownloadPlans).toHaveBeenCalledTimes(2);
  });
});
