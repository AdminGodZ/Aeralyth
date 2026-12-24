import { beforeAll, describe, expect, it, vi } from "vitest";

import type { VaultDownloadPlan } from "@/features/vault/protocol";
import type {
  VaultMetadataOpenResult,
  VaultRenameResult,
} from "@/features/vault/vault-messages";
import { METADATA_CACHE_STORE } from "@/features/vault/vault-resume-store";
import {
  createVault,
  encryptNode,
  ownerPlan,
  request,
  send,
  startVaultWorker,
  TEST_PASSWORD,
  type TestVault,
} from "@/features/vault/worker-test-harness";

type StoredRecord = { key: string; nodeId: string };

/** The metadata store of IndexedDB, kept in memory across reloads. */
const stored = new Map<string, StoredRecord>();

function settled(result: unknown) {
  const target = Object.assign(new EventTarget(), { result });
  queueMicrotask(() => target.dispatchEvent(new Event("success")));
  return target;
}

function transaction(name: string) {
  const records = name === METADATA_CACHE_STORE ? stored : new Map();
  const target = Object.assign(new EventTarget(), {
    objectStore: () => ({
      get: (key: string) => settled(records.get(key)),
      put: (value: StoredRecord) => records.set(value.key, value),
      delete: (key: string) => records.delete(key),
      openCursor: () => settled(null),
    }),
  });
  setTimeout(() => target.dispatchEvent(new Event("complete")), 2);
  return target;
}

let vault: TestVault;

beforeAll(async () => {
  vi.stubGlobal("indexedDB", {
    databases: async () => [],
    open: () => settled(Object.assign(new EventTarget(), { transaction })),
  });
  await startVaultWorker();
  vault = await createVault();
  // The stored names are only used once a vault has been unlocked.
  await reload();
}, 60_000);

/** A reload: the worker loses its memory, the browser keeps its records. */
async function reload(): Promise<void> {
  await send({ type: "lock" });
  await send({
    type: "unlock",
    password: TEST_PASSWORD,
    material: vault.material,
  });
}

/** The owner's plans for a file and for its next version. */
async function twoVersions(): Promise<{
  older: VaultDownloadPlan;
  newer: VaultDownloadPlan;
}> {
  const { complete } = await encryptNode({
    parentId: null,
    entryType: "file",
    name: "first name.txt",
    plaintext: new TextEncoder().encode("contents"),
  });
  const older = await ownerPlan(vault, complete, "file");
  const renamed = await send<VaultRenameResult>({
    type: "renameNode",
    input: { plan: older, name: "second name.txt" },
  });
  const newer = await ownerPlan(vault, complete, "file", renamed.record);
  return { older, newer };
}

async function list(plan: VaultDownloadPlan): Promise<string | undefined> {
  const { results } = (await request({
    type: "openMetadataPlans",
    plans: [plan],
    concurrency: 1,
    priorityCount: 0,
  })) as { results: VaultMetadataOpenResult[] };
  const [result] = results;
  return result.status === "ready" ? result.manifest.name : result.error;
}

async function outdated(plan: VaultDownloadPlan): Promise<string[]> {
  const { nodeIds } = await request({
    type: "findOutdated",
    references: [{ ...plan, parentId: null, access: "owned" }],
  });
  return nodeIds as string[];
}

/** Waits for the entry the worker writes once the listing is done. */
function storedEntry(plan: VaultDownloadPlan): Promise<StoredRecord> {
  return vi.waitFor(
    () => {
      const entry = [...stored.values()].find(
        ({ nodeId }) => nodeId === plan.nodeId,
      );
      if (!entry) throw new Error("Nothing was stored yet.");
      return entry;
    },
    { timeout: 3000 },
  );
}

const download = (plan: VaultDownloadPlan) =>
  send({ type: "startDecryption", plan, anyOrder: false });

describe("an older version of an item", () => {
  it("is not downloaded or changed after a newer one was opened", async () => {
    const { older, newer } = await twoVersions();
    await download(older);
    expect(await list(newer)).toBe("second name.txt");
    expect(await outdated(newer)).toEqual([]);

    for (const attempt of [
      download(older),
      send({ type: "renameNode", input: { plan: older, name: "third" } }),
    ]) {
      await expect(attempt).rejects.toMatchObject({ code: "OUTDATED_RECORD" });
    }
    await expect(download(newer)).resolves.toBeTruthy();

    // A listing still shows it, and can say that it is older.
    expect(await list(older)).toBe("first name.txt");
    expect(await outdated(older)).toEqual([older.nodeId]);
  }, 60_000);

  it("is still noticed after a reload, until it is accepted", async () => {
    const { older, newer } = await twoVersions();
    await list(newer);
    const kept = await storedEntry(newer);

    await reload();
    expect(await outdated(older)).toEqual([older.nodeId]);
    expect(await outdated(newer)).toEqual([]);
    // Listing the older version does not replace what the browser remembers.
    await list(older);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await storedEntry(newer)).toBe(kept);
    expect(await outdated(older)).toEqual([older.nodeId]);
    // Someone who restored a backup can go on working with it.
    await expect(download(older)).resolves.toBeTruthy();

    await send({ type: "acceptOutdated", nodeIds: [older.nodeId] });
    expect(await outdated(older)).toEqual([]);
    await list(older);
    await storedEntry(older);
    expect(await outdated(older)).toEqual([]);
    expect(await outdated(newer)).toEqual([]);
  }, 60_000);

  it("is noticed when only its newer name came from the browser's cache", async () => {
    const { older, newer } = await twoVersions();
    await list(newer);
    await storedEntry(newer);
    await reload();
    const reference = (plan: VaultDownloadPlan) => ({
      ...plan,
      parentId: null,
      access: "owned",
    });
    const { results } = await request({
      type: "getCachedMetadata",
      references: [reference(newer)],
    });
    expect(results).toHaveLength(1);
    await expect(download(older)).rejects.toMatchObject({
      code: "OUTDATED_RECORD",
    });
  }, 60_000);
});
