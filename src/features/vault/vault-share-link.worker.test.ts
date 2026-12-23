import { beforeAll, describe, expect, it } from "vitest";

import { decodeBootstrap, decodeWrapper } from "@/features/vault/cbor";
import {
  concatBytes,
  equalBytes,
  randomBytes,
  sha256,
  sha256Parts,
  toBase64Url,
  utf8,
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultLinkShareMaterial,
  type VaultNodeRecord,
  type VaultSharePreparationPlan,
  wrapperSetRoot,
} from "@/features/vault/protocol";
import { shareLinkAccessHash } from "@/features/vault/share-link-key";
import type {
  VaultDecryptedChunk,
  VaultDecryptionStart,
  VaultEncryptedChunk,
  VaultEncryptionComplete,
  VaultEncryptionStart,
  VaultOpenPlanResult,
  VaultSetupResult,
  VaultShareLinkMaterialResult,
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
      resolve((message.result as { result?: Result }).result as Result);
    });
    workerScope.onmessage?.({ data: { ...request, id } });
  });
}

/** Share wrappers arrive as progress chunks, as they do in the client. */
async function createLinkMaterial(
  input: Record<string, unknown>,
): Promise<VaultShareLinkMaterialResult> {
  const id = nextRequestId;
  nextRequestId += 1;
  const wrappers: Uint8Array[] = [];
  return new Promise((resolve, reject) => {
    waiting.set(id, (message) => {
      if (message.ok && "progress" in message) {
        if (message.progress.type === "shareMaterial") {
          wrappers.push(...message.progress.wrappers);
        }
        return;
      }
      waiting.delete(id);
      if (!message.ok) {
        reject(new WorkerFailure(message.error, message.code));
        return;
      }
      const result = (
        message.result as { result: VaultShareLinkMaterialResult }
      ).result;
      resolve({ ...result, wrappers });
    });
    workerScope.onmessage?.({
      data: { type: "createShareLinkMaterial", input, id },
    });
  });
}

let signer: { keyVersion: number; ed25519PublicKey: string };

beforeAll(async () => {
  workerScope.postMessage = (message) => waiting.get(message.id)?.(message);
  await import("@/features/vault/vault.worker");
  const setup = await send<VaultSetupResult>({
    type: "setup",
    password: "correct horse battery staple",
  });
  signer = setup.payload.identity;
}, 60_000);

async function encryptNode(input: {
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

async function ownerPlan(
  node: VaultEncryptionComplete,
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

/** The share-wrapper Merkle proofs the server stores with each wrapper. */
async function wrapperProofs(
  hashes: Uint8Array[],
): Promise<Array<{ leafIndex: number; proof: string }>> {
  const ordered = [...hashes].sort((left, right) => {
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return left[index] - right[index];
    }
    return 0;
  });
  const leafDomain = utf8("aeralyth/share-wrapper-leaf/v2");
  const branchDomain = utf8("aeralyth/share-wrapper-branch/v2");
  const levels: Uint8Array[][] = [
    await Promise.all(ordered.map((hash) => sha256Parts(leafDomain, hash))),
  ];
  while (levels[levels.length - 1].length > 1) {
    const level = levels[levels.length - 1];
    const next: Uint8Array[] = [];
    for (let index = 0; index < level.length; index += 2) {
      next.push(
        await sha256Parts(
          branchDomain,
          level[index],
          level[index + 1] ?? level[index],
        ),
      );
    }
    levels.push(next);
  }
  return hashes.map((hash) => {
    let index = ordered.findIndex((candidate) => equalBytes(candidate, hash));
    const leafIndex = index;
    const siblings: Uint8Array[] = [];
    for (const level of levels.slice(0, -1)) {
      const sibling = index % 2 === 0 ? index + 1 : index - 1;
      siblings.push(level[sibling] ?? level[index]);
      index = Math.floor(index / 2);
    }
    return { leafIndex, proof: toBase64Url(concatBytes(...siblings)) };
  });
}

async function decryptAll(
  plan: VaultDownloadPlan,
  ciphertext: Uint8Array[],
): Promise<{ name: string; bytes: Uint8Array }> {
  const started = await send<VaultDecryptionStart>({
    type: "startDecryption",
    plan,
  });
  const parts: Uint8Array[] = [];
  for (const [index, chunk] of ciphertext.entries()) {
    const decrypted = await send<VaultDecryptedChunk>({
      type: "decryptChunk",
      sessionId: started.sessionId,
      chunkIndex: index,
      ciphertext: chunk.slice().buffer,
    });
    parts.push(
      new Uint8Array(decrypted.plaintext).slice(0, decrypted.plaintextBytes),
    );
  }
  await send({ type: "finalizeDecryption", sessionId: started.sessionId });
  return {
    name: started.manifest.name,
    bytes: concatBytes(...parts).slice(0, started.manifest.plaintextBytes),
  };
}

/** A two-chunk file, its owner's plan and a fresh session that seeks. */
async function seekableFile() {
  const plaintext = new Uint8Array(VAULT_CRYPTO_CHUNK_BYTES + 9).fill(3);
  plaintext.fill(4, VAULT_CRYPTO_CHUNK_BYTES);
  const file = await encryptNode({
    parentId: null,
    entryType: "file",
    name: "clip.mp4",
    plaintext,
  });
  const plan = await ownerPlan(file.complete, "file", file.complete.record);
  const chunk = (index: number) => file.ciphertext[index].slice();
  const start = (anyOrder: boolean) =>
    send<VaultDecryptionStart>({ type: "startDecryption", plan, anyOrder });
  const decrypt = (sessionId: string, chunkIndex: number, bytes: Uint8Array) =>
    send<VaultDecryptedChunk>({
      type: "decryptChunk",
      sessionId,
      chunkIndex,
      ciphertext: bytes.buffer,
    });
  return { chunk, start, decrypt };
}

describe("decrypting for playback", () => {
  it("takes each chunk once in any order and still verifies the whole file", async () => {
    const { chunk, start, decrypt } = await seekableFile();
    const { sessionId } = await start(true);
    const tail = await decrypt(sessionId, 1, chunk(1));
    expect(new Uint8Array(tail.plaintext)[0]).toBe(4);
    await expect(decrypt(sessionId, 1, chunk(1))).rejects.toThrow(
      "exactly once",
    );
    await expect(
      send({ type: "finalizeDecryption", sessionId }),
    ).rejects.toThrow("Not all ciphertext chunks were decrypted.");
    const head = await decrypt(sessionId, 0, chunk(0));
    expect(new Uint8Array(head.plaintext)[0]).toBe(3);
    await send({ type: "finalizeDecryption", sessionId });
  }, 60_000);

  it("ends the session at the first chunk that was altered", async () => {
    const { chunk, start, decrypt } = await seekableFile();
    const { sessionId } = await start(true);
    const forged = chunk(0);
    forged[0] ^= 1;
    await expect(decrypt(sessionId, 0, forged)).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    // The session ends with the first forgery.
    await expect(decrypt(sessionId, 1, chunk(1))).rejects.toThrow(
      "no longer available",
    );
  }, 60_000);

  it("keeps ordinary downloads in order", async () => {
    const { chunk, start, decrypt } = await seekableFile();
    const { sessionId } = await start(false);
    await expect(decrypt(sessionId, 1, chunk(1))).rejects.toThrow("in order");
  }, 60_000);
});

describe("share links", () => {
  it("lets a viewer holding only the link key open the shared folder and file", async () => {
    const folder = await encryptNode({
      parentId: null,
      entryType: "folder",
      name: "Trip",
    });
    const content = new TextEncoder().encode("boarding passes");
    const file = await encryptNode({
      parentId: folder.complete.nodeId,
      entryType: "file",
      name: "tickets.txt",
      plaintext: content,
    });
    const folderPlan = await ownerPlan(
      folder.complete,
      "folder",
      folder.complete.record,
    );
    const filePlan = await ownerPlan(
      file.complete,
      "file",
      file.complete.record,
    );
    const plans: VaultSharePreparationPlan[] = [
      {
        snapshot: {
          nodeId: folderPlan.nodeId,
          parentId: null,
          depth: 0,
          entryType: "folder",
          generationNumber: folderPlan.generationNumber,
          generationId: folderPlan.generationId,
          recordVersion: folderPlan.recordVersion,
          recordHash: folderPlan.recordHash,
        },
        metadata: folderPlan,
      },
      {
        snapshot: {
          nodeId: filePlan.nodeId,
          parentId: folderPlan.nodeId,
          depth: 1,
          entryType: "file",
          generationNumber: filePlan.generationNumber,
          generationId: filePlan.generationId,
          recordVersion: filePlan.recordVersion,
          recordHash: filePlan.recordHash,
        },
        metadata: filePlan,
      },
    ];
    const shareId = `shr_${toBase64Url(randomBytes(18))}`;

    const material = await createLinkMaterial({
      shareId,
      rootNodeId: folderPlan.nodeId,
      senderId: "usr_owner",
      nodes: plans.map((plan) => plan.snapshot),
      plans,
    });
    expect(material.envelopes).toEqual([]);
    expect(material.wrappers).toHaveLength(3);
    expect(material.linkKey).toHaveLength(32);
    expect(material.accessHash).toEqual(
      await shareLinkAccessHash(material.linkKey, shareId),
    );

    // The owner can show the same link again from their copy of the key.
    const revealed = await send<{ linkKey: Uint8Array }>({
      type: "revealShareLinkKey",
      input: {
        shareId,
        epoch: 1,
        wrapperId: toBase64Url(material.ownerEpochKey.wrapperId),
        ciphertext: toBase64Url(material.ownerEpochKey.ciphertext),
      },
    });
    expect(revealed.linkKey).toEqual(material.linkKey);

    const hashes = await Promise.all(material.wrappers.map(sha256));
    const root = toBase64Url(await wrapperSetRoot(hashes));
    const proofs = await wrapperProofs(hashes);
    const linkPlan = (plan: VaultDownloadPlan): VaultDownloadPlan => {
      const indexes = material.wrappers.flatMap((wrapper, index) =>
        decodeWrapper(wrapper).nodeId === plan.nodeId ? [index] : [],
      );
      const link: VaultLinkShareMaterial = {
        shareId,
        epoch: 1,
        rootNodeId: folderPlan.nodeId,
        wrapperSetRoot: root,
        wrapperCount: hashes.length,
        wrapperProofs: indexes.map((index) => proofs[index]),
        directory: null,
      };
      return {
        ...plan,
        wrappers: indexes.map((index) => toBase64Url(material.wrappers[index])),
        link,
      };
    };

    // A stranger's browser has no vault, only the link key.
    await send({ type: "lock" });
    await expect(
      send({ type: "openPlan", plan: folderPlan }),
    ).rejects.toMatchObject({ code: "VAULT_LOCKED" });
    await expect(
      send({ type: "openPlan", plan: linkPlan(folderPlan) }),
    ).rejects.toMatchObject({ code: "LINK_KEY_REQUIRED" });

    await send({
      type: "openLinkSession",
      input: { shareId, epoch: 1, linkKey: randomBytes(32) },
    });
    await expect(
      send({ type: "openPlan", plan: linkPlan(folderPlan) }),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });

    await send({
      type: "openLinkSession",
      input: { shareId, epoch: 1, linkKey: revealed.linkKey },
    });
    const opened = await send<VaultOpenPlanResult>({
      type: "openPlan",
      plan: linkPlan(folderPlan),
    });
    expect(opened.manifest.name).toBe("Trip");
    const decrypted = await decryptAll(linkPlan(filePlan), file.ciphertext);
    expect(decrypted.name).toBe("tickets.txt");
    expect(decrypted.bytes).toEqual(content);

    // Another node's wrapper cannot stand in for this node's.
    const swapped = linkPlan(filePlan);
    const folderWrapper = linkPlan(folderPlan);
    await expect(
      send({
        type: "openPlan",
        plan: {
          ...swapped,
          wrappers: [folderWrapper.wrappers[0], swapped.wrappers[1]],
          link: {
            ...swapped.link,
            wrapperProofs: [
              folderWrapper.link?.wrapperProofs[0] ?? null,
              swapped.link?.wrapperProofs[1] ?? null,
            ],
          },
        },
      }),
    ).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  }, 120_000);
});
