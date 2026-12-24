import { beforeEach, describe, expect, it, vi } from "vitest";

import { VaultApiError } from "@/features/vault/vault-api";
import { VaultWorkerError } from "@/features/vault/vault-client";
import {
  isMoveDrag,
  MOVE_DRAG_TYPE,
  readMoveDrag,
} from "@/features/vault/vault-move-drag";

const api = vi.hoisted(() => ({
  getVaultDownloadPlan: vi.fn(),
  publishVaultMove: vi.fn(),
}));
const sync = vi.hoisted(() => ({ enqueueShareDirectorySync: vi.fn() }));

vi.mock("@/features/vault/vault-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/vault/vault-api")>()),
  ...api,
}));
vi.mock("@/features/vault/share-directory-sync", () => sync);

const { moveVaultNode } = await import("@/features/vault/vault-move");

function plan(recordHash: string, share: unknown = null) {
  return {
    nodeId: "fol_node",
    entryType: "folder",
    recordVersion: 2,
    recordHash,
    share,
  };
}

function published(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "fol_node",
    generationNumber: 1,
    generationId: "gen",
    recordVersion: 3,
    recordHash: "next",
    shareSyncRequired: false,
    ...overrides,
  };
}

function moved() {
  return {
    record: { wrappers: [] },
    recordVersion: 3,
    recordHash: "next",
    manifest: { name: "Photos", parentId: "fol_target" },
  };
}

describe("moveVaultNode", () => {
  const client = { moveNode: vi.fn(), forgetMove: vi.fn() };
  const openNode = vi.fn();
  const dependencies = {
    client: client as never,
    csrfToken: "csrf",
    openNode,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    openNode.mockResolvedValue({});
    client.moveNode.mockResolvedValue(moved());
    client.forgetMove.mockResolvedValue(undefined);
    api.getVaultDownloadPlan.mockResolvedValue(plan("head"));
    api.publishVaultMove.mockResolvedValue(published());
  });

  it("opens both folders and publishes the record re-wrapped for the destination", async () => {
    const result = await moveVaultNode(dependencies, "fol_node", "fol_target");

    expect(openNode).toHaveBeenCalledWith("fol_node", plan("head"), undefined);
    expect(openNode).toHaveBeenCalledWith("fol_target", undefined, undefined);
    expect(client.moveNode).toHaveBeenCalledWith({
      plan: plan("head"),
      parentId: "fol_target",
    });
    expect(api.publishVaultMove).toHaveBeenCalledWith(
      "csrf",
      "fol_node",
      moved().record,
      undefined,
    );
    expect(result.published.recordHash).toBe("next");
    expect(client.forgetMove).not.toHaveBeenCalled();
    expect(sync.enqueueShareDirectorySync).not.toHaveBeenCalled();
  });

  it("moves to the top level without opening a destination", async () => {
    await moveVaultNode(dependencies, "fol_node", null);

    expect(openNode).toHaveBeenCalledTimes(1);
    expect(client.moveNode).toHaveBeenCalledWith({
      plan: plan("head"),
      parentId: null,
    });
  });

  it("refuses to move a folder into itself before any request", async () => {
    await expect(
      moveVaultNode(dependencies, "fol_node", "fol_node"),
    ).rejects.toThrow("A folder cannot be moved into itself.");
    expect(api.getVaultDownloadPlan).not.toHaveBeenCalled();
  });

  it("refuses items shared with the user", async () => {
    api.getVaultDownloadPlan.mockResolvedValue(plan("head", { shareId: "s" }));

    await expect(
      moveVaultNode(dependencies, "fol_node", "fol_target"),
    ).rejects.toThrow("Only the owner can move this item.");
    expect(client.moveNode).not.toHaveBeenCalled();
  });

  it("reopens an evicted folder key and builds the record again", async () => {
    client.moveNode
      .mockRejectedValueOnce(
        new VaultWorkerError(
          "Unlock the destination folder first:fol_target",
          "PARENT_KEY_REQUIRED",
        ),
      )
      .mockResolvedValueOnce(moved());

    await moveVaultNode(dependencies, "fol_node", "fol_target");

    expect(openNode).toHaveBeenLastCalledWith(
      "fol_target",
      undefined,
      undefined,
    );
    expect(client.moveNode).toHaveBeenCalledTimes(2);
  });

  it("rebuilds once on a head that moved", async () => {
    api.getVaultDownloadPlan
      .mockResolvedValueOnce(plan("stale"))
      .mockResolvedValueOnce(plan("fresh"));
    api.publishVaultMove
      .mockRejectedValueOnce(
        new VaultApiError("node head changed; regenerate the record", 409),
      )
      .mockResolvedValueOnce(published());

    await moveVaultNode(dependencies, "fol_node", "fol_target");

    expect(client.moveNode).toHaveBeenLastCalledWith({
      plan: plan("fresh"),
      parentId: "fol_target",
    });
  });

  it("reads the item again when the worker has seen a newer record", async () => {
    client.moveNode
      .mockRejectedValueOnce(new VaultWorkerError("older", "OUTDATED_RECORD"))
      .mockResolvedValueOnce(moved());

    await moveVaultNode(dependencies, "fol_node", "fol_target", undefined, {
      plan: plan("ahead") as never,
    });

    expect(client.moveNode.mock.calls.map(([input]) => input.plan)).toEqual([
      plan("ahead"),
      plan("head"),
    ]);
    // Nothing was built, so there is no move to take back.
    expect(client.forgetMove).not.toHaveBeenCalled();
  });

  it("uses plans read ahead for the first attempt only", async () => {
    const ahead = {
      plan: plan("ahead") as never,
      destinationPlan: { nodeId: "fol_target" } as never,
    };
    api.publishVaultMove
      .mockRejectedValueOnce(
        new VaultApiError("node head changed; regenerate the record", 409),
      )
      .mockResolvedValueOnce(published());

    await moveVaultNode(
      dependencies,
      "fol_node",
      "fol_target",
      undefined,
      ahead,
    );

    expect(openNode.mock.calls).toEqual([
      ["fol_node", ahead.plan, undefined],
      ["fol_target", ahead.destinationPlan, undefined],
      ["fol_node", plan("head"), undefined],
      ["fol_target", undefined, undefined],
    ]);
    expect(api.getVaultDownloadPlan).toHaveBeenCalledOnce();
  });

  it("takes a move back that was not published", async () => {
    const controller = new AbortController();
    api.publishVaultMove.mockRejectedValueOnce(new TypeError("offline"));
    await expect(
      moveVaultNode(dependencies, "fol_node", "fol_target"),
    ).rejects.toThrow("offline");

    client.moveNode.mockImplementationOnce(async () => {
      controller.abort();
      return moved();
    });
    await expect(
      moveVaultNode(dependencies, "fol_node", "fol_target", controller.signal),
    ).rejects.toThrow();
    expect(api.publishVaultMove).toHaveBeenCalledOnce();

    expect(client.forgetMove.mock.calls).toEqual([
      ["fol_node", 3],
      ["fol_node", 3],
    ]);
  });

  it("queues a share directory sync inside a shared folder", async () => {
    api.publishVaultMove.mockResolvedValue(
      published({ shareSyncRequired: true }),
    );

    await moveVaultNode(dependencies, "fol_node", "fol_target");

    expect(sync.enqueueShareDirectorySync).toHaveBeenCalledWith({
      csrfToken: "csrf",
      client,
      job: expect.objectContaining({ nodeId: "fol_node", entryType: "folder" }),
    });
  });

  it.each([
    [
      new VaultApiError(
        "Items can't be moved into or out of a shared folder yet. Stop sharing the folder first, then move the items.",
        409,
      ),
      "Items can't be moved into or out of a shared folder yet. Stop sharing the folder first, then move the items.",
    ],
    [
      new VaultApiError("tree operation is still processing", 409),
      "A large delete or restore is still running. Try again when it finishes.",
    ],
    [
      new VaultApiError(
        "a share epoch rotation is publishing; regenerate after it completes",
        409,
      ),
      "Sharing for this item is being updated. Try moving it again in a moment.",
    ],
    [new VaultApiError("", 404), "This item no longer exists."],
  ])("explains %s", async (failure, message) => {
    api.publishVaultMove.mockRejectedValue(failure);

    await expect(
      moveVaultNode(dependencies, "fol_node", "fol_target"),
    ).rejects.toThrow(message);
  });
});

describe("move drag data", () => {
  function dataTransfer(values: Record<string, string>) {
    return {
      types: Object.keys(values),
      getData: (type: string) => values[type] ?? "",
    };
  }

  it("reads the dragged ids only from the private type", () => {
    const drag = dataTransfer({ [MOVE_DRAG_TYPE]: '["fol_a","fil_b"]' });
    expect(isMoveDrag(drag)).toBe(true);
    expect(readMoveDrag(drag)).toEqual(["fol_a", "fil_b"]);
  });

  it("ignores files from the computer and malformed payloads", () => {
    expect(isMoveDrag(dataTransfer({ Files: "" }))).toBe(false);
    expect(readMoveDrag(dataTransfer({ "text/plain": "fol_a" }))).toBeNull();
    expect(readMoveDrag(dataTransfer({ [MOVE_DRAG_TYPE]: "{" }))).toBeNull();
    expect(readMoveDrag(dataTransfer({ [MOVE_DRAG_TYPE]: "[]" }))).toBeNull();
    expect(readMoveDrag(dataTransfer({ [MOVE_DRAG_TYPE]: "[1]" }))).toBeNull();
    expect(readMoveDrag(null)).toBeNull();
  });
});
