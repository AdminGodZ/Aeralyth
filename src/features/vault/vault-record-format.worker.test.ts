import { beforeAll, describe, expect, it, vi } from "vitest";

import { decodeBootstrap } from "@/features/vault/cbor";
import {
  VAULT_FORMAT_VERSION,
  VAULT_MANIFEST_PADDING_BYTES,
  VAULT_PADDED_RECORD_VERSION,
} from "@/features/vault/protocol";
import type {
  VaultOpenPlanResult,
  VaultRenameResult,
} from "@/features/vault/vault-messages";
import {
  createVault,
  encryptNode,
  ownerPlan,
  send,
  startVaultWorker,
  type TestVault,
} from "@/features/vault/worker-test-harness";

const written = vi.hoisted(() => ({ version: 1, rawNames: false }));

vi.mock("@/features/vault/file-names", async (original) => {
  const names = await original<typeof import("@/features/vault/file-names")>();
  return {
    ...names,
    withoutDisplayControls: (name: string) =>
      written.rawNames ? name : names.withoutDisplayControls(name),
  };
});

vi.mock("@/features/vault/protocol", async (original) => ({
  ...(await original<typeof import("@/features/vault/protocol")>()),
  get VAULT_NODE_RECORD_VERSION() {
    return written.version;
  },
}));

const TAG_BYTES = 16;
let vault: TestVault;

beforeAll(async () => {
  await startVaultWorker();
  vault = await createVault();
}, 60_000);

function createFile(version: number, name: string) {
  written.version = version;
  return encryptNode({
    parentId: null,
    entryType: "file",
    name,
    plaintext: new TextEncoder().encode("contents"),
  });
}

describe("names of items", () => {
  it("are stored and shown in the order they are written", async () => {
    for (const rawNames of [false, true]) {
      written.rawNames = rawNames;
      const { complete } = await createFile(
        VAULT_FORMAT_VERSION,
        "invoice\u202Efdp.exe",
      );
      const plan = await ownerPlan(vault, complete, "file");
      written.rawNames = false;
      const opened = await send<VaultOpenPlanResult>({
        type: "openPlan",
        plan,
      });
      expect(opened.manifest.name).toBe("invoicefdp.exe");
    }
  });
});

describe("node record formats", () => {
  it("writes and reads a padded manifest under a random nonce", async () => {
    const { complete } = await createFile(VAULT_PADDED_RECORD_VERSION, "a.txt");
    const bootstrap = decodeBootstrap(complete.record.bootstrapCbor);
    expect(bootstrap.formatVersion).toBe(VAULT_PADDED_RECORD_VERSION);
    expect(bootstrap.manifestIv.some((byte) => byte !== 0)).toBe(true);

    const plan = await ownerPlan(vault, complete, "file");
    const opened = await send<VaultOpenPlanResult>({ type: "openPlan", plan });
    expect(opened.manifest).toMatchObject({
      name: "a.txt",
      mimeType: "text/plain",
      plaintextBytes: 8,
    });
  });

  it("gives short and long names records of the same size", async () => {
    const sizes = await Promise.all(
      ["a", "a report with a much longer name than the other one.txt"].map(
        async (name) => {
          const { complete } = await createFile(
            VAULT_PADDED_RECORD_VERSION,
            name,
          );
          return complete.record.encryptedManifest.length;
        },
      ),
    );
    expect(sizes).toEqual([
      VAULT_MANIFEST_PADDING_BYTES + TAG_BYTES,
      VAULT_MANIFEST_PADDING_BYTES + TAG_BYTES,
    ]);
  });

  it("encrypts two renames of the same version independently", async () => {
    const { complete } = await createFile(VAULT_PADDED_RECORD_VERSION, "first");
    const plan = await ownerPlan(vault, complete, "file");
    const renames: VaultRenameResult[] = [];
    for (const name of ["same name", "same name"]) {
      renames.push(
        await send<VaultRenameResult>({
          type: "renameNode",
          input: { plan, name },
        }),
      );
    }
    const [one, two] = renames.map(({ record }) => record.encryptedManifest);
    expect(one.length).toBe(two.length);
    // Equal plaintexts under one key and nonce would match byte for byte.
    expect(
      one.filter((byte, index) => byte === two[index]).length,
    ).toBeLessThan(one.length / 8);
  });

  it("reads earlier records and moves them to the written format", async () => {
    const { complete } = await createFile(VAULT_FORMAT_VERSION, "older.txt");
    const bootstrap = decodeBootstrap(complete.record.bootstrapCbor);
    expect(bootstrap.formatVersion).toBe(VAULT_FORMAT_VERSION);
    expect(bootstrap.manifestIv).toEqual(new Uint8Array(12));

    const plan = await ownerPlan(vault, complete, "file");
    written.version = VAULT_PADDED_RECORD_VERSION;
    const renamed = await send<VaultRenameResult>({
      type: "renameNode",
      input: { plan, name: "newer.txt" },
    });
    expect(decodeBootstrap(renamed.record.bootstrapCbor).formatVersion).toBe(
      VAULT_PADDED_RECORD_VERSION,
    );
    const renamedPlan = await ownerPlan(
      vault,
      complete,
      "file",
      renamed.record,
    );
    const opened = await send<VaultOpenPlanResult>({
      type: "openPlan",
      plan: renamedPlan,
    });
    expect(opened.manifest.name).toBe("newer.txt");

    // The other way round is what a tab from the previous release does.
    written.version = VAULT_FORMAT_VERSION;
    const again = await send<VaultRenameResult>({
      type: "renameNode",
      input: { plan: renamedPlan, name: "third.txt" },
    });
    const thirdPlan = await ownerPlan(vault, complete, "file", again.record);
    await expect(
      send<VaultOpenPlanResult>({ type: "openPlan", plan: thirdPlan }),
    ).resolves.toMatchObject({ manifest: { name: "third.txt" } });
  });
});
