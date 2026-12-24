import { vi } from "vitest";

import { decodeBootstrap } from "@/features/vault/cbor";
import {
  concatBytes,
  sha256,
  toBase64Url,
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultNodeRecord,
  type VaultSharePreparationPlan,
  type VaultUnlockMaterial,
} from "@/features/vault/protocol";
import type {
  VaultEncryptedChunk,
  VaultEncryptionComplete,
  VaultEncryptionStart,
  VaultSetupResult,
  VaultWorkerResponse,
} from "@/features/vault/vault-messages";

// The real vault worker runs in the test's global scope: requests go in
// through onmessage and answers come back through postMessage.
type WorkerGlobal = typeof globalThis & {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage: (message: VaultWorkerResponse) => void;
};
const workerScope = globalThis as WorkerGlobal;
const waiting = new Map<number, (message: VaultWorkerResponse) => void>();
let nextRequestId = 1;

export const TEST_PASSWORD = "correct horse battery staple";

export class WorkerFailure extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Loads the worker module into this test file, as a browser would start it. */
export async function startVaultWorker(): Promise<void> {
  workerScope.postMessage = (message) => waiting.get(message.id)?.(message);
  await import("@/features/vault/vault.worker");
}

/** Resolves with the whole result message, after any progress messages. */
export function request(
  message: Record<string, unknown>,
  onProgress?: (progress: unknown) => void,
): Promise<Record<string, unknown>> {
  const id = nextRequestId;
  nextRequestId += 1;
  return new Promise((resolve, reject) => {
    waiting.set(id, (response) => {
      if (response.ok && "progress" in response) {
        onProgress?.(response.progress);
        return;
      }
      waiting.delete(id);
      if (response.ok) resolve(response.result);
      else reject(new WorkerFailure(response.error, response.code));
    });
    workerScope.onmessage?.({ data: { ...message, id } });
  });
}

export async function send<Result>(
  message: Record<string, unknown>,
): Promise<Result> {
  return (await request(message)).result as Result;
}

/** Share wrappers arrive as progress chunks, as they do in the client. */
export async function sendForWrappers<Result>(
  message: Record<string, unknown>,
): Promise<Result & { wrappers: Uint8Array[] }> {
  const wrappers: Uint8Array[] = [];
  const response = await request(message, (progress) => {
    const chunk = progress as { type: string; wrappers?: Uint8Array[] };
    if (chunk.type === "shareMaterial")
      wrappers.push(...(chunk.wrappers ?? []));
  });
  return { ...(response.result as Result), wrappers };
}

export type TestVault = {
  material: VaultUnlockMaterial;
  /** The root key, which only the test can see. */
  root: Uint8Array;
};

/** Creates a vault and leaves it unlocked in the worker. */
export async function createVault(): Promise<TestVault> {
  const keys: Uint8Array[] = [];
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const spy = vi
    .spyOn(crypto.subtle, "importKey")
    .mockImplementation((...input: unknown[]) => {
      if (input[0] === "raw" && input[2] === "HKDF") {
        keys.push(new Uint8Array(input[1] as Uint8Array).slice());
      }
      return (importKey as (...values: unknown[]) => Promise<CryptoKey>)(
        ...input,
      );
    });
  try {
    const { payload } = await send<VaultSetupResult>({
      type: "setup",
      password: TEST_PASSWORD,
    });
    return {
      material: {
        formatVersion: payload.formatVersion,
        vaultVersion: 1,
        kdf: payload.kdf,
        passwordWrapper: payload.passwordWrapper,
        recoveryWrapper: payload.recoveryWrapper,
        identity: payload.identity,
        accountState: null,
      },
      // The setup imports the password key, the recovery key and then this.
      root: keys[2],
    };
  } finally {
    spy.mockRestore();
  }
}

export async function encryptNode(input: {
  parentId: string | null;
  entryType: "file" | "folder";
  name: string;
  plaintext?: Uint8Array;
}): Promise<{ complete: VaultEncryptionComplete; ciphertext: Uint8Array[] }> {
  const plaintext = input.plaintext ?? new Uint8Array();
  const started = await send<VaultEncryptionStart>({
    type: "startEncryption",
    input: {
      parentId: input.parentId,
      entryType: input.entryType,
      name: input.name,
      mimeType: input.entryType === "file" ? "text/plain" : null,
      plaintextBytes: plaintext.length,
      lastModified: 1_700_000_000_000,
    },
  });
  const ciphertext: Uint8Array[] = [];
  for (let index = 0; index < started.chunkCount; index += 1) {
    const encrypted = await send<VaultEncryptedChunk>({
      type: "encryptChunk",
      sessionId: started.sessionId,
      chunkIndex: index,
      plaintext: plaintext.slice(
        index * VAULT_CRYPTO_CHUNK_BYTES,
        (index + 1) * VAULT_CRYPTO_CHUNK_BYTES,
      ).buffer,
    });
    ciphertext.push(new Uint8Array(encrypted.ciphertext));
  }
  const complete = await send<VaultEncryptionComplete>({
    type: "finalizeEncryption",
    sessionId: started.sessionId,
  });
  return { complete, ciphertext };
}

/** What the server returns to the owner for a record they published. */
export async function ownerPlan(
  vault: TestVault,
  node: VaultEncryptionComplete,
  entryType: "file" | "folder",
  record: VaultNodeRecord = node.record,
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
    signerKeyVersion: vault.material.identity.keyVersion,
    signerEd25519PublicKey: vault.material.identity.ed25519PublicKey,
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

/** One entry of the list of items the server prepares for a new share. */
export function sharePlan(
  plan: VaultDownloadPlan,
  parentId: string | null,
  depth: number,
): VaultSharePreparationPlan {
  return {
    snapshot: {
      nodeId: plan.nodeId,
      parentId,
      depth,
      entryType: plan.entryType,
      generationNumber: plan.generationNumber,
      generationId: plan.generationId,
      recordVersion: plan.recordVersion,
      recordHash: plan.recordHash,
    },
    metadata: plan,
  };
}
