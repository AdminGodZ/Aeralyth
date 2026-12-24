import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  VaultResumeResult,
  VaultSetupResult,
} from "@/features/vault/vault-messages";
import {
  METADATA_CACHE_DATABASE,
  VAULT_RESUME_SESSION_STORE,
} from "@/features/vault/vault-resume-store";
import {
  createVault,
  request,
  send,
  startVaultWorker,
  TEST_PASSWORD,
  type TestVault,
} from "@/features/vault/worker-test-harness";

const SESSION_ID = `vrs_${"A".repeat(24)}`;
const SESSION_SECRET = "session-secret-of-this-sign-in-0123456789";

type StoredRecord = Record<string, unknown>;

/** The few parts of IndexedDB the worker uses, kept in memory. */
class MemoryDatabase {
  readonly records = new Map<string, StoredRecord>();
  readonly names = new Set<string>();

  readonly factory = {
    databases: async () => [...this.names].map((name) => ({ name })),
    open: (name: string) => {
      this.names.add(name);
      const database = Object.assign(new EventTarget(), {
        objectStoreNames: { contains: () => true },
        close: () => undefined,
        transaction: (store: string) => this.transaction(store),
      });
      return this.settled(database);
    },
  };

  private transaction(store: string) {
    const records = store === VAULT_RESUME_SESSION_STORE ? this.records : null;
    const transaction = Object.assign(new EventTarget(), {
      objectStore: () => ({
        get: (key: string) => this.settled(records?.get(key)),
        put: (value: StoredRecord) => {
          records?.set(String(value.sessionId), structuredClone(value));
        },
        delete: (key: string) => {
          records?.delete(key);
        },
        openCursor: () => this.cursor(records ?? new Map()),
      }),
    });
    setTimeout(() => transaction.dispatchEvent(new Event("complete")), 5);
    return transaction;
  }

  private cursor(records: Map<string, StoredRecord>) {
    const keys = [...records.keys()];
    const result = Object.assign(new EventTarget(), {
      result: null as unknown,
    });
    const advance = () => {
      const key = keys.shift();
      result.result =
        key === undefined
          ? null
          : {
              value: records.get(key),
              delete: () => records.delete(key),
              continue: () => queueMicrotask(advance),
            };
      result.dispatchEvent(new Event("success"));
    };
    queueMicrotask(advance);
    return result;
  }

  private settled(result: unknown) {
    const settled = Object.assign(new EventTarget(), { result });
    queueMicrotask(() => settled.dispatchEvent(new Event("success")));
    return settled;
  }
}

const storage = new MemoryDatabase();
let vault: TestVault;

beforeAll(async () => {
  // A browser that kept its unlocked state before this format existed.
  storage.names.add(METADATA_CACHE_DATABASE);
  storage.records.set("vrs_earlier", {
    sessionId: "vrs_earlier",
    rootKey: "a key object",
    expiresAt: Date.now() + 60_000,
  });
  vi.stubGlobal("indexedDB", storage.factory);
  await startVaultWorker();
  await vi.waitFor(() => expect(storage.records.size).toBe(0));
  vault = await createVault();
}, 60_000);

afterEach(async () => {
  await send({ type: "lock" });
  storage.records.clear();
});

async function unlock(): Promise<void> {
  await send({
    type: "unlock",
    password: TEST_PASSWORD,
    material: vault.material,
  });
}

function persist(): Promise<unknown> {
  return request({
    type: "persistSession",
    sessionId: SESSION_ID,
    sessionBinding: SESSION_SECRET,
    vaultVersion: 1,
    expiresAt: Date.now() + 30 * 60_000,
  });
}

function resume(sessionBinding = SESSION_SECRET): Promise<VaultResumeResult> {
  return send<VaultResumeResult>({
    type: "resume",
    sessionId: SESSION_ID,
    sessionBinding,
    material: vault.material,
  });
}

/** A reload: the worker starts without keys, the browser keeps its records. */
async function reload(): Promise<StoredRecord> {
  const stored = structuredClone(storage.records.get(SESSION_ID));
  await send({ type: "lock" });
  if (!stored) throw new Error("No resume record was written.");
  storage.records.set(SESSION_ID, stored);
  return stored;
}

function bytesOf(value: unknown): Uint8Array[] {
  if (value instanceof ArrayBuffer) return [new Uint8Array(value)];
  if (ArrayBuffer.isView(value)) {
    return [new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
  }
  return [];
}

describe("the record that keeps a vault unlocked across reloads", () => {
  it("opens the vault again during the same sign-in session", async () => {
    await unlock();
    await persist();
    await reload();
    await expect(resume()).resolves.toMatchObject({ resumed: true });
    await expect(
      send<VaultSetupResult>({
        type: "startEncryption",
        input: {
          parentId: null,
          entryType: "folder",
          name: "Still open",
          mimeType: null,
          plaintextBytes: 0,
          lastModified: 1,
        },
      }),
    ).resolves.toBeTruthy();

    // It can be written again from a resumed session.
    await persist();
    await reload();
    await expect(resume()).resolves.toMatchObject({ resumed: true });
  }, 60_000);

  it("holds no usable key by itself", async () => {
    await unlock();
    await persist();
    const stored = await reload();

    expect(Object.keys(stored).sort()).toEqual([
      "expiresAt",
      "identityFingerprint",
      "salt",
      "sealedRoot",
      "sessionId",
      "vaultVersion",
    ]);
    const root = Buffer.from(vault.root).toString("hex");
    for (const value of Object.values(stored)) {
      expect(value).not.toBeInstanceOf(CryptoKey);
      for (const bytes of bytesOf(value)) {
        expect(Buffer.from(bytes).toString("hex")).not.toContain(root);
      }
    }
    expect(JSON.stringify(stored)).not.toContain(SESSION_SECRET);
  }, 60_000);

  it("does not open in another sign-in session, and is then removed", async () => {
    await unlock();
    await persist();
    await reload();
    await expect(resume(`${SESSION_SECRET}-other`)).resolves.toEqual({
      resumed: false,
    });
    expect(storage.records.size).toBe(0);
    await expect(persist()).rejects.toMatchObject({ code: "VAULT_LOCKED" });
  }, 60_000);

  it("refuses a record that was changed or has run out", async () => {
    for (const change of [
      (record: StoredRecord) => {
        const sealed = new Uint8Array(record.sealedRoot as ArrayBuffer).slice();
        sealed[0] ^= 1;
        return { ...record, sealedRoot: sealed.buffer };
      },
      (record: StoredRecord) => ({ ...record, expiresAt: Date.now() - 1 }),
      (record: StoredRecord) => ({ ...record, vaultVersion: 2 }),
    ]) {
      await unlock();
      await persist();
      storage.records.set(SESSION_ID, change(await reload()));
      await expect(resume()).resolves.toEqual({ resumed: false });
      expect(storage.records.size).toBe(0);
    }
  }, 60_000);

  it("is removed when the vault locks", async () => {
    await unlock();
    await persist();
    expect(storage.records.size).toBe(1);
    await send({ type: "lock" });
    expect(storage.records.size).toBe(0);
  }, 60_000);
});
