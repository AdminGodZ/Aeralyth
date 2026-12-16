import { beforeAll, describe, expect, it } from "vitest";

import { decodeBootstrap, decodeWrapper } from "@/features/vault/cbor";
import {
  concatBytes,
  sha256,
  toBase64Url,
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultNodeRecord,
  type VaultUnlockMaterial,
} from "@/features/vault/protocol";
import type {
  VaultDecryptedChunk,
  VaultDecryptionStart,
  VaultEncryptedChunk,
  VaultEncryptionComplete,
  VaultEncryptionStart,
  VaultMetadataOpenResult,
  VaultOpenPlanResult,
  VaultRenameResult,
  VaultSetupResult,
  VaultWorkerResponse,
} from "@/features/vault/vault-messages";

// The real vault worker runs in this test's global scope: requests go in
// through onmessage and answers come back through postMessage.
type WorkerGlobal = typeof globalThis & {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: (message: VaultWorkerResponse) => void;
};
const workerScope = globalThis as WorkerGlobal;
const waiting = new Map<number, (message: VaultWorkerResponse) => void>();
let nextRequestId = 1;

class WorkerFailure extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function send<Result>(request: Record<string, unknown>): Promise<Result> {
  const id = nextRequestId;
  nextRequestId += 1;
  return new Promise((resolve, reject) => {
    waiting.set(id, (message) => {
      if (message.ok && "progress" in message) return;
      waiting.delete(id);
      if (!message.ok) {
        reject(new WorkerFailure(message.error, message.code));
        return;
      }
      const result = message.result;
      resolve(
        ("results" in result
          ? result.results
          : "result" in result
            ? result.result
            : undefined) as Result,
      );
    });
    workerScope.onmessage?.({ data: { ...request, id } });
  });
}

const PASSWORD = "correct horse battery staple";
let signer: { keyVersion: number; ed25519PublicKey: string };
let material: VaultUnlockMaterial;

beforeAll(async () => {
  workerScope.postMessage = (message) => waiting.get(message.id)?.(message);
  await import("@/features/vault/vault.worker");
  const setup = await send<VaultSetupResult>({
    type: "setup",
    password: PASSWORD,
  });
  signer = setup.payload.identity;
  material = {
    formatVersion: setup.payload.formatVersion,
    vaultVersion: 1,
    kdf: setup.payload.kdf,
    passwordWrapper: setup.payload.passwordWrapper,
    recoveryWrapper: setup.payload.recoveryWrapper,
    identity: setup.payload.identity,
    accountState: null,
  };
}, 60_000);

async function encryptNode(input: {
  parentId: string | null;
  entryType: "file" | "folder";
  name: string;
  plaintext?: Uint8Array;
  mimeType?: string;
  replaces?: VaultDownloadPlan;
}): Promise<{ complete: VaultEncryptionComplete; ciphertext: Uint8Array[] }> {
  const plaintext = input.plaintext ?? new Uint8Array();
  const started = await send<VaultEncryptionStart>({
    type: "startEncryption",
    input: {
      ...(input.replaces && {
        nodeId: input.replaces.nodeId,
        generationNumber: input.replaces.generationNumber + 1,
        recordVersion: input.replaces.recordVersion + 1,
        previousRecordHash: input.replaces.recordHash,
      }),
      parentId: input.parentId,
      entryType: input.entryType,
      name: input.name,
      mimeType: input.mimeType ?? null,
      plaintextBytes: plaintext.length,
      lastModified: 1_700_000_000_000,
    },
  });
  const ciphertext = await Promise.all(
    Array.from({ length: started.chunkCount }, async (_, index) => {
      const chunk = plaintext.slice(
        index * VAULT_CRYPTO_CHUNK_BYTES,
        (index + 1) * VAULT_CRYPTO_CHUNK_BYTES,
      );
      const encrypted = await send<VaultEncryptedChunk>({
        type: "encryptChunk",
        sessionId: started.sessionId,
        chunkIndex: index,
        plaintext: chunk.buffer,
      });
      return new Uint8Array(encrypted.ciphertext);
    }),
  );
  const complete = await send<VaultEncryptionComplete>({
    type: "finalizeEncryption",
    sessionId: started.sessionId,
  });
  return { complete, ciphertext };
}

/** The download plan the server would serve for a published record. */
async function planFor(
  node: {
    nodeId: string;
    generationNumber: number;
    generationId: string;
    ciphertextLength: number;
    chunkCount: number;
  },
  entryType: "file" | "folder",
  record: VaultNodeRecord,
): Promise<VaultDownloadPlan> {
  const bootstrap = decodeBootstrap(record.bootstrapCbor);
  return {
    nodeId: node.nodeId,
    entryType,
    generationNumber: node.generationNumber,
    generationId: node.generationId,
    ciphertextLength: node.ciphertextLength,
    cryptoChunkBytes: VAULT_CRYPTO_CHUNK_BYTES,
    chunkCount: node.chunkCount,
    ciphertextMerkleRoot: toBase64Url(bootstrap.ciphertextMerkleRoot),
    bootstrapCbor: toBase64Url(record.bootstrapCbor),
    bootstrapSignature: toBase64Url(record.bootstrapSignature),
    encryptedManifest: toBase64Url(record.encryptedManifest),
    wrappers: record.wrappers.map((wrapper) => toBase64Url(wrapper)),
    signerKeyVersion: signer.keyVersion,
    signerEd25519PublicKey: signer.ed25519PublicKey,
    recordVersion: bootstrap.recordVersion,
    recordHash: toBase64Url(
      await sha256(
        concatBytes(record.bootstrapCbor, record.bootstrapSignature),
      ),
    ),
    share: null,
    downloadUrl: entryType === "file" ? "https://storage.invalid/object" : null,
  };
}

async function decryptAll(
  plan: VaultDownloadPlan,
  ciphertext: Uint8Array[],
): Promise<{ name: string; bytes: Uint8Array }> {
  const started = await send<VaultDecryptionStart>({
    type: "startDecryption",
    plan,
  });
  const parts = await Promise.all(
    ciphertext.map(async (chunk, index) => {
      const decrypted = await send<VaultDecryptedChunk>({
        type: "decryptChunk",
        sessionId: started.sessionId,
        chunkIndex: index,
        ciphertext: chunk.slice().buffer,
      });
      return new Uint8Array(decrypted.plaintext).slice(
        0,
        decrypted.plaintextBytes,
      );
    }),
  );
  await send({ type: "finalizeDecryption", sessionId: started.sessionId });
  return {
    name: started.manifest.name,
    bytes: concatBytes(...parts).slice(0, started.manifest.plaintextBytes),
  };
}

async function relock(): Promise<void> {
  await send({ type: "lock" });
  await send({ type: "unlock", password: PASSWORD, material });
}

describe("concurrent vault chunks", () => {
  it("authenticates out-of-order completions and reopens the same verified plan", async () => {
    const plaintext = new Uint8Array(3 * VAULT_CRYPTO_CHUNK_BYTES + 17);
    for (let i = 0; i < 4; ++i) plaintext[i * VAULT_CRYPTO_CHUNK_BYTES] = i + 1;
    const file = await encryptNode({
      parentId: null,
      entryType: "file",
      name: "several.bin",
      plaintext,
    });
    const plan = await planFor(file.complete, "file", file.complete.record);
    for (let attempt = 0; attempt < 2; ++attempt) {
      const result = await decryptAll(plan, file.ciphertext);
      expect(Buffer.from(result.bytes).equals(Buffer.from(plaintext))).toBe(
        true,
      );
    }
    await expect(
      send({
        type: "startDecryption",
        plan: { ...plan, bootstrapSignature: toBase64Url(new Uint8Array(64)) },
      }),
    ).rejects.toThrow();
    file.ciphertext[1][0] ^= 1;
    await expect(decryptAll(plan, file.ciphertext)).rejects.toThrow();
  });
});

describe("replacing an encrypted file from another session", () => {
  it("reveals the new metadata and content with the previous key cached", async () => {
    const file = {
      parentId: null,
      entryType: "file",
      name: "notes.txt",
    } as const;
    const original = await encryptNode({
      ...file,
      plaintext: new TextEncoder().encode("first"),
    });
    const first = await planFor(
      original.complete,
      "file",
      original.complete.record,
    );
    const bytes = new TextEncoder().encode("updated by MCP");
    const replacement = await encryptNode({
      ...file,
      replaces: first,
      plaintext: bytes,
    });
    const second = await planFor(
      replacement.complete,
      "file",
      replacement.complete.record,
    );

    // Start the reader with neither writer key. Its first listing warms the
    // cache, then a realtime refresh delivers the replacement without a lock.
    await relock();
    for (const plan of [first, second]) {
      const results = await send<VaultMetadataOpenResult[]>({
        type: "openMetadataPlans",
        plans: [plan],
        concurrency: 1,
        priorityCount: 1,
      });
      expect(results).toMatchObject([
        {
          status: "ready",
          recordHash: plan.recordHash,
          manifest: { name: file.name },
        },
      ]);
    }
    expect((await decryptAll(second, replacement.ciphertext)).bytes).toEqual(
      bytes,
    );
  }, 60_000);
});

describe("renaming an encrypted node", () => {
  it("keeps the folder key and content while the names change", async () => {
    const folder = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Holiday",
    });
    const content = new TextEncoder().encode("a small photo's bytes");
    const file = await encryptNode({
      parentId: folder.complete.nodeId,
      entryType: "file",
      name: "IMG_0001.png",
      mimeType: "image/png",
      plaintext: content,
    });
    const folderPlan = await planFor(
      folder.complete,
      "folder",
      folder.complete.record,
    );
    const filePlan = await planFor(file.complete, "file", file.complete.record);

    const renamedFile = await send<VaultRenameResult>({
      type: "renameNode",
      input: { plan: filePlan, name: "  Beach at dusk.png " },
    });
    const renamedFolder = await send<VaultRenameResult>({
      type: "renameNode",
      input: { plan: folderPlan, name: "Holiday 2026" },
    });

    expect(renamedFile.recordVersion).toBe(2);
    expect(renamedFile.manifest.name).toBe("Beach at dusk.png");
    expect(renamedFile.manifest.mimeType).toBe("image/png");
    const fileBootstrap = decodeBootstrap(renamedFile.record.bootstrapCbor);
    expect(
      toBase64Url(fileBootstrap.previousRecordHash ?? new Uint8Array()),
    ).toBe(filePlan.recordHash);
    expect(fileBootstrap.generationNumber).toBe(file.complete.generationNumber);
    expect(toBase64Url(fileBootstrap.ciphertextMerkleRoot)).toBe(
      filePlan.ciphertextMerkleRoot,
    );
    const nextFilePlan = await planFor(
      file.complete,
      "file",
      renamedFile.record,
    );
    expect(nextFilePlan.recordHash).toBe(renamedFile.recordHash);
    const nextFolderPlan = await planFor(
      folder.complete,
      "folder",
      renamedFolder.record,
    );

    // A fresh unlock holds no node keys: the file's key is recovered through
    // the renamed folder's re-sealed wrapper, then its own.
    await relock();
    await expect(
      send<VaultOpenPlanResult>({ type: "openPlan", plan: nextFilePlan }),
    ).rejects.toMatchObject({ code: "PARENT_KEY_REQUIRED" });
    const openedFolder = await send<VaultOpenPlanResult>({
      type: "openPlan",
      plan: nextFolderPlan,
    });
    expect(openedFolder.manifest.name).toBe("Holiday 2026");

    const decrypted = await decryptAll(nextFilePlan, file.ciphertext);
    expect(decrypted.name).toBe("Beach at dusk.png");
    expect(decrypted.bytes).toEqual(content);
  }, 60_000);

  it("chains a second rename onto the first", async () => {
    const file = await encryptNode({
      parentId: null,
      entryType: "file",
      name: "draft.txt",
      plaintext: new TextEncoder().encode("v1"),
    });
    const first = await send<VaultRenameResult>({
      type: "renameNode",
      input: {
        plan: await planFor(file.complete, "file", file.complete.record),
        name: "notes.txt",
      },
    });
    const second = await send<VaultRenameResult>({
      type: "renameNode",
      input: {
        plan: await planFor(file.complete, "file", first.record),
        name: "final notes.txt",
      },
    });
    expect(second.recordVersion).toBe(3);

    await relock();
    const decrypted = await decryptAll(
      await planFor(file.complete, "file", second.record),
      file.ciphertext,
    );
    expect(decrypted.name).toBe("final notes.txt");
    expect(new TextDecoder().decode(decrypted.bytes)).toBe("v1");
  }, 60_000);

  it("rejects an empty name and a shared plan", async () => {
    const file = await encryptNode({
      parentId: null,
      entryType: "file",
      name: "keep.txt",
      plaintext: new TextEncoder().encode("x"),
    });
    const plan = await planFor(file.complete, "file", file.complete.record);
    await expect(
      send({ type: "renameNode", input: { plan, name: "   " } }),
    ).rejects.toThrow("The file or folder name is invalid.");
    await expect(
      send({
        type: "renameNode",
        input: { plan: { ...plan, share: {} }, name: "other.txt" },
      }),
    ).rejects.toMatchObject({ code: "NOT_OWNER" });
  }, 60_000);
});

describe("moving an encrypted node", () => {
  it("re-wraps the node key under the destination and keeps its content", async () => {
    const source = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Inbox",
    });
    const destination = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Archive",
    });
    const content = new TextEncoder().encode("quarterly numbers");
    const file = await encryptNode({
      parentId: source.complete.nodeId,
      entryType: "file",
      name: "report.csv",
      mimeType: "text/csv",
      plaintext: content,
    });

    const moved = await send<VaultRenameResult>({
      type: "moveNode",
      input: {
        plan: await planFor(file.complete, "file", file.complete.record),
        parentId: destination.complete.nodeId,
      },
    });

    expect(moved.recordVersion).toBe(2);
    expect(moved.manifest.name).toBe("report.csv");
    expect(moved.manifest.parentId).toBe(destination.complete.nodeId);
    const [wrapper] = moved.record.wrappers.map((bytes) =>
      decodeWrapper(bytes),
    );
    expect(wrapper.kind).toBe(2);
    expect(wrapper.parentNodeId).toBe(destination.complete.nodeId);

    // After a fresh unlock only the destination's key opens the file.
    await relock();
    const movedPlan = await planFor(file.complete, "file", moved.record);
    await expect(
      send<VaultOpenPlanResult>({ type: "openPlan", plan: movedPlan }),
    ).rejects.toMatchObject({ code: "PARENT_KEY_REQUIRED" });
    await send<VaultOpenPlanResult>({
      type: "openPlan",
      plan: await planFor(source.complete, "folder", source.complete.record),
    });
    await expect(
      send<VaultOpenPlanResult>({ type: "openPlan", plan: movedPlan }),
    ).rejects.toMatchObject({ code: "PARENT_KEY_REQUIRED" });
    await send<VaultOpenPlanResult>({
      type: "openPlan",
      plan: await planFor(
        destination.complete,
        "folder",
        destination.complete.record,
      ),
    });
    const decrypted = await decryptAll(movedPlan, file.ciphertext);
    expect(decrypted.name).toBe("report.csv");
    expect(decrypted.bytes).toEqual(content);
  }, 60_000);

  it("moves a folder without touching its children, and back to the top level", async () => {
    const outer = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Projects",
    });
    const inner = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Website",
    });
    const child = await encryptNode({
      parentId: inner.complete.nodeId,
      entryType: "file",
      name: "index.html",
      plaintext: new TextEncoder().encode("<h1>Hi</h1>"),
    });

    const intoOuter = await send<VaultRenameResult>({
      type: "moveNode",
      input: {
        plan: await planFor(inner.complete, "folder", inner.complete.record),
        parentId: outer.complete.nodeId,
      },
    });
    await relock();
    await send({
      type: "openPlan",
      plan: await planFor(outer.complete, "folder", outer.complete.record),
    });
    const innerPlan = await planFor(inner.complete, "folder", intoOuter.record);
    expect(
      (await send<VaultOpenPlanResult>({ type: "openPlan", plan: innerPlan }))
        .manifest.name,
    ).toBe("Website");
    // The child's wrapper is untouched; the moved folder's own key opens it.
    const childPlan = await planFor(
      child.complete,
      "file",
      child.complete.record,
    );
    expect(
      new TextDecoder().decode(
        (await decryptAll(childPlan, child.ciphertext)).bytes,
      ),
    ).toBe("<h1>Hi</h1>");

    const toTop = await send<VaultRenameResult>({
      type: "moveNode",
      input: { plan: innerPlan, parentId: null },
    });
    expect(toTop.recordVersion).toBe(3);
    expect(decodeWrapper(toTop.record.wrappers[0]).kind).toBe(1);
    await relock();
    expect(
      (
        await send<VaultOpenPlanResult>({
          type: "openPlan",
          plan: await planFor(inner.complete, "folder", toTop.record),
        })
      ).manifest.parentId,
    ).toBeNull();
  }, 60_000);

  it("rejects moving a folder into itself and a shared plan", async () => {
    const folder = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Loop",
    });
    const plan = await planFor(
      folder.complete,
      "folder",
      folder.complete.record,
    );
    await expect(
      send({
        type: "moveNode",
        input: { plan, parentId: folder.complete.nodeId },
      }),
    ).rejects.toThrow("A folder cannot be moved into itself.");
    await expect(
      send({
        type: "moveNode",
        input: { plan: { ...plan, share: {} }, parentId: null },
      }),
    ).rejects.toMatchObject({ code: "NOT_OWNER" });
  }, 60_000);
});
