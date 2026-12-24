import { Aes256Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import bs58check from "bs58check";
import sodium from "libsodium-wrappers-sumo";
import {
  ACCOUNT_AUTH_KDF,
  normalizeAccountUsername,
  PASSWORD_CREDENTIAL_INFO,
} from "@/features/auth/account-password";
import { BatchScopedValueCache } from "@/features/vault/batch-scoped-value-cache";
import {
  detectedCryptoConcurrency,
  mapWithConcurrency,
} from "@/features/vault/bounded-async";
import { BoundedLruCache } from "@/features/vault/bounded-lru-cache";
import {
  decodeBootstrap,
  decodeManifest,
  decodeShareDirectory,
  decodeShareEnvelope,
  decodeWrapper,
  encodeBootstrap,
  encodeManifest,
  encodeShareDirectory,
  encodeShareEnvelope,
  encodeWrapper,
} from "@/features/vault/cbor";
import { withoutDisplayControls } from "@/features/vault/file-names";
import { incrementalCiphertextLeafHash } from "@/features/vault/incremental-ciphertext-hash";
import { estimateMetadataBytes } from "@/features/vault/metadata-size";
import { isVaultNodeId } from "@/features/vault/node-id";
import {
  ARGON2ID_PROFILE,
  asBufferSource,
  assertArgon2idProfile,
  chunkNonce,
  concatBytes,
  encodeChunkAad,
  encodeContactAcceptance,
  encodeRecordAad,
  encodeVaultPasswordRewrapProof,
  encodeVaultRewrapProof,
  encryptedLength,
  equalBytes,
  fillRandomBytes,
  fromBase64Url,
  merkleRootFromLeaves,
  padManifest,
  padmeLength,
  planAccess,
  randomBytes,
  randomPrefixedId,
  sha256,
  sha256Parts,
  shareAuthorizationVersion,
  toArrayBuffer,
  toBase64Url,
  unpadManifest,
  utf8,
  VAULT_AAD_SCHEMA_ID,
  VAULT_CRYPTO_CHUNK_BYTES,
  VAULT_FORMAT_VERSION,
  VAULT_NODE_RECORD_VERSION,
  VAULT_PADDED_RECORD_VERSION,
  VAULT_SHARE_DIRECTORY_VERSION,
  VAULT_SHARE_ENVELOPE_VERSION,
  VAULT_SUITE_ID,
  type VaultAccess,
  type VaultActiveShareContext,
  type VaultBootstrapRecord,
  type VaultDownloadPlan,
  type VaultKdf,
  type VaultManifest,
  type VaultMetadataPlan,
  type VaultMetadataReference,
  type VaultPasswordRewrapPayload,
  type VaultRewrapPayload,
  type VaultSetupPayload,
  type VaultShareDirectoryRecord,
  type VaultShareEnvelopeRecord,
  type VaultShareNodeSnapshot,
  type VaultSharePreparationPlan,
  type VaultShareRecipient,
  type VaultUnlockMaterial,
  type VaultWrapperRecord,
  validManifestNonce,
  verifyWrapperSetProof,
  wipe,
  wrapperSetRoot,
  zeroNonce,
} from "@/features/vault/protocol";
import { SessionOperationQueue } from "@/features/vault/session-operation-queue";
import {
  isShareLinkId,
  isShareLinkOwner,
  SHARE_LINK_KEY_BYTES,
  shareLinkAccessHash,
  shareLinkOwner,
} from "@/features/vault/share-link-key";
import type {
  VaultCachedMetadataResult,
  VaultDecryptedChunk,
  VaultDecryptionStart,
  VaultEncryptedChunk,
  VaultEncryptionComplete,
  VaultEncryptionInput,
  VaultEncryptionStart,
  VaultLinkSessionInput,
  VaultMetadataOpenResult,
  VaultMoveInput,
  VaultOpenPlanResult,
  VaultPasswordRewrapResult,
  VaultRecoveryResult,
  VaultRenameInput,
  VaultRenameResult,
  VaultResumeResult,
  VaultSetupResult,
  VaultShareDirectoryInput,
  VaultShareDirectoryResult,
  VaultShareKeyBindingInput,
  VaultShareLinkMaterialInput,
  VaultShareLinkMaterialResult,
  VaultShareLinkRevealInput,
  VaultShareLinkSecret,
  VaultShareMaterialInput,
  VaultShareMaterialProgress,
  VaultShareMaterialResult,
  VaultShareOwnerKey,
  VaultShareRotationInput,
  VaultUnlockResult,
  VaultWorkerRequest,
  VaultWorkerResponse,
  VaultWorkerResult,
} from "@/features/vault/vault-messages";
import { validVaultResumeExpiration } from "@/features/vault/vault-preferences";
import {
  METADATA_CACHE_DATABASE,
  METADATA_CACHE_DATABASE_VERSION,
  METADATA_CACHE_STORE,
  VAULT_RESUME_SESSION_STORE,
} from "@/features/vault/vault-resume-store";

type WorkerScope = {
  onmessage: ((event: MessageEvent<VaultWorkerRequest>) => void) | null;
  postMessage(message: VaultWorkerResponse, transfer?: Transferable[]): void;
};

type IdentitySecrets = {
  keyVersion: number;
  x25519PublicKey: Uint8Array;
  x25519PrivateKey: Uint8Array;
  ed25519PublicKey: Uint8Array;
  ed25519PrivateKey: Uint8Array;
  fingerprint: Uint8Array;
};

type EncryptionSession = {
  id: string;
  sessionGeneration: number;
  nodeId: string;
  parentId: string | null;
  nodeKey: CryptoKey;
  contentKey: CryptoKey | null;
  generationNumber: number;
  generationId: Uint8Array;
  recordVersion: number;
  previousRecordHash: Uint8Array | null;
  manifest: VaultManifest;
  ciphertextLength: number;
  chunkCount: number;
  encryptedChunks: number;
  consumedPlaintext: number;
  leaves: Uint8Array[];
  ownerWrapper: Uint8Array;
};

type DecryptionSession = {
  id: string;
  sessionGeneration: number;
  nodeId: string;
  contentKey: CryptoKey;
  generationNumber: number;
  generationId: Uint8Array;
  manifest: VaultManifest;
  ciphertextLength: number;
  chunkCount: number;
  decryptedChunks: number;
  /** Chunks taken so far by a session that accepts any order, else null. */
  submittedChunks: Set<number> | null;
  leaves: Uint8Array[];
  expectedMerkleRoot: Uint8Array;
};

type CachedNodeKey = {
  generationId: string;
  key: CryptoKey;
};

type OpenedPlan = {
  manifest: VaultManifest;
  nodeKey: CachedNodeKey | null;
  contentKey: CryptoKey | null;
  /** The parent folder in the owner's signed record; null at the top level. */
  parentId: string | null;
};

type VerifiedPlanMaterial = {
  bootstrap: VaultBootstrapRecord;
  wrappers: VaultWrapperRecord[];
  wrapperBytes: Uint8Array[];
  wrapperHashes: Uint8Array[];
};

type StoredMetadataRecord = {
  key: string;
  namespace: string;
  nodeId: string;
  recordHash: string;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
};

/**
 * The root key as kept in the browser to survive a reload. It is encrypted
 * with the sign-in session's own secret, which the page receives from the
 * server and never stores, so the record is useless once that session ended.
 */
type StoredVaultResumeSession = {
  sessionId: string;
  identityFingerprint: string;
  vaultVersion: number;
  expiresAt: number;
  salt: ArrayBuffer;
  sealedRoot: ArrayBuffer;
};

/** Where an owned item sits, as stated by the record its owner signed. */
type OwnedPlacement = { recordVersion: number; parentId: string | null };

/** An item's record as the server returned it. */
type SeenRecord = { recordVersion: number; recordHash: string };

/** Opened metadata together with the version of the record it came from. */
type VersionedMetadata = VaultCachedMetadataResult & { recordVersion: number };

type ShareContext = { epoch: number; rootNodeId: string; key: CryptoKey };

/** A password whose key was calculated ahead of the step that needs it. */
type KeptPassword = { password: string; salt: string; base: CryptoKey };

type MetadataOperation = {
  cancelled: boolean;
};

type SerializedManifest = Omit<VaultManifest, "generationId"> & {
  generationId: string;
  access: VaultAccess;
  /** Missing from entries written before versions were compared. */
  recordVersion?: number;
};

const scope = globalThis as unknown as WorkerScope;
let rootKey: CryptoKey | null = null;
/** The root key's bytes for a resume record, sealed under a worker-only key. */
let heldRoot: { key: CryptoKey; ciphertext: Uint8Array } | null = null;
let identity: IdentitySecrets | null = null;
/** An anonymous share-link viewer's only key: the link's share-epoch key. */
let linkSession: {
  shareId: string;
  epoch: number;
  epochKey: CryptoKey;
  /** The mark of the only signing key whose items this link opens. */
  owner: string | null;
} | null = null;
let vaultSessionGeneration = 0;
/** At most the current and the new password of one change; see keepPassword. */
let keptPasswords: KeptPassword[] = [];
const MAX_KEPT_PASSWORDS = 2;
const MAX_NODE_KEY_ENTRIES = 8_192;
const nodeKeys = new BoundedLruCache<string, CachedNodeKey>(
  MAX_NODE_KEY_ENTRIES,
);
const MAX_OWNED_PLACEMENTS = 16_384;
const ownedPlacements = new BoundedLruCache<string, OwnedPlacement>(
  MAX_OWNED_PLACEMENTS,
);
/** The newest record of each item that the server returned while unlocked. */
const seenRecords = new BoundedLruCache<string, SeenRecord>(
  MAX_OWNED_PLACEMENTS,
);
const nodeOpenFlights = new Map<string, Promise<OpenedPlan>>();
const metadataMemoryCache = new Map<string, VersionedMetadata>();
// Only exact, verified download plans are reused. Large plans bypass the
// cache so envelope/proof data cannot crowd out the metadata budget.
const verifiedDownloads = new BoundedLruCache<string, OpenedPlan>(8);
const shareEpochKeys = new BoundedLruCache<string, Promise<CryptoKey>>(16);
const metadataRevision = new Map<string, string>();
const metadataMemorySizes = new Map<string, number>();
let metadataMemoryBytes = 0;
let metadataCacheKey: CryptoKey | null = null;
let metadataCacheNamespace: string | null = null;
let activeResumeSessionId: string | null = null;
const encryptionSessions = new Map<string, EncryptionSession>();
const decryptionSessions = new Map<string, DecryptionSession>();
const sessionOperations = new SessionOperationQueue();
const metadataOperations = new Map<number, MetadataOperation>();
const shareContextCache = new BatchScopedValueCache<
  Array<[string, ShareContext]>
>();
const SHARE_WRAPPER_CRYPTO_CONCURRENCY = detectedCryptoConcurrency(16);
const SHARE_HASH_CRYPTO_CONCURRENCY = detectedCryptoConcurrency(16);
const SHARE_ENVELOPE_CRYPTO_CONCURRENCY = detectedCryptoConcurrency(8, 2);
const SHARE_SIDECAR_CRYPTO_CONCURRENCY = SHARE_WRAPPER_CRYPTO_CONCURRENCY;
const MAX_METADATA_DECRYPTION_CONCURRENCY = 4;
const MAX_SHARE_PREPARATION_CONCURRENCY = 4;
const MAX_METADATA_MEMORY_ENTRIES = 1_024;
const MAX_METADATA_MEMORY_BYTES = 16 * 1024 * 1024;
const NODE_KEY_ACCOUNTED_BYTES = 32 + 22 * 2; // Key and base64url generation ID.
/** An owner key record whose encryption also covers the shared item's ID. */
const BOUND_OWNER_KEY_FORMAT = 2;
const UNBOUND_OWNER_KEY_BYTES = 48;
const RESUME_SALT_BYTES = 16;
const RESUME_SEALED_ROOT_BYTES = 48;
const VAULT_RESUME_SESSION_ID_PATTERN = /^vrs_[A-Za-z0-9_-]{24}$/u;
let metadataDatabasePromise: Promise<IDBDatabase> | null = null;
const hpkeSuite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});

void removeStaleResumeSessions().catch(() => undefined);

scope.onmessage = (event) => {
  const request = event.data;
  void dispatch(request)
    .then(({ result, transfer = [] }) => {
      scope.postMessage({ id: request.id, ok: true, result }, transfer);
    })
    .catch((failure: unknown) => {
      const error = normalizeError(failure);
      scope.postMessage({
        id: request.id,
        ok: false,
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      });
    });
};

async function dispatch(
  request: VaultWorkerRequest,
): Promise<{ result: VaultWorkerResult; transfer?: Transferable[] }> {
  await sodium.ready;

  switch (request.type) {
    case "preflight":
      await preflightArgon2id();
      return { result: { type: "preflight", supported: true } };
    case "deriveAuthCredential":
      return {
        result: {
          type: "deriveAuthCredential",
          credential: deriveAuthCredential(
            request.username,
            request.password,
            request.salt,
          ),
        },
      };
    case "derivePasswordCredential":
      return {
        result: {
          type: "derivePasswordCredential",
          credential: await derivePasswordCredential(
            request.password,
            request.salt,
            request.keep,
          ),
        },
      };
    case "setup":
      return {
        result: {
          type: "setup",
          result: await setupVault(request.password, request.salt),
        },
      };
    case "unlock":
      return {
        result: {
          type: "unlock",
          result: await unlockVault(request.password, request.material),
        },
      };
    case "resume":
      return {
        result: {
          type: "resume",
          result: await resumeVaultSession(
            request.sessionId,
            request.sessionBinding,
            request.material,
          ),
        },
      };
    case "persistSession":
      await persistVaultResumeSession(
        request.sessionId,
        request.sessionBinding,
        request.expiresAt,
        request.vaultVersion,
      );
      return { result: { type: "persistSession" } };
    case "extendSession":
      await extendVaultResumeSession(request.sessionId, request.expiresAt);
      return { result: { type: "extendSession" } };
    case "recover":
      return {
        result: {
          type: "recover",
          result: await recoverVault(
            request.recoveryCode,
            request.newPassword,
            request.material,
            request.newSalt,
          ),
        },
      };
    case "rewrapPassword":
      return {
        result: {
          type: "rewrapPassword",
          result: await rewrapVaultPassword(
            request.currentPassword,
            request.newPassword,
            request.material,
            request.newSalt,
          ),
        },
      };
    case "lock": {
      const resumeSessionId = activeResumeSessionId;
      keptPasswords = [];
      lockVault();
      if (resumeSessionId) {
        await deleteVaultResumeSession(resumeSessionId).catch(() => undefined);
      }
      return { result: { type: "lock" } };
    }
    case "openPlan":
      return {
        result: { type: "openPlan", result: await openPlan(request.plan) },
      };
    case "getCachedMetadata":
      return {
        result: {
          type: "getCachedMetadata",
          results: await getCachedMetadata(request.references),
        },
      };
    case "openMetadataPlans":
      return {
        result: {
          type: "openMetadataPlans",
          results: await openMetadataPlans(
            request.id,
            request.plans,
            request.concurrency,
            request.priorityCount,
            (results) => {
              scope.postMessage({
                id: request.id,
                ok: true,
                progress: { type: "openMetadataPlans", results },
              });
            },
          ),
        },
      };
    case "cancelMetadataOperation":
      cancelMetadataOperation(request.operationId);
      return { result: { type: "cancelMetadataOperation" } };
    case "startEncryption":
      return {
        result: {
          type: "startEncryption",
          result: await startEncryption(request.input),
        },
      };
    case "encryptInline": {
      // This session is entirely worker-local. The caller receives the ID
      // only after publication material is complete, for failed-upload cleanup.
      const plaintext = new Uint8Array(request.plaintext);
      let started: VaultEncryptionStart | undefined;
      let ciphertext: ArrayBuffer | undefined;
      try {
        if (
          request.input.entryType !== "file" ||
          plaintext.length !== request.input.plaintextBytes ||
          plaintext.length > VAULT_CRYPTO_CHUNK_BYTES
        )
          throw new Error("Invalid inline upload.");
        started = await startEncryption(request.input);
        if (started.chunkCount !== 1)
          throw new Error("Invalid inline chunk count.");
        const { sessionId } = started;
        ciphertext = (await encryptChunk(sessionId, 0, plaintext)).ciphertext;
        const complete = await finalizeEncryption(sessionId);
        const { record } = complete;
        return {
          result: {
            type: "encryptInline",
            result: { sessionId, complete, ciphertext },
          },
          transfer: [
            ciphertext,
            ...transferableBuffers([
              record.bootstrapCbor,
              record.bootstrapSignature,
              record.encryptedManifest,
              ...record.wrappers,
            ]),
          ],
        };
      } catch (error) {
        if (started && encryptionSessions.has(started.sessionId))
          abortEncryption(started.sessionId, started.nodeId);
        if (ciphertext) wipe(new Uint8Array(ciphertext));
        throw error;
      } finally {
        wipe(plaintext);
      }
    }
    case "encryptChunk": {
      const encrypted = await sessionOperations.runChunk(
        request.sessionId,
        () =>
          encryptChunk(
            request.sessionId,
            request.chunkIndex,
            new Uint8Array(request.plaintext),
          ),
      );
      return {
        result: { type: "encryptChunk", result: encrypted },
        transfer: [encrypted.ciphertext],
      };
    }
    case "finalizeEncryption": {
      const complete = await sessionOperations.run(request.sessionId, () =>
        finalizeEncryption(request.sessionId),
      );
      return {
        result: {
          type: "finalizeEncryption",
          result: complete,
        },
        transfer: transferableBuffers([
          complete.record.bootstrapCbor,
          complete.record.bootstrapSignature,
          complete.record.encryptedManifest,
          ...complete.record.wrappers,
        ]),
      };
    }
    case "abortEncryption":
      await sessionOperations.run(request.sessionId, async () => {
        abortEncryption(request.sessionId, request.nodeId);
      });
      return { result: { type: "abortEncryption" } };
    case "createShareDirectory": {
      const directory = await createShareDirectory(request.input);
      return {
        result: {
          type: "createShareDirectory",
          result: directory,
        },
        transfer: transferableBuffers([
          directory.directoryCbor,
          directory.directorySignature,
          ...directory.wrappers,
        ]),
      };
    }
    case "renameNode":
      return {
        result: {
          type: "renameNode",
          result: await renameNode(request.input),
        },
      };
    case "moveNode":
      return {
        result: {
          type: "moveNode",
          result: await moveNode(request.input),
        },
      };
    case "findOutdated":
      return {
        result: {
          type: "findOutdated",
          nodeIds: await findOutdated(request.references),
        },
      };
    case "acceptOutdated":
      await acceptOutdated(request.nodeIds);
      return { result: { type: "acceptOutdated" } };
    case "forgetMove":
      forgetMove(request.nodeId, request.recordVersion);
      return { result: { type: "forgetMove" } };
    case "clearShareContextCache":
      shareContextCache.delete(request.cacheKey);
      return { result: { type: "clearShareContextCache" } };
    case "startDecryption":
      return {
        result: {
          type: "startDecryption",
          result: await startDecryption(
            request.plan,
            request.anyOrder === true,
          ),
        },
      };
    case "decryptChunk": {
      const decrypted = await sessionOperations.runChunk(
        request.sessionId,
        () =>
          decryptChunk(
            request.sessionId,
            request.chunkIndex,
            new Uint8Array(request.ciphertext),
          ),
      );
      return {
        result: { type: "decryptChunk", result: decrypted },
        transfer: [decrypted.plaintext],
      };
    }
    case "finalizeDecryption":
      await sessionOperations.run(request.sessionId, () =>
        finalizeDecryption(request.sessionId),
      );
      return { result: { type: "finalizeDecryption" } };
    case "abortDecryption":
      await sessionOperations.run(request.sessionId, async () => {
        abortDecryption(request.sessionId);
      });
      return { result: { type: "abortDecryption" } };
    case "createShareMaterial": {
      const material = await createShareMaterial(request.input, (chunk) => {
        scope.postMessage(
          {
            id: request.id,
            ok: true,
            progress: { type: "shareMaterial", ...chunk },
          },
          transferableBuffers(chunk.wrappers),
        );
      });
      return {
        result: {
          type: "createShareMaterial",
          result: material,
        },
        transfer: shareMaterialTransferables(material),
      };
    }
    case "createShareLinkMaterial": {
      const material = await createShareLinkMaterial(request.input, (chunk) => {
        scope.postMessage(
          {
            id: request.id,
            ok: true,
            progress: { type: "shareMaterial", ...chunk },
          },
          transferableBuffers(chunk.wrappers),
        );
      });
      return {
        result: { type: "createShareLinkMaterial", result: material },
        transfer: [
          ...shareMaterialTransferables(material),
          ...transferableBuffers([material.linkKey, material.accessHash]),
        ],
      };
    }
    case "revealShareLinkKey": {
      const secret = await revealShareLinkKey(request.input);
      return {
        result: { type: "revealShareLinkKey", result: secret },
        transfer: transferableBuffers([secret.linkKey]),
      };
    }
    case "bindShareKey": {
      const ownerKey = await bindShareKey(request.input);
      return {
        result: { type: "bindShareKey", result: ownerKey },
        transfer: transferableBuffers([
          ownerKey.wrapperId,
          ownerKey.ciphertext,
        ]),
      };
    }
    case "ownKeyFingerprint":
      return {
        result: {
          type: "ownKeyFingerprint",
          fingerprint: toBase64Url(requireIdentity().fingerprint),
        },
      };
    case "acceptContact":
      return {
        result: {
          type: "acceptContact",
          signature: await acceptContact(request.contact),
        },
      };
    case "openLinkSession":
      await openLinkSession(request.input);
      return { result: { type: "openLinkSession" } };
    case "rotateShareMaterial": {
      const material = await rotateShareMaterial(request.input, (chunk) => {
        scope.postMessage(
          {
            id: request.id,
            ok: true,
            progress: { type: "shareMaterial", ...chunk },
          },
          transferableBuffers(chunk.wrappers),
        );
      });
      return {
        result: {
          type: "rotateShareMaterial",
          result: material,
        },
        transfer: shareMaterialTransferables(material),
      };
    }
  }
}

function shareMaterialTransferables(
  material: VaultShareMaterialResult,
): Transferable[] {
  return transferableBuffers([
    ...material.wrappers,
    ...material.envelopes.flatMap((envelope) => [
      envelope.canonicalCbor,
      envelope.signature,
    ]),
    material.ownerEpochKey.wrapperId,
    material.ownerEpochKey.ciphertext,
  ]);
}

function transferableBuffers(values: Uint8Array[]): Transferable[] {
  return [...new Set(values.map((value) => value.buffer as ArrayBuffer))];
}

async function preflightArgon2id(): Promise<void> {
  const salt = randomBytes(16);
  let result: Uint8Array | null = null;
  try {
    result = sodium.crypto_pwhash(
      ARGON2ID_PROFILE.outputBytes,
      "aeralyth-device-preflight-v1",
      salt,
      ARGON2ID_PROFILE.operations,
      ARGON2ID_PROFILE.memoryBytes,
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
    if (result.length !== ARGON2ID_PROFILE.outputBytes) {
      throw new Error("Argon2id preflight returned an invalid key.");
    }
  } catch {
    throw vaultError(
      "UNSUPPORTED_DEVICE",
      "This device cannot allocate the 256 MiB required by the vault KDF.",
    );
  } finally {
    wipe(salt, result);
  }
}

function deriveAuthCredential(
  username: string,
  password: string,
  encodedSalt: string,
): string {
  const salt = fromBase64Url(encodedSalt);
  const normalizedUsername = normalizeAccountUsername(username);
  const passwordBytes = utf8(
    `aeralyth/account-auth/v1/${normalizedUsername}\0${password}`,
  );
  let credential: Uint8Array | null = null;
  try {
    if (salt.length !== 16 || !normalizedUsername) {
      throw new Error("The account authentication parameters are invalid.");
    }
    credential = sodium.crypto_pwhash(
      ACCOUNT_AUTH_KDF.outputBytes,
      passwordBytes,
      salt,
      ACCOUNT_AUTH_KDF.operations,
      ACCOUNT_AUTH_KDF.memoryBytes,
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    );
    return toBase64Url(credential);
  } finally {
    wipe(salt, passwordBytes, credential);
  }
}

/**
 * What proves the password to the server. It comes from the same calculation
 * as the key that opens the vault, so guessing against the one the server
 * stores costs as much as guessing against the vault itself, and an account
 * can be renamed without changing it.
 *
 * `keep` holds the calculation for the step that needs it next: opening,
 * creating or re-wrapping the vault with this password and salt.
 */
async function derivePasswordCredential(
  password: string,
  encodedSalt: string,
  keep: boolean,
): Promise<string> {
  const salt = accountSalt(encodedSalt);
  let credential: Uint8Array | null = null;
  try {
    const base = await derivePasswordBase(password, salt);
    if (keep) keepPassword({ password, salt: encodedSalt, base });
    credential = await deriveKeyMaterial(base, salt, PASSWORD_CREDENTIAL_INFO);
    return toBase64Url(credential);
  } finally {
    wipe(salt, credential);
  }
}

function accountSalt(encoded: string): Uint8Array {
  const salt = fromBase64Url(encoded);
  if (salt.length !== 16) {
    throw new Error("The account authentication parameters are invalid.");
  }
  return salt;
}

function keepPassword(kept: KeptPassword): void {
  keptPasswords = [
    ...keptPasswords.filter(
      ({ password, salt }) => password !== kept.password || salt !== kept.salt,
    ),
    kept,
  ].slice(-MAX_KEPT_PASSWORDS);
}

/** The key a password gives with a salt, calculated unless it was kept. */
async function derivePasswordBase(
  password: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  const encodedSalt = toBase64Url(salt);
  const kept = keptPasswords.find(
    (entry) => entry.password === password && entry.salt === encodedSalt,
  );
  if (kept) return kept.base;
  const material = derivePasswordMaterial(password, salt);
  try {
    return await importHkdf(material);
  } finally {
    wipe(material);
  }
}

async function setupVault(
  password: string,
  salt?: string,
): Promise<VaultSetupResult> {
  validatePassword(password);
  await preflightArgon2id();
  lockVault();

  const rootMaterial = randomBytes(32);
  const recoveryMaterial = randomBytes(32);
  const kdfSalt = salt ? accountSalt(salt) : randomBytes(16);
  const recoverySalt = randomBytes(16);
  const passwordWrapperId = randomBytes(16);
  const recoveryWrapperId = randomBytes(16);
  const identityRecordId = randomBytes(16);
  const accountStateRecordId = randomBytes(16);
  let importedRoot: CryptoKey | null = null;

  try {
    const passwordBase = await derivePasswordBase(password, kdfSalt);
    const recoveryBase = await importHkdf(recoveryMaterial);
    const [passwordCiphertext, recoveryCiphertext] = await Promise.all([
      wrapRootMaterial(
        rootMaterial,
        passwordBase,
        "password-root",
        passwordWrapperId,
        passwordWrapperId,
        1,
      ),
      wrapRootMaterial(
        rootMaterial,
        recoveryBase,
        "recovery-root",
        concatBytes(recoverySalt, recoveryWrapperId),
        recoveryWrapperId,
        1,
      ),
    ]);

    importedRoot = await importHkdf(rootMaterial);
    const x25519 = sodium.crypto_box_keypair();
    const ed25519 = sodium.crypto_sign_keypair();
    const [fingerprint, privateCiphertext, accountStateCiphertext] =
      await Promise.all([
        sha256Parts(x25519.publicKey, ed25519.publicKey),
        encryptRootRecord(
          importedRoot,
          "identity-private",
          identityRecordId,
          1,
          concatBytes(x25519.privateKey, ed25519.privateKey),
        ),
        encryptRootRecord(
          importedRoot,
          "account-state",
          accountStateRecordId,
          1,
          utf8('{"formatVersion":1,"nodeKeyVersion":1}'),
        ),
      ]);
    identity = {
      keyVersion: 1,
      x25519PublicKey: x25519.publicKey,
      x25519PrivateKey: x25519.privateKey,
      ed25519PublicKey: ed25519.publicKey,
      ed25519PrivateKey: ed25519.privateKey,
      fingerprint,
    };
    await holdRootMaterial(rootMaterial);
    rootKey = importedRoot;

    const kdf: VaultKdf = {
      algorithm: ARGON2ID_PROFILE.algorithm,
      salt: toBase64Url(kdfSalt),
      operations: ARGON2ID_PROFILE.operations,
      memoryBytes: ARGON2ID_PROFILE.memoryBytes,
      outputBytes: ARGON2ID_PROFILE.outputBytes,
    };
    const payload: VaultSetupPayload = {
      formatVersion: VAULT_FORMAT_VERSION,
      kdf,
      passwordWrapper: {
        id: toBase64Url(passwordWrapperId),
        ciphertext: toBase64Url(passwordCiphertext),
      },
      recoveryWrapper: {
        salt: toBase64Url(recoverySalt),
        id: toBase64Url(recoveryWrapperId),
        ciphertext: toBase64Url(recoveryCiphertext),
      },
      identity: {
        keyVersion: 1,
        x25519PublicKey: toBase64Url(x25519.publicKey),
        ed25519PublicKey: toBase64Url(ed25519.publicKey),
        fingerprintSha256: toBase64Url(fingerprint),
        privateRecordId: toBase64Url(identityRecordId),
        privateCiphertext: toBase64Url(privateCiphertext),
      },
      accountStateRecordId: toBase64Url(accountStateRecordId),
      encryptedAccountState: toBase64Url(accountStateCiphertext),
    };

    keptPasswords = [];
    return {
      payload,
      recoveryCode: bs58check.encode(recoveryMaterial),
    };
  } catch (error) {
    if (!rootKey) {
      lockVault();
    }
    throw error;
  } finally {
    wipe(
      rootMaterial,
      recoveryMaterial,
      kdfSalt,
      recoverySalt,
      passwordWrapperId,
      recoveryWrapperId,
      identityRecordId,
      accountStateRecordId,
    );
  }
}

async function unlockVault(
  password: string,
  material: VaultUnlockMaterial,
): Promise<VaultUnlockResult> {
  assertUnlockMaterial(material);
  lockVault();
  const salt = fromBase64Url(material.kdf.salt);
  const wrapperId = fromBase64Url(material.passwordWrapper.id);
  let rootMaterial: Uint8Array | null = null;

  try {
    const passwordBase = await derivePasswordBase(password, salt);
    rootMaterial = await unwrapRootMaterial(
      fromBase64Url(material.passwordWrapper.ciphertext),
      passwordBase,
      "password-root",
      wrapperId,
      wrapperId,
      material.vaultVersion,
    );
    await installUnlockedMaterial(rootMaterial, material);
    keptPasswords = [];
    return {
      vaultVersion: material.vaultVersion,
      identityFingerprint: material.identity.fingerprintSha256,
    };
  } catch (error) {
    lockVault();
    if (error instanceof DOMException && error.name === "OperationError") {
      throw vaultError("INVALID_PASSWORD", "The vault password is incorrect.");
    }
    throw error;
  } finally {
    wipe(salt, wrapperId, rootMaterial);
  }
}

async function rewrapVaultPassword(
  currentPassword: string,
  newPassword: string,
  material: VaultUnlockMaterial,
  newSalt?: string,
): Promise<VaultPasswordRewrapResult> {
  assertUnlockMaterial(material);
  validatePassword(newPassword);
  lockVault();

  const currentSalt = fromBase64Url(material.kdf.salt);
  const currentWrapperId = fromBase64Url(material.passwordWrapper.id);
  const nextSalt = newSalt ? accountSalt(newSalt) : randomBytes(16);
  const nextWrapperId = randomBytes(16);
  let rootMaterial: Uint8Array | null = null;

  try {
    const currentPasswordBase = await derivePasswordBase(
      currentPassword,
      currentSalt,
    );
    rootMaterial = await unwrapRootMaterial(
      fromBase64Url(material.passwordWrapper.ciphertext),
      currentPasswordBase,
      "password-root",
      currentWrapperId,
      currentWrapperId,
      material.vaultVersion,
    );
    await installUnlockedMaterial(rootMaterial, material);

    const nextPasswordBase = await derivePasswordBase(newPassword, nextSalt);
    const unsignedPayload: Omit<VaultPasswordRewrapPayload, "proofSignature"> =
      {
        expectedVaultVersion: material.vaultVersion,
        kdf: {
          algorithm: ARGON2ID_PROFILE.algorithm,
          salt: toBase64Url(nextSalt),
          operations: ARGON2ID_PROFILE.operations,
          memoryBytes: ARGON2ID_PROFILE.memoryBytes,
          outputBytes: ARGON2ID_PROFILE.outputBytes,
        },
        passwordWrapper: {
          id: toBase64Url(nextWrapperId),
          ciphertext: toBase64Url(
            await wrapRootMaterial(
              rootMaterial,
              nextPasswordBase,
              "password-root",
              nextWrapperId,
              nextWrapperId,
              material.vaultVersion,
            ),
          ),
        },
      };
    const proof = encodeVaultPasswordRewrapProof(unsignedPayload);
    const proofSignature = sodium.crypto_sign_detached(
      proof,
      requireIdentity().ed25519PrivateKey,
    );
    keptPasswords = [];
    try {
      return {
        payload: {
          ...unsignedPayload,
          proofSignature: toBase64Url(proofSignature),
        },
      };
    } finally {
      wipe(proof, proofSignature);
    }
  } catch (error) {
    lockVault();
    if (error instanceof DOMException && error.name === "OperationError") {
      throw vaultError(
        "INVALID_PASSWORD",
        "The current password is incorrect.",
      );
    }
    throw error;
  } finally {
    wipe(currentSalt, currentWrapperId, nextSalt, nextWrapperId, rootMaterial);
  }
}

async function resumeVaultSession(
  sessionId: string,
  sessionBinding: string,
  material: VaultUnlockMaterial,
): Promise<VaultResumeResult> {
  assertUnlockMaterial(material);
  assertVaultResumeSessionId(sessionId);
  const now = Date.now();
  const stored = await readVaultResumeSession(sessionId);
  if (
    !stored ||
    !isStoredVaultResumeSession(stored) ||
    !validVaultResumeExpiration(stored.expiresAt, now) ||
    stored.identityFingerprint !== material.identity.fingerprintSha256 ||
    stored.vaultVersion !== material.vaultVersion
  ) {
    await deleteVaultResumeSession(sessionId).catch(() => undefined);
    return { resumed: false };
  }

  lockVault();
  let rootMaterial: Uint8Array | null = null;
  try {
    // A record written during another sign-in session does not open here.
    rootMaterial = new Uint8Array(
      await crypto.subtle.decrypt(
        resumeSealAlgorithm(stored),
        await resumeSealKey(sessionBinding, new Uint8Array(stored.salt)),
        stored.sealedRoot,
      ),
    );
    await installUnlockedMaterial(rootMaterial, material);
    activeResumeSessionId = sessionId;
    return { resumed: true, expiresAt: stored.expiresAt };
  } catch {
    lockVault();
    await deleteVaultResumeSession(sessionId).catch(() => undefined);
    return { resumed: false };
  } finally {
    wipe(rootMaterial);
  }
}

async function persistVaultResumeSession(
  sessionId: string,
  sessionBinding: string,
  expiresAt: number,
  vaultVersion: number,
): Promise<void> {
  assertVaultResumeSessionId(sessionId);
  assertVaultResumeExpiration(expiresAt);
  if (!Number.isSafeInteger(vaultVersion) || vaultVersion < 1) {
    throw new Error("The vault resume version is invalid.");
  }
  requireRootKey();
  const sessionGeneration = vaultSessionGeneration;
  const head = {
    sessionId,
    identityFingerprint: toBase64Url(requireIdentity().fingerprint),
    vaultVersion,
  };
  const salt = randomBytes(RESUME_SALT_BYTES);
  const rootMaterial = await openHeldRootMaterial();
  let stored: StoredVaultResumeSession;
  try {
    stored = {
      ...head,
      expiresAt,
      salt: toArrayBuffer(salt),
      sealedRoot: await crypto.subtle.encrypt(
        resumeSealAlgorithm(head),
        await resumeSealKey(sessionBinding, salt),
        asBufferSource(rootMaterial),
      ),
    };
  } finally {
    wipe(rootMaterial);
  }
  assertVaultSession(sessionGeneration);
  await writeVaultResumeSession(stored);
  activeResumeSessionId = sessionId;
}

/** The key for a resume record: only this sign-in session can derive it. */
async function resumeSealKey(
  sessionBinding: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  if (sessionBinding.length < 16 || sessionBinding.length > 1_024) {
    throw new Error("The vault session binding is invalid.");
  }
  const binding = utf8(sessionBinding);
  try {
    return await deriveAesKey(
      await importHkdf(binding),
      salt,
      "aeralyth/vault-resume/key/v2",
    );
  } finally {
    wipe(binding);
  }
}

function resumeSealAlgorithm(
  record: Pick<
    StoredVaultResumeSession,
    "sessionId" | "identityFingerprint" | "vaultVersion"
  >,
): AesGcmParams {
  // Every record derives its own key from a fresh salt, so the nonce is fixed.
  return {
    name: "AES-GCM",
    iv: asBufferSource(zeroNonce()),
    additionalData: asBufferSource(
      utf8(
        `aeralyth/vault-resume/v2/${record.sessionId}/${record.identityFingerprint}/${record.vaultVersion}`,
      ),
    ),
    tagLength: 128,
  };
}

/**
 * Keeps the root key's bytes for a resume record without leaving them readable
 * in memory: they are encrypted under a key that cannot leave this worker.
 */
async function holdRootMaterial(rootMaterial: Uint8Array): Promise<void> {
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: asBufferSource(zeroNonce()), tagLength: 128 },
    key,
    asBufferSource(rootMaterial),
  );
  heldRoot = { key, ciphertext: new Uint8Array(ciphertext) };
}

async function openHeldRootMaterial(): Promise<Uint8Array> {
  const held = heldRoot;
  if (!held) throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: asBufferSource(zeroNonce()), tagLength: 128 },
      held.key,
      asBufferSource(held.ciphertext),
    ),
  );
}

async function extendVaultResumeSession(
  sessionId: string,
  expiresAt: number,
): Promise<void> {
  assertVaultResumeSessionId(sessionId);
  assertVaultResumeExpiration(expiresAt);
  if (activeResumeSessionId !== sessionId) {
    throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  }
  const activeRoot = requireRootKey();
  const activeIdentity = requireIdentity();
  const database = await openMetadataDatabase();
  const transaction = database.transaction(
    VAULT_RESUME_SESSION_STORE,
    "readwrite",
  );
  const store = transaction.objectStore(VAULT_RESUME_SESSION_STORE);
  const request = store.get(sessionId);
  let updated = false;
  request.onsuccess = () => {
    const stored: unknown = request.result;
    if (
      activeRoot !== rootKey ||
      activeResumeSessionId !== sessionId ||
      !isStoredVaultResumeSession(stored) ||
      stored.identityFingerprint !== toBase64Url(activeIdentity.fingerprint)
    )
      return;
    store.put({ ...stored, expiresAt });
    updated = true;
  };
  await transactionComplete(transaction);
  if (!updated) throw new Error("The vault resume session is unavailable.");
}

async function recoverVault(
  recoveryCode: string,
  newPassword: string,
  material: VaultUnlockMaterial,
  newSalt?: string,
): Promise<VaultRecoveryResult> {
  assertUnlockMaterial(material);
  validatePassword(newPassword);
  let recoveryMaterial: Uint8Array;
  try {
    recoveryMaterial = bs58check.decode(recoveryCode.trim());
  } catch {
    throw vaultError("INVALID_RECOVERY_CODE", "The recovery key is invalid.");
  }
  if (recoveryMaterial.length !== 32) {
    wipe(recoveryMaterial);
    throw vaultError("INVALID_RECOVERY_CODE", "The recovery key is invalid.");
  }

  const wrapperId = fromBase64Url(material.recoveryWrapper.id);
  let rootMaterial: Uint8Array | null = null;
  try {
    const recoveryBase = await importHkdf(recoveryMaterial);
    rootMaterial = await unwrapRootMaterial(
      fromBase64Url(material.recoveryWrapper.ciphertext),
      recoveryBase,
      "recovery-root",
      concatBytes(fromBase64Url(material.recoveryWrapper.salt), wrapperId),
      wrapperId,
      material.vaultVersion,
    );
    await installUnlockedMaterial(rootMaterial, material);
    const payload = await buildRewrapPayload(
      newPassword,
      rootMaterial,
      material.vaultVersion,
      true,
      newSalt,
    );
    keptPasswords = [];
    return payload;
  } catch (error) {
    lockVault();
    if (error instanceof DOMException && error.name === "OperationError") {
      throw vaultError("INVALID_RECOVERY_CODE", "The recovery key is invalid.");
    }
    throw error;
  } finally {
    wipe(recoveryMaterial, wrapperId, rootMaterial);
  }
}

async function buildRewrapPayload(
  password: string,
  rootMaterial: Uint8Array,
  currentVaultVersion: number,
  recovery: boolean,
  salt?: string,
): Promise<VaultRecoveryResult> {
  const newVersion = currentVaultVersion + 1;
  const kdfSalt = salt ? accountSalt(salt) : randomBytes(16);
  const recoverySalt = randomBytes(16);
  const passwordWrapperId = randomBytes(16);
  const recoveryWrapperId = randomBytes(16);
  const accountStateRecordId = randomBytes(16);
  const newRecoveryMaterial = randomBytes(32);

  try {
    const passwordBase = await derivePasswordBase(password, kdfSalt);
    const recoveryBase = await importHkdf(newRecoveryMaterial);
    const activeRoot = requireRootKey();
    const unsignedPayload: Omit<VaultRewrapPayload, "proofSignature"> = {
      expectedVaultVersion: currentVaultVersion,
      recovery,
      kdf: {
        algorithm: ARGON2ID_PROFILE.algorithm,
        salt: toBase64Url(kdfSalt),
        operations: ARGON2ID_PROFILE.operations,
        memoryBytes: ARGON2ID_PROFILE.memoryBytes,
        outputBytes: ARGON2ID_PROFILE.outputBytes,
      },
      passwordWrapper: {
        id: toBase64Url(passwordWrapperId),
        ciphertext: toBase64Url(
          await wrapRootMaterial(
            rootMaterial,
            passwordBase,
            "password-root",
            passwordWrapperId,
            passwordWrapperId,
            newVersion,
          ),
        ),
      },
      recoveryWrapper: {
        salt: toBase64Url(recoverySalt),
        id: toBase64Url(recoveryWrapperId),
        ciphertext: toBase64Url(
          await wrapRootMaterial(
            rootMaterial,
            recoveryBase,
            "recovery-root",
            concatBytes(recoverySalt, recoveryWrapperId),
            recoveryWrapperId,
            newVersion,
          ),
        ),
      },
      accountStateRecordId: toBase64Url(accountStateRecordId),
      encryptedAccountState: toBase64Url(
        await encryptRootRecord(
          activeRoot,
          "account-state",
          accountStateRecordId,
          newVersion,
          utf8('{"formatVersion":1,"nodeKeyVersion":1}'),
        ),
      ),
    };
    const proof = encodeVaultRewrapProof(unsignedPayload);
    const proofSignature = sodium.crypto_sign_detached(
      proof,
      requireIdentity().ed25519PrivateKey,
    );
    const payload: VaultRewrapPayload = {
      ...unsignedPayload,
      proofSignature: toBase64Url(proofSignature),
    };
    wipe(proof, proofSignature);
    return {
      payload,
      recoveryCode: bs58check.encode(newRecoveryMaterial),
    };
  } finally {
    wipe(
      kdfSalt,
      recoverySalt,
      passwordWrapperId,
      recoveryWrapperId,
      accountStateRecordId,
      newRecoveryMaterial,
    );
  }
}

async function installUnlockedMaterial(
  rootMaterial: Uint8Array,
  material: VaultUnlockMaterial,
): Promise<void> {
  const importedRoot = await importHkdf(rootMaterial);
  await holdRootMaterial(rootMaterial);
  await installUnlockedRoot(importedRoot, material);
}

async function installUnlockedRoot(
  importedRoot: CryptoKey,
  material: VaultUnlockMaterial,
): Promise<void> {
  const privateRecordId = fromBase64Url(material.identity.privateRecordId);
  const privateBytes = await decryptRootRecord(
    importedRoot,
    "identity-private",
    privateRecordId,
    material.identity.keyVersion,
    fromBase64Url(material.identity.privateCiphertext),
  );
  if (privateBytes.length !== 96) {
    wipe(privateBytes, privateRecordId);
    throw new Error("The encrypted identity record is invalid.");
  }
  const x25519PrivateKey = privateBytes.slice(0, 32);
  const ed25519PrivateKey = privateBytes.slice(32);
  const x25519PublicKey = fromBase64Url(material.identity.x25519PublicKey);
  const ed25519PublicKey = fromBase64Url(material.identity.ed25519PublicKey);
  const fingerprint = await sha256Parts(x25519PublicKey, ed25519PublicKey);
  const expectedFingerprint = fromBase64Url(
    material.identity.fingerprintSha256,
  );
  if (!equalBytes(fingerprint, expectedFingerprint)) {
    wipe(
      privateBytes,
      privateRecordId,
      x25519PrivateKey,
      ed25519PrivateKey,
      x25519PublicKey,
      ed25519PublicKey,
      fingerprint,
      expectedFingerprint,
    );
    throw new Error("The identity fingerprint does not match its public keys.");
  }
  const derivedX25519PublicKey =
    sodium.crypto_scalarmult_base(x25519PrivateKey);
  const derivedEd25519PublicKey =
    sodium.crypto_sign_ed25519_sk_to_pk(ed25519PrivateKey);
  if (
    !equalBytes(derivedX25519PublicKey, x25519PublicKey) ||
    !equalBytes(derivedEd25519PublicKey, ed25519PublicKey)
  ) {
    wipe(derivedX25519PublicKey, derivedEd25519PublicKey);
    throw new Error(
      "The encrypted identity private keys do not match their public keys.",
    );
  }
  wipe(derivedX25519PublicKey, derivedEd25519PublicKey);

  const cacheKey = await deriveAesKey(
    importedRoot,
    utf8("aeralyth/metadata-cache/salt/v1"),
    "aeralyth/metadata-cache/key/v1",
  );
  rootKey = importedRoot;
  metadataCacheKey = cacheKey;
  metadataCacheNamespace = toBase64Url(fingerprint);
  vaultSessionGeneration += 1;
  identity = {
    keyVersion: material.identity.keyVersion,
    x25519PublicKey,
    x25519PrivateKey,
    ed25519PublicKey,
    ed25519PrivateKey,
    fingerprint,
  };
  wipe(privateBytes, privateRecordId, expectedFingerprint);
}

function lockVault(): void {
  vaultSessionGeneration += 1;
  linkSession = null;
  if (identity) {
    wipe(
      identity.x25519PublicKey,
      identity.x25519PrivateKey,
      identity.ed25519PublicKey,
      identity.ed25519PrivateKey,
      identity.fingerprint,
    );
  }
  identity = null;
  rootKey = null;
  heldRoot = null;
  metadataCacheKey = null;
  metadataCacheNamespace = null;
  activeResumeSessionId = null;
  nodeKeys.clear();
  ownedPlacements.clear();
  seenRecords.clear();
  nodeOpenFlights.clear();
  verifiedDownloads.clear();
  shareEpochKeys.clear();
  metadataRevision.clear();
  shareContextCache.clear();
  for (const operation of metadataOperations.values()) {
    operation.cancelled = true;
  }
  metadataOperations.clear();
  metadataMemoryCache.clear();
  metadataMemorySizes.clear();
  metadataMemoryBytes = 0;
  for (const [sessionId, session] of encryptionSessions) {
    abortEncryption(sessionId, session.nodeId);
  }
  for (const sessionId of decryptionSessions.keys()) {
    abortDecryption(sessionId);
  }
}

async function decryptShareContexts(
  contexts: VaultActiveShareContext[],
  cacheKey?: string,
): Promise<Array<[string, ShareContext]>> {
  if (cacheKey) {
    const fingerprint = JSON.stringify(
      contexts.map(({ shareId, epoch, rootNodeId, wrapperId, ciphertext }) => [
        shareId,
        epoch,
        rootNodeId,
        wrapperId,
        ciphertext,
      ]),
    );
    return shareContextCache.getOrLoad(cacheKey, fingerprint, () =>
      decryptShareContexts(contexts),
    );
  }
  const root = requireRootKey();
  const loadedEntries = await mapWithConcurrency(
    contexts,
    SHARE_SIDECAR_CRYPTO_CONCURRENCY,
    async (context) => {
      const { shareId, epoch, rootNodeId } = context;
      if (
        epoch < 1 ||
        !/^shr_[A-Za-z0-9_-]+$/u.test(shareId) ||
        !isVaultNodeId(rootNodeId)
      ) {
        throw new Error("The server returned an invalid active share context.");
      }
      const ownerKey = decodeShareOwnerKey(context);
      if (!isBoundOwnerKey(ownerKey)) {
        throw vaultError(
          "SHARE_KEY_UNBOUND",
          "The share key does not name the shared item yet.",
        );
      }
      const raw = await openShareOwnerKey(root, context, ownerKey);
      try {
        return [
          shareId,
          { epoch, rootNodeId, key: await importHkdf(raw) },
        ] as const;
      } finally {
        wipe(raw);
      }
    },
  );
  const loaded = new Map(loadedEntries);
  if (loaded.size !== contexts.length) {
    throw new Error("The active share context set contains duplicates.");
  }
  return Array.from(loaded);
}

async function startEncryption(
  input: VaultEncryptionInput,
): Promise<VaultEncryptionStart> {
  requireRootKey();
  const sessionGeneration = vaultSessionGeneration;
  const nodeId = input.nodeId ?? randomPrefixedId("fil_");
  validateNodeId(nodeId);
  const generationNumber = input.generationNumber ?? 1;
  const recordVersion = input.recordVersion ?? 1;
  const generationId = randomBytes(16);
  const previousRecordHash = input.previousRecordHash
    ? fromBase64Url(input.previousRecordHash)
    : null;
  if ((recordVersion === 1) !== (previousRecordHash === null)) {
    wipe(generationId, previousRecordHash);
    throw new Error("The node record chain is invalid.");
  }
  if (input.parentId && !nodeKeys.has(input.parentId)) {
    wipe(generationId, previousRecordHash);
    throw vaultError(
      "PARENT_KEY_REQUIRED",
      `Unlock the parent folder first:${input.parentId}`,
    );
  }

  const nodeMaterial = randomBytes(32);
  let wrapperId: Uint8Array | null = null;
  let wrapperCiphertext: Uint8Array | null = null;
  let ownerWrapper: Uint8Array | null = null;
  let manifest: VaultManifest | null = null;
  let sessionStored = false;
  try {
    const nodeKey = await importHkdf(nodeMaterial);
    const paddedBytes =
      input.entryType === "file" ? padmeLength(input.plaintextBytes) : 0;
    const layout =
      input.entryType === "file"
        ? encryptedLength(paddedBytes)
        : { chunkCount: 0, ciphertextBytes: 0 };
    const contentKey =
      input.entryType === "file"
        ? await deriveAesKey(
            nodeKey,
            generationId,
            `aeralyth/content/v1/${nodeId}/${generationNumber}`,
          )
        : null;
    assertVaultSession(sessionGeneration);
    wrapperId = randomBytes(16);
    const wrapperKind = input.parentId ? 2 : 1;
    const parentLease = input.parentId ? pinNodeKey(input.parentId) : null;
    const wrappingKey = input.parentId
      ? (parentLease?.value ?? null)
      : requireRootKey();
    if (!wrappingKey) {
      throw vaultError("PARENT_KEY_REQUIRED", "The parent folder is locked.");
    }
    const wrapperPurpose = nodeWrapperPurpose(wrapperKind, nodeId);
    try {
      wrapperCiphertext = await encryptDerivedRecord(
        wrappingKey,
        wrapperId,
        wrapperPurpose,
        toBase64Url(wrapperId),
        recordVersion,
        nodeMaterial,
      );
      assertVaultSession(sessionGeneration);
    } finally {
      parentLease?.release();
    }
    ownerWrapper = encodeWrapper({
      formatVersion: VAULT_FORMAT_VERSION,
      wrapperId,
      kind: wrapperKind,
      nodeId,
      parentNodeId: input.parentId,
      generationId: null,
      shareId: null,
      epoch: null,
      recordVersion,
      ciphertext: wrapperCiphertext,
      aadSchemaId: VAULT_AAD_SCHEMA_ID,
    });
    manifest = {
      name: normalizeName(input.name),
      mimeType: input.mimeType?.slice(0, 255) || null,
      entryType: input.entryType,
      plaintextBytes: input.entryType === "file" ? input.plaintextBytes : 0,
      paddedBytes,
      lastModified: Math.max(0, Math.trunc(input.lastModified)),
      parentId: input.parentId,
      chunkCount: layout.chunkCount,
      generationId: new Uint8Array(generationId),
      createdAt: Date.now(),
    };
    const sessionId = randomPrefixedId("ves_");
    assertVaultSession(sessionGeneration);
    encryptionSessions.set(sessionId, {
      id: sessionId,
      sessionGeneration,
      nodeId,
      parentId: input.parentId,
      nodeKey,
      contentKey,
      generationNumber,
      generationId,
      recordVersion,
      previousRecordHash,
      manifest,
      ciphertextLength: layout.ciphertextBytes,
      chunkCount: layout.chunkCount,
      encryptedChunks: 0,
      consumedPlaintext: 0,
      leaves: [],
      ownerWrapper,
    });
    sessionStored = true;

    return {
      sessionId,
      nodeId,
      generationNumber,
      generationId: toBase64Url(generationId),
      recordVersion,
      paddedBytes,
      ciphertextLength: layout.ciphertextBytes,
      chunkCount: layout.chunkCount,
    };
  } finally {
    wipe(nodeMaterial, wrapperId, wrapperCiphertext);
    if (!sessionStored) {
      wipe(
        generationId,
        previousRecordHash,
        ownerWrapper,
        manifest?.generationId,
      );
    }
  }
}

async function encryptChunk(
  sessionId: string,
  chunkIndex: number,
  plaintext: Uint8Array,
): Promise<VaultEncryptedChunk> {
  let session: EncryptionSession;
  try {
    session = requireEncryptionSession(sessionId);
  } catch (error) {
    // A lock can remove the session while this operation waits behind another
    // request for the same session. The transferred plaintext is worker-owned
    // by then and must be wiped even though encryption never starts.
    wipe(plaintext);
    throw error;
  }
  if (
    !session.contentKey ||
    chunkIndex !== session.encryptedChunks ||
    chunkIndex >= session.chunkCount
  ) {
    wipe(plaintext);
    throw new Error(
      "Encryption chunks must be submitted exactly once and in order.",
    );
  }
  const expectedPaddedLength = Math.min(
    VAULT_CRYPTO_CHUNK_BYTES,
    session.manifest.paddedBytes - chunkIndex * VAULT_CRYPTO_CHUNK_BYTES,
  );
  const remainingPlaintext =
    session.manifest.plaintextBytes - session.consumedPlaintext;
  const expectedSourceLength = Math.min(
    expectedPaddedLength,
    Math.max(0, remainingPlaintext),
  );
  if (plaintext.length !== expectedSourceLength) {
    wipe(plaintext);
    throw new Error("The plaintext chunk has an unexpected length.");
  }
  const padded =
    expectedSourceLength === expectedPaddedLength
      ? plaintext
      : new Uint8Array(expectedPaddedLength);
  if (padded !== plaintext) {
    padded.set(plaintext);
    fillRandomBytes(padded.subarray(expectedSourceLength));
  }
  const aad = encodeChunkAad({
    nodeId: session.nodeId,
    generationNumber: session.generationNumber,
    generationId: session.generationId,
    chunkIndex,
    plaintextLength: expectedPaddedLength,
  });
  // Never reuse a reserved nonce, even if WebCrypto later fails.
  session.encryptedChunks += 1;
  session.consumedPlaintext += plaintext.length;
  try {
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(chunkNonce(chunkIndex)),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        session.contentKey,
        asBufferSource(padded),
      ),
    );
    try {
      assertEncryptionSessionActive(sessionId, session);
      const leaf = await incrementalCiphertextLeafHash(chunkIndex, ciphertext);
      try {
        assertEncryptionSessionActive(sessionId, session);
        session.leaves[chunkIndex] = leaf;
      } catch (error) {
        wipe(leaf);
        throw error;
      }
      return {
        ciphertext: ciphertext.buffer,
        ciphertextBytes: ciphertext.length,
      };
    } catch (error) {
      wipe(ciphertext);
      throw error;
    }
  } catch (error) {
    if (encryptionSessions.get(sessionId) === session)
      abortEncryption(sessionId, session.nodeId);
    throw error;
  } finally {
    wipe(plaintext, padded, aad);
  }
}

async function finalizeEncryption(
  sessionId: string,
): Promise<VaultEncryptionComplete> {
  const session = requireEncryptionSession(sessionId);
  const activeIdentity = requireIdentity();
  if (
    session.encryptedChunks !== session.chunkCount ||
    session.consumedPlaintext !== session.manifest.plaintextBytes
  ) {
    throw new Error("Not all plaintext chunks were encrypted.");
  }

  let encryptedManifest: Uint8Array | null = null;
  let manifestHash: Uint8Array | null = null;
  let ciphertextMerkleRoot: Uint8Array | null = null;
  let wrapperHashes: Uint8Array[] = [];
  let completed = false;
  try {
    const sealed = await sealManifest(
      session.nodeKey,
      session,
      session.manifest,
    );
    encryptedManifest = sealed.encryptedManifest;
    assertEncryptionSessionActive(sessionId, session);
    const canonicalWrappers = [session.ownerWrapper];
    const decodedWrappers = canonicalWrappers.map(decodeWrapper);
    wrapperHashes = await Promise.all(canonicalWrappers.map(sha256));
    assertEncryptionSessionActive(sessionId, session);
    manifestHash = await sha256(encryptedManifest);
    assertEncryptionSessionActive(sessionId, session);
    ciphertextMerkleRoot = await merkleRootFromLeaves(session.leaves);
    assertEncryptionSessionActive(sessionId, session);
    const bootstrap: VaultBootstrapRecord = {
      formatVersion: sealed.formatVersion,
      suiteId: VAULT_SUITE_ID,
      aadSchemaId: VAULT_AAD_SCHEMA_ID,
      nodeId: session.nodeId,
      generationNumber: session.generationNumber,
      generationId: session.generationId,
      manifestIv: sealed.manifestIv,
      wrapperIds: decodedWrappers.map((wrapper) => wrapper.wrapperId),
      ciphertextLength: session.ciphertextLength,
      signerKeyVersion: activeIdentity.keyVersion,
      recordVersion: session.recordVersion,
      previousRecordHash: session.previousRecordHash,
      manifestHash,
      wrapperHashes,
      ciphertextMerkleRoot,
    };
    const bootstrapCbor = encodeBootstrap(bootstrap);
    const signature = sodium.crypto_sign_detached(
      bootstrapCbor,
      activeIdentity.ed25519PrivateKey,
    );
    const complete: VaultEncryptionComplete = {
      nodeId: session.nodeId,
      generationNumber: session.generationNumber,
      generationId: toBase64Url(session.generationId),
      recordVersion: session.recordVersion,
      ciphertextLength: session.ciphertextLength,
      chunkCount: session.chunkCount,
      record: {
        bootstrapCbor,
        bootstrapSignature: signature,
        encryptedManifest,
        wrappers: canonicalWrappers,
      },
    };
    assertEncryptionSessionActive(sessionId, session);
    nodeKeys.set(session.nodeId, {
      generationId: complete.generationId,
      key: session.nodeKey,
    });
    rememberPlacement(session.nodeId, session.recordVersion, session.parentId);
    encryptionSessions.delete(sessionId);
    completed = true;
    return complete;
  } finally {
    wipe(
      manifestHash,
      ciphertextMerkleRoot,
      ...wrapperHashes,
      ...session.leaves,
    );
    if (!completed) wipe(encryptedManifest);
  }
}

function abortEncryption(sessionId: string, nodeId: string): void {
  validateNodeId(nodeId);
  const session = encryptionSessions.get(sessionId);
  if (session && session.nodeId !== nodeId) {
    throw new Error("The encryption session does not match the node.");
  }
  encryptionSessions.delete(sessionId);
  if (!session || nodeKeys.get(nodeId)?.key === session.nodeKey) {
    nodeKeys.delete(nodeId);
  }
  if (session) {
    wipe(
      session.generationId,
      session.manifest.generationId,
      session.previousRecordHash,
      session.ownerWrapper,
      ...session.leaves,
    );
  }
}

async function createShareDirectory(
  input: VaultShareDirectoryInput,
): Promise<VaultShareDirectoryResult> {
  const sessionGeneration = vaultSessionGeneration;
  const activeIdentity = requireIdentity();
  const nodeKey = getCachedNodeKey(input)?.key;
  if (!nodeKey) {
    throw vaultError(
      "NODE_KEY_REQUIRED",
      `Unlock the node before synchronizing its share directory:${input.nodeId}`,
    );
  }
  if (
    input.shareContexts.length < 1 ||
    input.shareContexts.length > 4096 ||
    !Number.isSafeInteger(input.recordVersion) ||
    input.recordVersion < 1 ||
    !Number.isSafeInteger(input.generationNumber) ||
    input.generationNumber < 1
  ) {
    throw new Error("The share-directory request is invalid.");
  }
  const generationId = fromBase64Url(input.generationId);
  const recordHash = fromBase64Url(input.recordHash);
  if (generationId.length !== 16 || recordHash.length !== 32) {
    throw new Error("The share-directory record binding is invalid.");
  }
  const contexts = await decryptShareContexts(
    input.shareContexts,
    input.shareContextCacheKey,
  );
  assertVaultSession(sessionGeneration);
  // The server says which shares cover this item. Its keys are only wrapped
  // for a share whose own folder really contains it.
  for (const [, { rootNodeId }] of contexts) {
    assertInsideShare(input.nodeId, rootNodeId);
  }
  const wrappersByShare = await mapWithConcurrency(
    contexts,
    SHARE_SIDECAR_CRYPTO_CONCURRENCY,
    async ([shareId, value]) => {
      const context = { shareId, epoch: value.epoch, epochKey: value.key };
      const metadata = createShareWrapperFromNode(
        input.nodeId,
        input.recordVersion,
        input.generationNumber,
        generationId,
        nodeKey,
        context,
        4,
      );
      if (input.entryType === "folder") return [await metadata];
      return Promise.all([
        metadata,
        createShareWrapperFromNode(
          input.nodeId,
          input.recordVersion,
          input.generationNumber,
          generationId,
          nodeKey,
          context,
          3,
        ),
      ]);
    },
  );
  assertVaultSession(sessionGeneration);
  const wrappers = wrappersByShare.flat();
  const wrapperHashes = await mapWithConcurrency(
    wrappers,
    SHARE_SIDECAR_CRYPTO_CONCURRENCY,
    sha256,
  );
  assertVaultSession(sessionGeneration);
  const wrapperRoot = await wrapperSetRoot(wrapperHashes);
  assertVaultSession(sessionGeneration);
  const directory: VaultShareDirectoryRecord = {
    formatVersion: VAULT_SHARE_DIRECTORY_VERSION,
    suiteId: VAULT_SUITE_ID,
    aadSchemaId: VAULT_AAD_SCHEMA_ID,
    nodeId: input.nodeId,
    recordVersion: input.recordVersion,
    recordHash,
    generationNumber: input.generationNumber,
    generationId,
    signerKeyVersion: activeIdentity.keyVersion,
    wrapperSetRoot: wrapperRoot,
    wrapperCount: wrappers.length,
  };
  const canonical = encodeShareDirectory(directory);
  const signature = sodium.crypto_sign_detached(
    canonical,
    activeIdentity.ed25519PrivateKey,
  );
  const result = {
    directoryCbor: canonical,
    directorySignature: signature,
    wrappers,
  };
  wipe(generationId, recordHash, wrapperRoot, ...wrapperHashes);
  return result;
}

async function openPlan(plan: VaultMetadataPlan): Promise<VaultOpenPlanResult> {
  const { manifest } = await openAndVerifyPlanSingleFlight(plan);
  rememberRecord(plan);
  const cached: VersionedMetadata = {
    status: "ready",
    nodeId: plan.nodeId,
    recordVersion: plan.recordVersion,
    recordHash: plan.recordHash,
    access: planAccess(plan),
    manifest,
  };
  rememberMetadata(cached);
  void writePersistentMetadata([cached]).catch(() => undefined);
  return { manifest };
}

async function getCachedMetadata(
  references: VaultMetadataReference[],
): Promise<VaultCachedMetadataResult[]> {
  requireRootKey();
  const sessionGeneration = vaultSessionGeneration;
  const unique = new Map<string, VaultMetadataReference>();
  for (const reference of references) {
    assertMetadataReference(reference);
    unique.set(
      metadataCacheEntryKey(reference.nodeId, reference.recordHash),
      reference,
    );
  }

  const resolved = new Map<string, VaultCachedMetadataResult>();
  const persistentMisses: VaultMetadataReference[] = [];
  for (const [key, reference] of unique) {
    const cached = metadataMemoryCache.get(key);
    if (
      cached &&
      cached.access === reference.access &&
      toBase64Url(cached.manifest.generationId) === reference.generationId
    ) {
      metadataMemoryCache.delete(key);
      metadataMemoryCache.set(key, cached);
      rememberRecord(cached);
      resolved.set(key, cached);
    } else {
      persistentMisses.push(reference);
    }
  }

  if (persistentMisses.length > 0) {
    const persisted = await readPersistentMetadata(persistentMisses).catch(
      () => [] as VersionedMetadata[],
    );
    assertVaultSession(sessionGeneration);
    for (const cached of persisted) {
      rememberMetadata(cached);
      rememberRecord(cached);
      resolved.set(
        metadataCacheEntryKey(cached.nodeId, cached.recordHash),
        cached,
      );
    }
  }

  assertVaultSession(sessionGeneration);
  return references.flatMap((reference) => {
    const cached = resolved.get(
      metadataCacheEntryKey(reference.nodeId, reference.recordHash),
    );
    return cached ? [cached] : [];
  });
}

async function openMetadataPlans(
  operationId: number,
  plans: VaultMetadataPlan[],
  concurrency: number,
  priorityCount: number,
  onPriority: (results: VaultMetadataOpenResult[]) => void,
): Promise<VaultMetadataOpenResult[]> {
  requireAnySession();
  const sessionGeneration = vaultSessionGeneration;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_METADATA_DECRYPTION_CONCURRENCY
  ) {
    throw new Error("Metadata decryption concurrency is out of range.");
  }
  if (!Number.isSafeInteger(priorityCount) || priorityCount < 0) {
    throw new Error("Metadata priority count is invalid.");
  }
  const uniquePlanKeys = new Set<string>();
  for (const plan of plans) {
    const key = metadataCacheEntryKey(plan.nodeId, plan.recordHash);
    if (uniquePlanKeys.has(key)) {
      throw new Error("The metadata batch contains a duplicate node revision.");
    }
    uniquePlanKeys.add(key);
  }
  const operation: MetadataOperation = {
    cancelled: false,
  };
  metadataOperations.set(operationId, operation);

  try {
    assertMetadataOperationActive(operation, sessionGeneration);
    const priorityBoundary = Math.min(priorityCount, plans.length);
    const priorityResults = await openMetadataPlanSet(
      plans.slice(0, priorityBoundary),
      concurrency,
      operation,
      sessionGeneration,
    );
    assertMetadataOperationActive(operation, sessionGeneration);
    const priorityReady = readyMetadataResults(priorityResults);
    for (const result of priorityReady) rememberMetadata(result);
    if (priorityResults.length > 0) onPriority(priorityResults);

    const remainingResults = await openMetadataPlanSet(
      plans.slice(priorityBoundary),
      concurrency,
      operation,
      sessionGeneration,
    );
    assertMetadataOperationActive(operation, sessionGeneration);
    const remainingReady = readyMetadataResults(remainingResults);
    for (const result of remainingReady) rememberMetadata(result);
    assertMetadataOperationActive(operation, sessionGeneration);
    persistCompletedMetadataOperation(operation, sessionGeneration, [
      ...priorityReady,
      ...remainingReady,
    ]);
    return [...priorityResults, ...remainingResults];
  } finally {
    if (
      operation.cancelled &&
      metadataOperations.get(operationId) === operation
    ) {
      metadataOperations.delete(operationId);
    } else {
      setTimeout(() => {
        if (metadataOperations.get(operationId) === operation) {
          metadataOperations.delete(operationId);
        }
      }, 1_000);
    }
  }
}

function persistCompletedMetadataOperation(
  operation: MetadataOperation,
  sessionGeneration: number,
  results: VersionedMetadata[],
): void {
  setTimeout(() => {
    if (
      !operation.cancelled &&
      sessionGeneration === vaultSessionGeneration &&
      results.length > 0
    ) {
      void writePersistentMetadata(results).catch(() => undefined);
    }
  }, 1_000);
}

async function openMetadataPlanSet(
  plans: VaultMetadataPlan[],
  concurrency: number,
  operation: MetadataOperation,
  sessionGeneration: number,
): Promise<VaultMetadataOpenResult[]> {
  if (plans.length === 0) return [];
  const results = new Array<VaultMetadataOpenResult>(plans.length);
  // The wrapper is only a scheduling hint. Every plan still goes through
  // signature, commitment, parent and manifest authentication below.
  let pending = plans.map((plan, index) => {
    let parent: string | null = null;
    if (!plan.share && !plan.link && !getCachedNodeKey(plan)) {
      try {
        parent =
          plan.wrappers
            .map((bytes) => decodeWrapper(fromBase64Url(bytes)))
            .find((wrapper) => wrapper.kind === 2)?.parentNodeId ?? null;
      } catch {
        // Report malformed wrappers through the normal verification path.
      }
    }
    return { plan, index, parent };
  });
  while (pending.length > 0) {
    const remaining = new Set(pending.map((item) => item.plan.nodeId));
    let ready = pending.filter(
      ({ parent }) => !parent || !remaining.has(parent),
    );
    // Cycles cannot unlock each other. Verify once to produce per-node errors.
    if (!ready.length) ready = pending;
    const batch = new Set(ready);
    pending = pending.filter((item) => !batch.has(item));
    const round = await mapWithConcurrency(
      ready,
      concurrency,
      async ({ plan, index }) => {
        assertMetadataOperationActive(operation, sessionGeneration);
        try {
          const { manifest } = await openAndVerifyPlan(plan, () => {
            assertMetadataOperationActive(operation, sessionGeneration);
          });
          assertMetadataOperationActive(operation, sessionGeneration);
          // An older record is still listed; `findOutdated` reports it.
          rememberRecord(plan);
          return {
            index,
            result: {
              status: "ready",
              nodeId: plan.nodeId,
              recordVersion: plan.recordVersion,
              recordHash: plan.recordHash,
              access: planAccess(plan),
              manifest,
            } satisfies VersionedMetadata,
          };
        } catch (failure) {
          assertMetadataOperationActive(operation, sessionGeneration);
          const normalized = normalizeError(failure);
          return {
            index,
            result: {
              status: "unavailable",
              nodeId: plan.nodeId,
              recordHash: plan.recordHash,
              error: normalized.message,
              ...(normalized.code ? { code: normalized.code } : {}),
            } satisfies VaultMetadataOpenResult,
          };
        }
      },
    );
    assertMetadataOperationActive(operation, sessionGeneration);
    for (const outcome of round) results[outcome.index] = outcome.result;
  }

  return results;
}

function assertMetadataOperationActive(
  operation: MetadataOperation,
  sessionGeneration: number,
): void {
  assertVaultSession(sessionGeneration);
  if (operation.cancelled) {
    throw new DOMException(
      "The metadata operation was cancelled.",
      "AbortError",
    );
  }
}

function cancelMetadataOperation(operationId: number): void {
  const operation = metadataOperations.get(operationId);
  if (!operation) return;
  operation.cancelled = true;
  // Verified results belong to the unlocked session. An older navigation
  // must never evict another operation's keys for the same nodes.
}

function readyMetadataResults(
  results: Array<VaultMetadataOpenResult | VersionedMetadata>,
): VersionedMetadata[] {
  return results.filter(
    (result): result is VersionedMetadata =>
      result.status === "ready" && "recordVersion" in result,
  );
}

function rememberMetadata(result: VersionedMetadata): void {
  const key = metadataCacheEntryKey(result.nodeId, result.recordHash);
  const previous = metadataRevision.get(result.nodeId);
  if (previous) evictMetadata(previous);
  metadataRevision.set(result.nodeId, key);
  metadataMemoryCache.set(key, result);
  const bytes = estimateMetadataBytes(result);
  metadataMemorySizes.set(key, bytes);
  metadataMemoryBytes += bytes;
  trimCombinedMetadataCaches();
}

function trimCombinedMetadataCaches(): void {
  while (
    metadataMemoryCache.size > MAX_METADATA_MEMORY_ENTRIES ||
    metadataMemoryBytes + nodeKeys.size * NODE_KEY_ACCOUNTED_BYTES >
      MAX_METADATA_MEMORY_BYTES
  ) {
    let evicted = false;
    for (const oldest of metadataMemoryCache.keys()) {
      const nodeId = metadataNodeId(oldest);
      if (nodeKeys.isPinned(nodeId)) continue;
      evictMetadata(oldest);
      evicted = true;
      break;
    }
    if (!evicted) {
      const oldestNodeKey = nodeKeys.oldestUnpinnedKey();
      if (oldestNodeKey === undefined) break;
      nodeKeys.deleteIfUnpinned(oldestNodeKey);
      evicted = true;
    }
    if (!evicted) break;
  }
}

// Replacements keep the node ID but use a fresh key. Renames and moves keep
// the generation, so they can still reuse the key across record versions.
function getCachedNodeKey(
  node: Pick<VaultMetadataPlan, "nodeId" | "generationId">,
): CachedNodeKey | null {
  const cached = nodeKeys.get(node.nodeId);
  return cached?.generationId === node.generationId ? cached : null;
}

function pinNodeKey(nodeId: string) {
  const lease = nodeKeys.pin(nodeId);
  if (!lease) return null;
  return {
    value: lease.value.key,
    release() {
      lease.release();
      trimCombinedMetadataCaches();
    },
  };
}

function metadataNodeId(key: string): string {
  const separator = key.indexOf(":");
  return separator === -1 ? key : key.slice(0, separator);
}

function evictMetadata(key: string): void {
  metadataRevision.delete(metadataNodeId(key));
  metadataMemoryCache.delete(key);
  const bytes = metadataMemorySizes.get(key);
  if (bytes !== undefined) {
    metadataMemoryBytes -= bytes;
    metadataMemorySizes.delete(key);
  }
}

function assertMetadataReference(reference: VaultMetadataReference): void {
  if (
    !isVaultNodeId(reference.nodeId) ||
    !Number.isSafeInteger(reference.recordVersion) ||
    reference.recordVersion < 1 ||
    fromBase64Url(reference.recordHash).length !== 32 ||
    fromBase64Url(reference.generationId).length !== 16
  ) {
    throw new Error("The metadata cache reference is invalid.");
  }
}

function metadataCacheEntryKey(nodeId: string, recordHash: string): string {
  return `${nodeId}:${recordHash}`;
}

/** The stored entry of each item, still encrypted. */
async function readStoredMetadata(
  nodeIds: string[],
): Promise<Array<StoredMetadataRecord | undefined>> {
  if (typeof indexedDB === "undefined" || nodeIds.length === 0) return [];
  const { namespace } = requireMetadataCacheMaterial();
  const database = await openMetadataDatabase();
  const transaction = database.transaction(METADATA_CACHE_STORE, "readonly");
  const store = transaction.objectStore(METADATA_CACHE_STORE);
  const stored = await Promise.all(
    nodeIds.map((nodeId) =>
      requestResult<StoredMetadataRecord | undefined>(
        store.get(persistentMetadataKey(namespace, { nodeId })),
      ),
    ),
  );
  await transactionComplete(transaction);
  return stored;
}

async function openStoredMetadata(
  stored: StoredMetadataRecord,
): Promise<ReturnType<typeof deserializeCachedManifest> | null> {
  const { key, namespace } = requireMetadataCacheMaterial();
  if (stored.namespace !== namespace) return null;
  const aad = metadataCacheAad(namespace, stored.nodeId, stored.recordHash);
  try {
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: stored.iv,
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        key,
        stored.ciphertext,
      ),
    );
    try {
      return deserializeCachedManifest(plaintext);
    } finally {
      wipe(plaintext);
    }
  } catch {
    return null;
  } finally {
    wipe(aad);
  }
}

/** Whether a stored entry holds a newer record than the one given. */
async function hasNewerRecord(
  stored: StoredMetadataRecord | undefined,
  record: SeenRecord & { nodeId: string },
): Promise<boolean> {
  if (
    !stored ||
    stored.nodeId !== record.nodeId ||
    stored.recordHash === record.recordHash
  ) {
    return false;
  }
  const opened = await openStoredMetadata(stored);
  if (!opened) return false;
  wipe(opened.manifest.generationId);
  return (
    opened.recordVersion !== null &&
    isOutdated(
      { recordVersion: opened.recordVersion, recordHash: stored.recordHash },
      record,
    )
  );
}

async function readPersistentMetadata(
  references: VaultMetadataReference[],
): Promise<VersionedMetadata[]> {
  const stored = await readStoredMetadata(
    references.map(({ nodeId }) => nodeId),
  );
  const unversioned: VersionedMetadata[] = [];
  const cached = await mapWithConcurrency(
    references.map((reference, index) => ({
      reference,
      stored: stored[index],
    })),
    MAX_METADATA_DECRYPTION_CONCURRENCY,
    async ({ reference, stored: record }) => {
      if (
        !record ||
        record.nodeId !== reference.nodeId ||
        record.recordHash !== reference.recordHash
      ) {
        return null;
      }
      const opened = await openStoredMetadata(record);
      if (!opened) return null;
      const { access, manifest } = opened;
      if (
        access !== reference.access ||
        toBase64Url(manifest.generationId) !== reference.generationId
      ) {
        wipe(manifest.generationId);
        return null;
      }
      const result: VersionedMetadata = {
        status: "ready",
        nodeId: reference.nodeId,
        recordVersion: opened.recordVersion ?? reference.recordVersion,
        recordHash: reference.recordHash,
        access,
        manifest,
      };
      if (opened.recordVersion === null) unversioned.push(result);
      return result;
    },
  );
  void writePersistentMetadata(unversioned).catch(() => undefined);
  return cached.filter(
    (result): result is VersionedMetadata => result !== null,
  );
}

async function writePersistentMetadata(
  results: VersionedMetadata[],
): Promise<void> {
  if (typeof indexedDB === "undefined" || results.length === 0) return;
  const { key, namespace } = requireMetadataCacheMaterial();
  const databasePromise = openMetadataDatabase();
  const stored = await readStoredMetadata(results.map(({ nodeId }) => nodeId));
  const records = await mapWithConcurrency(
    results,
    MAX_METADATA_DECRYPTION_CONCURRENCY,
    async (result, index): Promise<StoredMetadataRecord | null> => {
      // A newer entry stays, so that an older record is still noticed later.
      if (await hasNewerRecord(stored[index], result)) return null;
      const iv = randomBytes(12);
      const aad = metadataCacheAad(namespace, result.nodeId, result.recordHash);
      const plaintext = utf8(JSON.stringify(serializeCachedManifest(result)));
      try {
        const ciphertext = await crypto.subtle.encrypt(
          {
            name: "AES-GCM",
            iv: asBufferSource(iv),
            additionalData: asBufferSource(aad),
            tagLength: 128,
          },
          key,
          asBufferSource(plaintext),
        );
        return {
          key: persistentMetadataKey(namespace, result),
          namespace,
          nodeId: result.nodeId,
          recordHash: result.recordHash,
          iv: toArrayBuffer(iv),
          ciphertext,
        };
      } finally {
        // The entry keeps the buffer behind `iv`, which is not a secret.
        wipe(aad, plaintext);
      }
    },
  );

  const database = await databasePromise;
  const transaction = database.transaction(METADATA_CACHE_STORE, "readwrite");
  const store = transaction.objectStore(METADATA_CACHE_STORE);
  for (const record of records) if (record) store.put(record);
  await transactionComplete(transaction);
}

function requireMetadataCacheMaterial(): {
  key: CryptoKey;
  namespace: string;
} {
  if (!metadataCacheKey || !metadataCacheNamespace) {
    throw new Error(
      "The encrypted metadata cache is unavailable while locked.",
    );
  }
  return { key: metadataCacheKey, namespace: metadataCacheNamespace };
}

function persistentMetadataKey(
  namespace: string,
  reference: Pick<VaultMetadataReference, "nodeId">,
): string {
  return `${namespace}:${reference.nodeId}`;
}

function metadataCacheAad(
  namespace: string,
  nodeId: string,
  recordHash: string,
): Uint8Array {
  return utf8(
    `aeralyth/metadata-cache/record/v2/${namespace}/${nodeId}/${recordHash}`,
  );
}

function serializeCachedManifest({
  manifest,
  access,
  recordVersion,
}: VersionedMetadata): SerializedManifest {
  return {
    ...manifest,
    generationId: toBase64Url(manifest.generationId),
    access,
    recordVersion,
  };
}

function deserializeCachedManifest(plaintext: Uint8Array): {
  access: VaultAccess;
  manifest: VaultManifest;
  recordVersion: number | null;
} {
  const value = JSON.parse(new TextDecoder().decode(plaintext)) as Partial<
    Record<keyof SerializedManifest, unknown>
  >;
  const generationId =
    typeof value.generationId === "string"
      ? fromBase64Url(value.generationId)
      : new Uint8Array();
  if (
    (value.access !== "owned" && value.access !== "shared") ||
    typeof value.name !== "string" ||
    !(typeof value.mimeType === "string" || value.mimeType === null) ||
    (value.entryType !== "file" && value.entryType !== "folder") ||
    typeof value.plaintextBytes !== "number" ||
    typeof value.paddedBytes !== "number" ||
    typeof value.lastModified !== "number" ||
    !(typeof value.parentId === "string" || value.parentId === null) ||
    typeof value.chunkCount !== "number" ||
    typeof value.createdAt !== "number" ||
    !(
      value.recordVersion === undefined ||
      typeof value.recordVersion === "number"
    ) ||
    generationId.length !== 16
  ) {
    wipe(generationId);
    throw new Error("The encrypted metadata cache record is invalid.");
  }
  return {
    access: value.access,
    recordVersion: value.recordVersion ?? null,
    manifest: {
      name: readableName(value.name),
      mimeType: value.mimeType,
      entryType: value.entryType,
      plaintextBytes: value.plaintextBytes,
      paddedBytes: value.paddedBytes,
      lastModified: value.lastModified,
      parentId: value.parentId,
      chunkCount: value.chunkCount,
      generationId,
      createdAt: value.createdAt,
    },
  };
}

function openMetadataDatabase(): Promise<IDBDatabase> {
  if (metadataDatabasePromise) return metadataDatabasePromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(
      METADATA_CACHE_DATABASE,
      METADATA_CACHE_DATABASE_VERSION,
    );
    request.addEventListener("upgradeneeded", (event) => {
      if (!request.result.objectStoreNames.contains(METADATA_CACHE_STORE)) {
        const store = request.result.createObjectStore(METADATA_CACHE_STORE, {
          keyPath: "key",
        });
        store.createIndex("namespace-node", ["namespace", "nodeId"]);
      } else if ((event as IDBVersionChangeEvent).oldVersion < 2) {
        request.transaction?.objectStore(METADATA_CACHE_STORE).clear();
      }
      if (
        !request.result.objectStoreNames.contains(VAULT_RESUME_SESSION_STORE)
      ) {
        request.result.createObjectStore(VAULT_RESUME_SESSION_STORE, {
          keyPath: "sessionId",
        });
      }
    });
    request.addEventListener(
      "success",
      () => {
        const database = request.result;
        database.addEventListener("versionchange", () => {
          database.close();
          metadataDatabasePromise = null;
        });
        resolve(database);
      },
      { once: true },
    );
    request.addEventListener(
      "error",
      () => reject(request.error ?? new Error("Metadata cache open failed.")),
      { once: true },
    );
    request.addEventListener(
      "blocked",
      () => reject(new Error("Metadata cache upgrade is blocked.")),
      { once: true },
    );
  });
  metadataDatabasePromise = opening;
  void opening.catch(() => {
    if (metadataDatabasePromise === opening) metadataDatabasePromise = null;
  });
  return opening;
}

async function readVaultResumeSession(
  sessionId: string,
): Promise<StoredVaultResumeSession | null> {
  if (typeof indexedDB === "undefined") return null;
  const database = await openMetadataDatabase();
  const transaction = database.transaction(
    VAULT_RESUME_SESSION_STORE,
    "readonly",
  );
  const completion = transactionComplete(transaction);
  const stored = await requestResult<StoredVaultResumeSession | undefined>(
    transaction.objectStore(VAULT_RESUME_SESSION_STORE).get(sessionId),
  );
  await completion;
  return stored ?? null;
}

async function writeVaultResumeSession(
  stored: StoredVaultResumeSession,
): Promise<void> {
  if (typeof indexedDB === "undefined") {
    throw new Error("Vault resume storage is unavailable.");
  }
  await pruneExpiredVaultResumeSessions(Date.now());
  const database = await openMetadataDatabase();
  const transaction = database.transaction(
    VAULT_RESUME_SESSION_STORE,
    "readwrite",
  );
  transaction.objectStore(VAULT_RESUME_SESSION_STORE).put(stored);
  await transactionComplete(transaction);
}

async function deleteVaultResumeSession(sessionId: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const database = await openMetadataDatabase();
  const transaction = database.transaction(
    VAULT_RESUME_SESSION_STORE,
    "readwrite",
  );
  transaction.objectStore(VAULT_RESUME_SESSION_STORE).delete(sessionId);
  await transactionComplete(transaction);
}

/**
 * Clears what an earlier page left behind. A browser that was closed, or a tab
 * that crashed, had no chance to remove its record when the vault locked.
 */
async function removeStaleResumeSessions(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  // Visitors who never unlocked a vault here have no records, and a database
  // should not be created for them.
  const databases = await indexedDB.databases?.();
  if (databases?.every(({ name }) => name !== METADATA_CACHE_DATABASE)) return;
  await pruneExpiredVaultResumeSessions(Date.now());
}

async function pruneExpiredVaultResumeSessions(now: number): Promise<void> {
  const database = await openMetadataDatabase();
  const transaction = database.transaction(
    VAULT_RESUME_SESSION_STORE,
    "readwrite",
  );
  const cursorRequest = transaction
    .objectStore(VAULT_RESUME_SESSION_STORE)
    .openCursor();
  cursorRequest.addEventListener("success", () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    const stored = cursor.value;
    if (
      !isStoredVaultResumeSession(stored) ||
      !validVaultResumeExpiration(stored.expiresAt, now)
    ) {
      cursor.delete();
    }
    cursor.continue();
  });
  await transactionComplete(transaction);
}

function isStoredVaultResumeSession(
  value: unknown,
): value is StoredVaultResumeSession {
  if (!value || typeof value !== "object") return false;
  const stored = value as Partial<StoredVaultResumeSession>;
  // Records from before the root key was encrypted hold it as `rootKey`. They
  // are not used any more, and are removed wherever they are found.
  return (
    !("rootKey" in value) &&
    typeof stored.sessionId === "string" &&
    VAULT_RESUME_SESSION_ID_PATTERN.test(stored.sessionId) &&
    typeof stored.identityFingerprint === "string" &&
    typeof stored.vaultVersion === "number" &&
    Number.isSafeInteger(stored.vaultVersion) &&
    typeof stored.expiresAt === "number" &&
    Number.isSafeInteger(stored.expiresAt) &&
    stored.salt instanceof ArrayBuffer &&
    stored.salt.byteLength === RESUME_SALT_BYTES &&
    stored.sealedRoot instanceof ArrayBuffer &&
    stored.sealedRoot.byteLength === RESUME_SEALED_ROOT_BYTES
  );
}

function assertVaultResumeSessionId(sessionId: string): void {
  if (!VAULT_RESUME_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("The vault resume session is invalid.");
  }
}

function assertVaultResumeExpiration(expiresAt: number): void {
  const now = Date.now();
  if (!validVaultResumeExpiration(expiresAt, now)) {
    throw new Error("The vault resume expiration is invalid.");
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), {
      once: true,
    });
    request.addEventListener(
      "error",
      () =>
        reject(request.error ?? new Error("Metadata cache request failed.")),
      { once: true },
    );
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve(), { once: true });
    transaction.addEventListener(
      "error",
      () =>
        reject(
          transaction.error ?? new Error("Metadata cache transaction failed."),
        ),
      { once: true },
    );
    transaction.addEventListener(
      "abort",
      () =>
        reject(
          transaction.error ?? new Error("Metadata cache transaction aborted."),
        ),
      { once: true },
    );
  });
}

async function startDecryption(
  plan: VaultDownloadPlan,
  anyOrder: boolean,
): Promise<VaultDecryptionStart> {
  requirePlanSession(plan);
  const sessionGeneration = vaultSessionGeneration;
  const opened = await openCurrentPlan(plan);
  assertVaultSession(sessionGeneration);
  if (opened.manifest.entryType !== "file") {
    throw new Error("Folders do not have encrypted content streams.");
  }
  const contentKey =
    opened.contentKey ??
    (opened.nodeKey
      ? await deriveAesKey(
          opened.nodeKey.key,
          opened.manifest.generationId,
          `aeralyth/content/v1/${plan.nodeId}/${plan.generationNumber}`,
        )
      : null);
  assertVaultSession(sessionGeneration);
  if (!contentKey) throw new Error("The shared generation key is unavailable.");
  const sessionId = randomPrefixedId("vds_");
  assertVaultSession(sessionGeneration);
  decryptionSessions.set(sessionId, {
    id: sessionId,
    sessionGeneration,
    nodeId: plan.nodeId,
    contentKey,
    generationNumber: plan.generationNumber,
    generationId: opened.manifest.generationId.slice(),
    manifest: {
      ...opened.manifest,
      generationId: opened.manifest.generationId.slice(),
    },
    ciphertextLength: plan.ciphertextLength,
    chunkCount: plan.chunkCount,
    decryptedChunks: 0,
    submittedChunks: anyOrder ? new Set() : null,
    leaves: [],
    expectedMerkleRoot: fromBase64Url(plan.ciphertextMerkleRoot),
  });
  return { sessionId, manifest: opened.manifest };
}

async function decryptChunk(
  sessionId: string,
  chunkIndex: number,
  ciphertext: Uint8Array,
): Promise<VaultDecryptedChunk> {
  const session = decryptionSessions.get(sessionId);
  if (!session) {
    wipe(ciphertext);
    throw new Error("The decryption session is no longer available.");
  }
  assertDecryptionSessionActive(sessionId, session);
  // Playback may submit chunks in any order, but still each exactly once, so
  // finalizing always covers the leaf of every chunk that was decrypted.
  const expected = session.submittedChunks
    ? Number.isSafeInteger(chunkIndex) &&
      chunkIndex >= 0 &&
      !session.submittedChunks.has(chunkIndex)
    : chunkIndex === session.decryptedChunks;
  if (!expected || chunkIndex >= session.chunkCount) {
    wipe(ciphertext);
    throw new Error(
      "Ciphertext chunks must be submitted exactly once and in order.",
    );
  }
  const expectedPlaintextLength = Math.min(
    VAULT_CRYPTO_CHUNK_BYTES,
    session.manifest.paddedBytes - chunkIndex * VAULT_CRYPTO_CHUNK_BYTES,
  );
  if (ciphertext.length !== expectedPlaintextLength + 16) {
    wipe(ciphertext);
    throw new Error("The ciphertext chunk has an invalid length.");
  }
  const aad = encodeChunkAad({
    nodeId: session.nodeId,
    generationNumber: session.generationNumber,
    generationId: session.generationId,
    chunkIndex,
    plaintextLength: expectedPlaintextLength,
  });
  let leaf: Uint8Array | null = null;
  let padded: Uint8Array<ArrayBuffer> | null = null;
  session.decryptedChunks += 1;
  session.submittedChunks?.add(chunkIndex);
  try {
    // Wait for both operations even on failure, so the finally block also
    // wipes a successful decrypt whose sibling digest failed.
    const [digest, cleartext] = await Promise.allSettled([
      incrementalCiphertextLeafHash(chunkIndex, ciphertext),
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(chunkNonce(chunkIndex)),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        session.contentKey,
        asBufferSource(ciphertext),
      ),
    ]);
    if (digest.status === "fulfilled") leaf = digest.value;
    if (cleartext.status === "fulfilled")
      padded = new Uint8Array(cleartext.value);
    if (digest.status === "rejected") throw digest.reason;
    if (cleartext.status === "rejected") throw cleartext.reason;
    if (!leaf || !padded) throw new Error("Missing chunk material.");
    assertDecryptionSessionActive(sessionId, session);
    session.leaves[chunkIndex] = leaf;
    leaf = null;
    const offset = chunkIndex * VAULT_CRYPTO_CHUNK_BYTES;
    const usefulLength = Math.max(
      0,
      Math.min(padded.length, session.manifest.plaintextBytes - offset),
    );
    const plaintext =
      usefulLength === padded.length ? padded : padded.slice(0, usefulLength);
    if (plaintext === padded) padded = null;
    return { plaintext: plaintext.buffer, plaintextBytes: plaintext.length };
  } catch (error) {
    abortDecryption(sessionId);
    if (isCryptoLifecycleError(error)) throw error;
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "Encrypted file authentication failed.",
      error,
    );
  } finally {
    wipe(ciphertext, aad, leaf, padded);
  }
}

async function finalizeDecryption(sessionId: string): Promise<void> {
  const session = decryptionSessions.get(sessionId);
  if (!session || session.decryptedChunks !== session.chunkCount) {
    throw new Error("Not all ciphertext chunks were decrypted.");
  }
  assertDecryptionSessionActive(sessionId, session);
  const actualRoot = await merkleRootFromLeaves(session.leaves);
  try {
    assertDecryptionSessionActive(sessionId, session);
    if (!equalBytes(actualRoot, session.expectedMerkleRoot)) {
      abortDecryption(sessionId);
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "The encrypted file Merkle root is invalid.",
      );
    }
    abortDecryption(sessionId);
  } finally {
    wipe(actualRoot);
  }
}

function abortDecryption(sessionId: string): void {
  const session = decryptionSessions.get(sessionId);
  if (!session) return;
  decryptionSessions.delete(sessionId);
  wipe(
    session.generationId,
    session.manifest.generationId,
    session.expectedMerkleRoot,
    ...session.leaves,
  );
}

/**
 * Opens an item to read its contents or to change it. An older record than one
 * this session has seen is refused: it is signed as well, but not current.
 */
async function openCurrentPlan(plan: VaultMetadataPlan): Promise<OpenedPlan> {
  const opened = await openAndVerifyPlanSingleFlight(plan);
  if (!rememberRecord(plan)) {
    throw vaultError(
      "OUTDATED_RECORD",
      "The server returned an older version of this item than before. Try again, and reload if it keeps happening.",
    );
  }
  return opened;
}

/** Whether `record` is older than, or differs from, the one already seen. */
function isOutdated(seen: SeenRecord, record: SeenRecord): boolean {
  return (
    seen.recordVersion > record.recordVersion ||
    (seen.recordVersion === record.recordVersion &&
      seen.recordHash !== record.recordHash)
  );
}

/** Notes a verified record. Returns false when a newer one is known. */
function rememberRecord(record: SeenRecord & { nodeId: string }): boolean {
  const { nodeId, recordVersion, recordHash } = record;
  const seen = seenRecords.get(nodeId);
  if (seen && isOutdated(seen, record)) return false;
  seenRecords.set(nodeId, { recordVersion, recordHash });
  return true;
}

/**
 * Names the items for which this browser has opened a newer record than the
 * one the server lists now, in this session or an earlier one.
 */
async function findOutdated(
  references: VaultMetadataReference[],
): Promise<string[]> {
  requireRootKey();
  for (const reference of references) assertMetadataReference(reference);
  const stored = await readStoredMetadata(
    references.map(({ nodeId }) => nodeId),
  ).catch(() => []);
  const outdated = await mapWithConcurrency(
    references,
    MAX_METADATA_DECRYPTION_CONCURRENCY,
    async (reference, index) => {
      const seen = seenRecords.get(reference.nodeId);
      if (seen && isOutdated(seen, reference)) return true;
      return hasNewerRecord(stored[index], reference);
    },
  );
  return references.flatMap(({ nodeId }, index) =>
    outdated[index] ? [nodeId] : [],
  );
}

/** Takes the records the server lists now as the newest ones. */
async function acceptOutdated(nodeIds: string[]): Promise<void> {
  requireRootKey();
  for (const nodeId of nodeIds) {
    validateNodeId(nodeId);
    seenRecords.delete(nodeId);
  }
  if (typeof indexedDB === "undefined" || nodeIds.length === 0) return;
  const { namespace } = requireMetadataCacheMaterial();
  const database = await openMetadataDatabase();
  const transaction = database.transaction(METADATA_CACHE_STORE, "readwrite");
  const store = transaction.objectStore(METADATA_CACHE_STORE);
  for (const nodeId of nodeIds) {
    store.delete(persistentMetadataKey(namespace, { nodeId }));
  }
  await transactionComplete(transaction);
}

function openAndVerifyPlanSingleFlight(
  plan: VaultMetadataPlan,
): Promise<OpenedPlan> {
  requirePlanSession(plan);
  // Include every field, including signer, wrappers, proofs and link scope.
  // A matching node revision alone cannot authorize a different plan.
  const key = JSON.stringify(plan);
  const reusable =
    isDownloadPlan(plan) && plan.entryType === "file" && key.length <= 65536;
  const verified = reusable && verifiedDownloads.get(key);
  if (verified) return Promise.resolve(verified);
  const generation = vaultSessionGeneration;
  const existing = nodeOpenFlights.get(key);
  if (existing) return existing;
  const operation = openAndVerifyPlan(plan);
  nodeOpenFlights.set(key, operation);
  const clearFlight = () => {
    if (nodeOpenFlights.get(key) === operation) nodeOpenFlights.delete(key);
  };
  void operation.then((opened) => {
    if (reusable && generation === vaultSessionGeneration)
      verifiedDownloads.set(key, opened);
    clearFlight();
  }, clearFlight);
  return operation;
}

function isDownloadPlan(plan: VaultMetadataPlan): plan is VaultDownloadPlan {
  return "downloadUrl" in plan;
}

async function openAndVerifyPlan(
  plan: VaultMetadataPlan,
  assertActive: () => void = () => undefined,
): Promise<OpenedPlan> {
  requirePlanSession(plan);
  assertActive();
  const sessionGeneration = vaultSessionGeneration;
  const ownerPlan = planAccess(plan) === "owned";
  const downloadPlan = isDownloadPlan(plan) ? plan : null;
  const bootstrapBytes = fromBase64Url(plan.bootstrapCbor);
  const signature = fromBase64Url(plan.bootstrapSignature);
  const bootstrap = decodeBootstrap(bootstrapBytes);
  const publicKey = fromBase64Url(plan.signerEd25519PublicKey);
  const expectedChunkCount =
    plan.ciphertextLength === 0
      ? 0
      : Math.ceil(plan.ciphertextLength / (VAULT_CRYPTO_CHUNK_BYTES + 16));
  // The server names the signer. For the account's own items that has to be
  // this vault, or anyone's record would pass as the owner's.
  if (ownerPlan) {
    const activeIdentity = requireIdentity();
    if (
      plan.signerKeyVersion !== activeIdentity.keyVersion ||
      !equalBytes(publicKey, activeIdentity.ed25519PublicKey)
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "This item was not signed by your vault.",
      );
    }
  }
  if (
    !sodium.crypto_sign_verify_detached(signature, bootstrapBytes, publicKey)
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The node record signature is invalid.",
    );
  }
  if (plan.link) await assertLinkOwner(publicKey);
  const signedHash = await sha256Parts(bootstrapBytes, signature);
  if (
    !validManifestNonce(bootstrap.formatVersion, bootstrap.manifestIv) ||
    bootstrap.suiteId !== VAULT_SUITE_ID ||
    bootstrap.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
    bootstrap.nodeId !== plan.nodeId ||
    bootstrap.generationNumber !== plan.generationNumber ||
    bootstrap.recordVersion !== plan.recordVersion ||
    bootstrap.signerKeyVersion !== plan.signerKeyVersion ||
    (bootstrap.recordVersion === 1) !==
      (bootstrap.previousRecordHash === null) ||
    !equalBytes(bootstrap.generationId, fromBase64Url(plan.generationId)) ||
    bootstrap.ciphertextLength !== plan.ciphertextLength ||
    plan.cryptoChunkBytes !== VAULT_CRYPTO_CHUNK_BYTES ||
    plan.chunkCount !== expectedChunkCount ||
    (plan.entryType === "folder") !== (plan.ciphertextLength === 0) ||
    // Only the owner's plan carries the wrappers the bootstrap commits to; a
    // share or link plan carries that share's wrappers instead.
    (ownerPlan && bootstrap.wrapperIds.length !== plan.wrappers.length) ||
    !equalBytes(
      bootstrap.ciphertextMerkleRoot,
      fromBase64Url(plan.ciphertextMerkleRoot),
    ) ||
    !equalBytes(signedHash, fromBase64Url(plan.recordHash))
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The node record head is inconsistent.",
    );
  }
  const encryptedManifest = fromBase64Url(plan.encryptedManifest);
  if (!equalBytes(await sha256(encryptedManifest), bootstrap.manifestHash)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The encrypted manifest commitment is invalid.",
    );
  }
  const wrapperBytes = plan.wrappers.map(fromBase64Url);
  const wrappers: VaultWrapperRecord[] = [];
  for (let index = 0; index < wrapperBytes.length; index += 1) {
    const wrapper = decodeWrapper(wrapperBytes[index]);
    wrappers.push(wrapper);
  }
  const wrapperHashes = await mapWithConcurrency(
    wrapperBytes,
    SHARE_HASH_CRYPTO_CONCURRENCY,
    sha256,
  );
  const verifiedMaterial: VerifiedPlanMaterial = {
    bootstrap,
    wrappers,
    wrapperBytes,
    wrapperHashes,
  };

  let nodeKey: CachedNodeKey | null = null;
  let manifestKey: CryptoKey | null = null;
  let contentKey: CryptoKey | null = null;
  let parentId: string | null = null;
  if (plan.link) {
    const linked = await openLinkKeys(plan, verifiedMaterial);
    manifestKey = linked.manifestKey;
    contentKey = linked.contentKey;
  } else if (plan.share) {
    const shared = await openSharedKeys(plan, verifiedMaterial);
    manifestKey = shared.manifestKey;
    contentKey = shared.contentKey;
  } else {
    if (
      wrapperBytes.length !== bootstrap.wrapperIds.length ||
      wrapperBytes.length !== bootstrap.wrapperHashes.length
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "The wrapper commitment count is invalid.",
      );
    }
    for (let index = 0; index < wrappers.length; index += 1) {
      const wrapper = wrappers[index];
      if (
        wrapper.nodeId !== plan.nodeId ||
        wrapper.recordVersion !== plan.recordVersion ||
        !equalBytes(wrapper.wrapperId, bootstrap.wrapperIds[index]) ||
        !equalBytes(wrapperHashes[index], bootstrap.wrapperHashes[index])
      ) {
        throw vaultError(
          "AUTHENTICATION_FAILED",
          "A node-key wrapper commitment is invalid.",
        );
      }
    }
    nodeKey = getCachedNodeKey(plan);
  }
  const ownerWrapper = ownerPlan
    ? wrappers.find((wrapper) => wrapper.kind === 1 || wrapper.kind === 2)
    : undefined;
  if (ownerPlan && !ownerWrapper) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "No owner node-key wrapper is available.",
    );
  }
  if (ownerWrapper?.kind === 2) parentId = ownerWrapper.parentNodeId;
  if (ownerWrapper && !nodeKey) {
    const parentLease = parentId ? pinNodeKey(parentId) : null;
    const wrappingKey =
      ownerWrapper.kind === 1 ? requireRootKey() : (parentLease?.value ?? null);
    if (!wrappingKey) {
      throw vaultError(
        "PARENT_KEY_REQUIRED",
        `Unlock the parent folder first:${ownerWrapper.parentNodeId ?? ""}`,
      );
    }
    const purpose = nodeWrapperPurpose(ownerWrapper.kind, ownerWrapper.nodeId);
    try {
      const raw = await decryptDerivedRecord(
        wrappingKey,
        ownerWrapper.wrapperId,
        purpose,
        toBase64Url(ownerWrapper.wrapperId),
        ownerWrapper.recordVersion,
        ownerWrapper.ciphertext,
      );
      try {
        if (raw.length !== 32)
          throw new Error("The node key has an invalid length.");
        nodeKey = {
          generationId: plan.generationId,
          key: await importHkdf(raw),
        };
        assertActive();
        assertVaultSession(sessionGeneration);
      } finally {
        wipe(raw);
      }
    } finally {
      parentLease?.release();
    }
  }
  if (ownerPlan) {
    if (!nodeKey) throw new Error("The owner node key is unavailable.");
    manifestKey = await deriveManifestKey(nodeKey.key, bootstrap);
  }
  if (!manifestKey) throw new Error("The manifest key is unavailable.");
  const manifest = await openManifest(
    manifestKey,
    bootstrap,
    encryptedManifest,
  );
  const validManifestLayout =
    manifest.entryType === "folder"
      ? manifest.plaintextBytes === 0 &&
        manifest.paddedBytes === 0 &&
        manifest.chunkCount === 0 &&
        bootstrap.ciphertextLength === 0
      : validFileManifestLayout(manifest, bootstrap.ciphertextLength);
  if (
    manifest.entryType !== plan.entryType ||
    (downloadPlan !== null &&
      manifest.chunkCount !== downloadPlan.chunkCount) ||
    !validManifestLayout ||
    !equalBytes(manifest.generationId, bootstrap.generationId)
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The manifest does not match the node head.",
    );
  }
  wipe(
    bootstrapBytes,
    signature,
    publicKey,
    signedHash,
    encryptedManifest,
    ...wrapperBytes,
    ...wrapperHashes,
  );
  assertActive();
  assertVaultSession(sessionGeneration);
  if (nodeKey) {
    rememberPlacement(plan.nodeId, plan.recordVersion, parentId);
    if (!getCachedNodeKey(plan)) {
      nodeKeys.set(plan.nodeId, nodeKey);
      trimCombinedMetadataCaches();
    }
  }
  return { manifest, nodeKey, contentKey, parentId };
}

function rememberPlacement(
  nodeId: string,
  recordVersion: number,
  parentId: string | null,
): void {
  const known = ownedPlacements.get(nodeId);
  // An older record does not undo a move this session has already seen.
  if (known && known.recordVersion > recordVersion) return;
  ownedPlacements.set(nodeId, { recordVersion, parentId });
}

/** Drops the location a move would have led to, once it has failed. */
function forgetMove(nodeId: string, recordVersion: number): void {
  if (ownedPlacements.get(nodeId)?.recordVersion === recordVersion) {
    ownedPlacements.delete(nodeId);
  }
}

/**
 * Walks from an item up to the shared folder along the parents its owner
 * signed. An unknown step asks the caller to open that item first.
 */
function assertInsideShare(nodeId: string, rootNodeId: string): void {
  const visited = new Set<string>();
  let current: string | null = nodeId;
  while (current !== null && !visited.has(current)) {
    if (current === rootNodeId) return;
    visited.add(current);
    const placement = ownedPlacements.get(current);
    if (!placement) {
      throw vaultError(
        "PLACEMENT_REQUIRED",
        `Open this item to find its folder first:${current}`,
      );
    }
    current = placement.parentId;
  }
  throw vaultError(
    "OUTSIDE_SHARE",
    "This item is not in the folder that was shared.",
  );
}

async function createShareMaterial(
  input: VaultShareMaterialInput,
  onWrapperChunk: ShareWrapperChunkHandler,
): Promise<VaultShareMaterialResult> {
  return buildShareMaterial(
    {
      shareId: input.shareId,
      rootNodeId: input.rootNodeId,
      senderId: input.senderId,
      epoch: 1,
      recordVersion: 1,
      previousRecordHash: null,
      recipients: [input.recipient],
      nodes: input.nodes,
      plans: input.plans,
    },
    onWrapperChunk,
  );
}

/**
 * A link share is a share with no recipient envelopes. Its share-epoch key is
 * returned to become the link's fragment; the owner keeps it under the root
 * key like every share epoch, so the link can be shown again later.
 */
async function createShareLinkMaterial(
  input: VaultShareLinkMaterialInput,
  onWrapperChunk: ShareWrapperChunkHandler,
): Promise<VaultShareLinkMaterialResult> {
  let linkKey: Uint8Array | null = null;
  const material = await buildShareMaterial(
    {
      shareId: input.shareId,
      rootNodeId: input.rootNodeId,
      senderId: input.senderId,
      epoch: 1,
      recordVersion: 1,
      previousRecordHash: null,
      recipients: [],
      nodes: input.nodes,
      plans: input.plans,
    },
    onWrapperChunk,
    (epochMaterial) => {
      linkKey = epochMaterial;
    },
  );
  const key = linkKey as Uint8Array | null;
  if (!key || key.length !== SHARE_LINK_KEY_BYTES) {
    throw new Error("The share link key could not be created.");
  }
  const [accessHash, owner] = await Promise.all([
    shareLinkAccessHash(key, input.shareId),
    shareLinkOwner(requireIdentity().ed25519PublicKey),
  ]);
  return { ...material, linkKey: key, owner, accessHash };
}

/** Recovers a link's key from the owner's copy of its share-epoch key. */
async function revealShareLinkKey(
  input: VaultShareLinkRevealInput,
): Promise<VaultShareLinkSecret> {
  const root = requireRootKey();
  const owner = await shareLinkOwner(requireIdentity().ed25519PublicKey);
  if (
    !isShareLinkId(input.shareId) ||
    !Number.isSafeInteger(input.epoch) ||
    input.epoch < 1
  ) {
    throw new Error("The share link is invalid.");
  }
  try {
    return {
      linkKey: await openShareOwnerKey(root, input, decodeShareOwnerKey(input)),
      owner,
    };
  } catch (error) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share link key could not be opened.",
      error,
    );
  }
}

type ShareKeyScope = { shareId: string; epoch: number; rootNodeId: string };

function decodeShareOwnerKey(record: {
  wrapperId: string;
  ciphertext: string;
}): VaultShareOwnerKey {
  const wrapperId = fromBase64Url(record.wrapperId);
  const ciphertext = fromBase64Url(record.ciphertext);
  if (wrapperId.length !== 16) {
    throw new Error("The owner share wrapper is invalid.");
  }
  return { wrapperId, ciphertext };
}

/** Earlier records hold the bare ciphertext and say nothing about the item. */
function isBoundOwnerKey({ ciphertext }: VaultShareOwnerKey): boolean {
  if (ciphertext.length === UNBOUND_OWNER_KEY_BYTES) return false;
  if (
    ciphertext.length !== UNBOUND_OWNER_KEY_BYTES + 1 ||
    ciphertext[0] !== BOUND_OWNER_KEY_FORMAT
  ) {
    throw new Error("The owner share key format is not supported.");
  }
  return true;
}

/**
 * Encrypts a share key for its owner. The shared item's ID is part of the
 * encryption, so the record opens for that item only: no one can point the
 * share at another folder without the owner's root key.
 */
async function sealShareOwnerKey(
  root: CryptoKey,
  share: ShareKeyScope,
  epochMaterial: Uint8Array,
): Promise<VaultShareOwnerKey> {
  const wrapperId = randomBytes(16);
  const sealed = await encryptDerivedRecord(
    root,
    wrapperId,
    boundShareOwnerPurpose(share),
    toBase64Url(wrapperId),
    share.epoch,
    epochMaterial,
  );
  return {
    wrapperId,
    ciphertext: concatBytes(Uint8Array.of(BOUND_OWNER_KEY_FORMAT), sealed),
  };
}

async function openShareOwnerKey(
  root: CryptoKey,
  share: ShareKeyScope,
  ownerKey: VaultShareOwnerKey,
): Promise<Uint8Array> {
  const bound = isBoundOwnerKey(ownerKey);
  const material = await decryptDerivedRecord(
    root,
    ownerKey.wrapperId,
    bound
      ? boundShareOwnerPurpose(share)
      : shareOwnerPurpose(share.shareId, share.epoch),
    toBase64Url(ownerKey.wrapperId),
    share.epoch,
    bound ? ownerKey.ciphertext.subarray(1) : ownerKey.ciphertext,
  );
  if (material.length !== SHARE_LINK_KEY_BYTES) {
    wipe(material);
    throw new Error("The share epoch key is invalid.");
  }
  return material;
}

/**
 * Rewrites an owner key from before these records named the shared item. The
 * item the server names is accepted only on evidence: the share key has to
 * hold that item's own metadata key, which this owner once wrapped for it.
 */
async function bindShareKey(
  input: VaultShareKeyBindingInput,
): Promise<VaultShareOwnerKey> {
  const root = requireRootKey();
  const sessionGeneration = vaultSessionGeneration;
  const ownerKey = decodeShareOwnerKey(input);
  const wrapper = decodeWrapper(fromBase64Url(input.rootWrapper));
  if (
    isBoundOwnerKey(ownerKey) ||
    input.rootPlan.nodeId !== input.rootNodeId ||
    wrapper.kind !== 4 ||
    wrapper.nodeId !== input.rootNodeId ||
    wrapper.shareId !== input.shareId ||
    wrapper.epoch !== input.epoch ||
    // An item that has left the folder has a later record without a wrapper.
    wrapper.recordVersion !== input.rootPlan.recordVersion
  ) {
    throw new Error("The share key evidence does not belong to this share.");
  }
  const { manifest, nodeKey } = await openAndVerifyPlan(input.rootPlan);
  if (!nodeKey) {
    throw vaultError("NOT_OWNER", "Only the owner can update a share key.");
  }
  const epochMaterial = await openShareOwnerKey(root, input, ownerKey);
  let wrapped: Uint8Array | null = null;
  let expected: Uint8Array | null = null;
  try {
    [wrapped, expected] = await Promise.all([
      decryptShareWrapper(await importHkdf(epochMaterial), wrapper),
      deriveKeyMaterial(
        nodeKey.key,
        manifest.generationId,
        `aeralyth/manifest/v1/${input.rootNodeId}/${wrapper.recordVersion}`,
      ),
    ]);
    if (!equalBytes(wrapped, expected)) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "The share key does not belong to this item.",
      );
    }
    assertVaultSession(sessionGeneration);
    return await sealShareOwnerKey(root, input, epochMaterial);
  } finally {
    wipe(epochMaterial, wrapped, expected);
  }
}

/** Starts an anonymous viewer session holding only a link's key. */
async function openLinkSession(input: VaultLinkSessionInput): Promise<void> {
  if (
    !isShareLinkId(input.shareId) ||
    !Number.isSafeInteger(input.epoch) ||
    input.epoch < 1 ||
    !(input.linkKey instanceof Uint8Array) ||
    input.linkKey.length !== SHARE_LINK_KEY_BYTES ||
    !(input.owner === null || isShareLinkOwner(input.owner))
  ) {
    throw new Error("The share link is invalid.");
  }
  const epochKey = await importHkdf(input.linkKey);
  wipe(input.linkKey);
  vaultSessionGeneration += 1;
  linkSession = {
    shareId: input.shareId,
    epoch: input.epoch,
    epochKey,
    owner: input.owner,
  };
}

/**
 * Accepts only items signed by the person who made the link. A link that does
 * not name them holds every item to the signing key of the first one.
 */
async function assertLinkOwner(publicKey: Uint8Array): Promise<void> {
  const session = linkSession;
  const owner = await shareLinkOwner(publicKey);
  if (!session || session !== linkSession) {
    throw vaultError("LINK_KEY_REQUIRED", "Open the share link first.");
  }
  session.owner ??= owner;
  if (session.owner !== owner) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "This item was not made by the owner of the link.",
    );
  }
}

/**
 * Opens a link plan's share wrappers with the link's epoch key. The wrappers'
 * AEAD binds the share, epoch, node and record version, so a server cannot
 * substitute another node's keys; commitments are still checked as for
 * recipient shares.
 */
async function openLinkKeys(
  plan: VaultMetadataPlan,
  material: VerifiedPlanMaterial,
): Promise<{ manifestKey: CryptoKey; contentKey: CryptoKey | null }> {
  const { wrappers, wrapperBytes, wrapperHashes } = material;
  const link = plan.link;
  if (!link) throw new Error("Share link material is missing.");
  const epochKey = requireLinkSession(link.shareId, link.epoch);
  if (
    linkSession?.shareId !== link.shareId ||
    !isVaultNodeId(link.rootNodeId) ||
    link.wrapperProofs.length !== wrapperBytes.length
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share link material is invalid.",
    );
  }
  const epochRoot =
    link.wrapperSetRoot !== null ? fromBase64Url(link.wrapperSetRoot) : null;
  const directoryMaterial = link.directory;
  const directoryCbor = directoryMaterial
    ? fromBase64Url(directoryMaterial.canonicalCbor)
    : null;
  const directory = directoryCbor ? decodeShareDirectory(directoryCbor) : null;
  if (directory && directoryMaterial) {
    const directorySignature = fromBase64Url(directoryMaterial.signature);
    if (
      !sodium.crypto_sign_verify_detached(
        directorySignature,
        directoryCbor as Uint8Array,
        fromBase64Url(plan.signerEd25519PublicKey),
      ) ||
      directory.formatVersion !== VAULT_SHARE_DIRECTORY_VERSION ||
      directory.suiteId !== VAULT_SUITE_ID ||
      directory.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
      directory.nodeId !== plan.nodeId ||
      directory.recordVersion !== plan.recordVersion ||
      directory.generationNumber !== plan.generationNumber ||
      directory.signerKeyVersion !== plan.signerKeyVersion ||
      directory.wrapperCount < wrapperBytes.length ||
      directoryMaterial.wrapperProofs.length !== wrapperBytes.length ||
      !equalBytes(directory.recordHash, fromBase64Url(plan.recordHash)) ||
      !equalBytes(directory.generationId, fromBase64Url(plan.generationId))
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "The share-wrapper directory is invalid.",
      );
    }
  }
  const commitments = await mapWithConcurrency(
    wrapperHashes,
    SHARE_HASH_CRYPTO_CONCURRENCY,
    async (hashBytes, index) => {
      let committed = false;
      const proof = link.wrapperProofs[index];
      if (proof && epochRoot && link.wrapperCount !== null) {
        const proofBytes = fromBase64Url(proof.proof);
        try {
          committed = await verifyWrapperSetProof({
            wrapperHash: hashBytes,
            leafIndex: proof.leafIndex,
            proof: proofBytes,
            wrapperCount: link.wrapperCount,
            expectedRoot: epochRoot,
          });
        } finally {
          wipe(proofBytes);
        }
      }
      if (!committed && directory && directoryMaterial) {
        const directoryProof = directoryMaterial.wrapperProofs[index];
        const proofBytes = fromBase64Url(directoryProof.proof);
        try {
          committed = await verifyWrapperSetProof({
            wrapperHash: hashBytes,
            leafIndex: directoryProof.leafIndex,
            proof: proofBytes,
            wrapperCount: directory.wrapperCount,
            expectedRoot: directory.wrapperSetRoot,
          });
        } finally {
          wipe(proofBytes);
        }
      }
      return committed;
    },
  );
  if (!commitments.every(Boolean)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "A share wrapper is not committed.",
    );
  }
  if (wrappers.length !== (plan.entryType === "file" ? 2 : 1)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share wrapper count is invalid.",
    );
  }
  for (const wrapper of wrappers) {
    if (
      (wrapper.kind !== 3 && wrapper.kind !== 4) ||
      wrapper.formatVersion !== VAULT_FORMAT_VERSION ||
      wrapper.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
      wrapper.nodeId !== plan.nodeId ||
      wrapper.shareId !== link.shareId ||
      wrapper.epoch !== link.epoch ||
      wrapper.recordVersion !== plan.recordVersion
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "A share wrapper has an invalid scope.",
      );
    }
  }
  const metadataWrapper = wrappers.find((wrapper) => wrapper.kind === 4);
  const generationWrapper = wrappers.find(
    (wrapper) =>
      wrapper.kind === 3 &&
      wrapper.generationId !== null &&
      equalBytes(wrapper.generationId, fromBase64Url(plan.generationId)),
  );
  if (!metadataWrapper || (plan.entryType === "file" && !generationWrapper)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share wrappers are incomplete.",
    );
  }
  let metadataRaw: Uint8Array | null = null;
  let generationRaw: Uint8Array | null = null;
  try {
    metadataRaw = await decryptShareWrapper(epochKey, metadataWrapper);
    generationRaw = generationWrapper
      ? await decryptShareWrapper(epochKey, generationWrapper)
      : null;
    return {
      manifestKey: await importAesKey(metadataRaw),
      contentKey: generationRaw ? await importAesKey(generationRaw) : null,
    };
  } catch (error) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share link key does not open this item.",
      error,
    );
  } finally {
    wipe(epochRoot, directoryCbor, metadataRaw, generationRaw);
  }
}

async function rotateShareMaterial(
  input: VaultShareRotationInput,
  onWrapperChunk: ShareWrapperChunkHandler,
): Promise<VaultShareMaterialResult> {
  return buildShareMaterial(
    {
      ...input,
      previousRecordHash: fromBase64Url(input.previousRecordHash),
    },
    onWrapperChunk,
  );
}

type ShareWrapperChunkHandler = (
  chunk: VaultShareMaterialProgress & {
    nodeId: string;
    wrappers: Uint8Array[];
  },
) => void;

async function buildShareMaterial(
  input: {
    shareId: string;
    rootNodeId: string;
    senderId: string;
    epoch: number;
    recordVersion: number;
    previousRecordHash: Uint8Array | null;
    recipients: VaultShareRecipient[];
    nodes: VaultShareNodeSnapshot[];
    plans: VaultSharePreparationPlan[];
  },
  onWrapperChunk: ShareWrapperChunkHandler,
  onEpochMaterial?: (epochMaterial: Uint8Array) => void,
): Promise<VaultShareMaterialResult> {
  const root = requireRootKey();
  if (!/^shr_[A-Za-z0-9_-]{4,92}$/u.test(input.shareId) || input.epoch < 1) {
    throw new Error("The share ID or epoch is invalid.");
  }
  for (const recipient of input.recipients) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    await assertAcceptedContact(recipient);
  }
  const epochMaterial = randomBytes(32);
  const epochKey = await importHkdf(epochMaterial);
  onEpochMaterial?.(epochMaterial.slice());
  try {
    const wrapperHashes = await createSubtreeShareWrappers(
      input.nodes,
      input.plans,
      input.rootNodeId,
      input.shareId,
      input.epoch,
      epochKey,
      onWrapperChunk,
    );
    try {
      const wrapperRoot = await wrapperSetRoot(wrapperHashes);
      const envelopes = await mapWithConcurrency(
        input.recipients,
        SHARE_ENVELOPE_CRYPTO_CONCURRENCY,
        (recipient) =>
          createHpkeEnvelope({
            shareId: input.shareId,
            rootNodeId: input.rootNodeId,
            senderId: input.senderId,
            epoch: input.epoch,
            recordVersion: input.recordVersion,
            previousRecordHash: input.previousRecordHash,
            recipient,
            wrapperSetRoot: wrapperRoot,
            wrapperCount: wrapperHashes.length,
            epochMaterial,
          }),
      );
      return {
        wrappers: [],
        envelopes,
        ownerEpochKey: await sealShareOwnerKey(root, input, epochMaterial),
      };
    } finally {
      wipe(...wrapperHashes);
    }
  } finally {
    wipe(epochMaterial);
  }
}

async function createSubtreeShareWrappers(
  nodes: VaultShareNodeSnapshot[],
  plans: VaultSharePreparationPlan[],
  rootNodeId: string,
  shareId: string,
  epoch: number,
  epochKey: CryptoKey,
  onWrapperChunk: ShareWrapperChunkHandler,
): Promise<Uint8Array[]> {
  const context = { shareId, epoch, epochKey };
  if (nodes.length === 0 || plans.length !== nodes.length) {
    throw new Error("The share-preparation plan is incomplete.");
  }
  const snapshots = new Map(nodes.map((node) => [node.nodeId, node]));
  const preparations = new Map(
    plans.map((plan) => [plan.snapshot.nodeId, plan]),
  );
  const children = new Map<string, VaultSharePreparationPlan[]>();
  for (const preparation of plans) {
    const snapshot = snapshots.get(preparation.snapshot.nodeId);
    if (
      !snapshot ||
      preparation.snapshot.parentId !== snapshot.parentId ||
      preparation.snapshot.depth !== snapshot.depth ||
      preparation.snapshot.entryType !== snapshot.entryType ||
      preparation.snapshot.generationNumber !== snapshot.generationNumber ||
      preparation.snapshot.generationId !== snapshot.generationId ||
      preparation.metadata.nodeId !== snapshot.nodeId ||
      preparation.metadata.recordVersion !== snapshot.recordVersion ||
      preparation.metadata.recordHash !== snapshot.recordHash ||
      preparation.metadata.generationId !== snapshot.generationId
    ) {
      throw new Error("The share-preparation snapshot is inconsistent.");
    }
    if (snapshot.parentId) {
      const siblings = children.get(snapshot.parentId) ?? [];
      siblings.push(preparation);
      children.set(snapshot.parentId, siblings);
    }
  }
  const root = preparations.get(rootNodeId);
  if (!root || root.snapshot.parentId !== null || root.snapshot.depth !== 0) {
    throw new Error("The share-preparation root is invalid.");
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) =>
      left.snapshot.nodeId.localeCompare(right.snapshot.nodeId),
    );
  }

  const wrapperHashes: Uint8Array[] = [];
  const visited = new Set<string>();
  let completedNodes = 0;
  const activeLeases = new Set<NonNullable<ReturnType<typeof pinNodeKey>>>();
  const openAndWrap = async (preparation: VaultSharePreparationPlan) => {
    const node = preparation.snapshot;
    const opened = await openAndVerifyPlan(preparation.metadata);
    const nodeKey = opened.nodeKey;
    if (!nodeKey) {
      throw vaultError(
        "NODE_KEY_REQUIRED",
        `The share-preparation node key is unavailable:${node.nodeId}`,
      );
    }
    // The list of items comes from the server. Each has to sit where its own
    // latest signed record puts it, so nothing outside the chosen item is
    // added.
    const { parentId } = ownedPlacements.get(node.nodeId) ?? opened;
    if (node.nodeId !== rootNodeId && parentId !== node.parentId) {
      throw vaultError(
        "OUTSIDE_SHARE",
        "The server listed an item that is not in the shared folder.",
      );
    }
    const generationId = node.generationId
      ? fromBase64Url(node.generationId)
      : new Uint8Array(16);
    if (generationId.length !== 16) {
      throw new Error("A share generation ID is invalid.");
    }
    const kinds: Array<3 | 4> = node.entryType === "file" ? [4, 3] : [4];
    const wrappers = await mapWithConcurrency(
      kinds,
      SHARE_WRAPPER_CRYPTO_CONCURRENCY,
      (kind) =>
        createShareWrapperFromNode(
          node.nodeId,
          node.recordVersion,
          node.generationNumber,
          generationId,
          nodeKey.key,
          context,
          kind,
        ),
    );
    const hashes = await mapWithConcurrency(
      wrappers,
      SHARE_HASH_CRYPTO_CONCURRENCY,
      sha256,
    );
    wrapperHashes.push(...hashes);
    visited.add(node.nodeId);
    wipe(generationId);
    const hasChildren = (children.get(node.nodeId)?.length ?? 0) > 0;
    const lease = hasChildren ? pinNodeKey(node.nodeId) : null;
    if (hasChildren && !lease) {
      throw new Error("A share-preparation parent key could not be pinned.");
    }
    if (lease) activeLeases.add(lease);
    if (!hasChildren) nodeKeys.deleteIfUnpinned(node.nodeId, nodeKey);
    completedNodes += 1;
    onWrapperChunk({
      nodeId: node.nodeId,
      wrappers,
      completedNodes,
      totalNodes: nodes.length,
    });
    return { preparation, lease };
  };
  const visitChildren = async (
    parent: Awaited<ReturnType<typeof openAndWrap>>,
  ): Promise<void> => {
    try {
      const descendants =
        children.get(parent.preparation.snapshot.nodeId) ?? [];
      for (
        let offset = 0;
        offset < descendants.length;
        offset += MAX_SHARE_PREPARATION_CONCURRENCY
      ) {
        const opened = await mapWithConcurrency(
          descendants.slice(offset, offset + MAX_SHARE_PREPARATION_CONCURRENCY),
          MAX_SHARE_PREPARATION_CONCURRENCY,
          openAndWrap,
        );
        for (const child of opened) await visitChildren(child);
      }
    } finally {
      if (parent.lease) {
        activeLeases.delete(parent.lease);
        parent.lease.release();
      }
      nodeKeys.deleteIfUnpinned(parent.preparation.snapshot.nodeId);
    }
  };

  try {
    await visitChildren(await openAndWrap(root));
    if (visited.size !== nodes.length) {
      throw new Error("The share-preparation hierarchy is disconnected.");
    }
    return wrapperHashes;
  } finally {
    for (const lease of activeLeases) lease.release();
  }
}

async function createShareWrapperFromNode(
  nodeId: string,
  recordVersion: number,
  generationNumber: number,
  generationId: Uint8Array,
  nodeKey: CryptoKey,
  context: { shareId: string; epoch: number; epochKey: CryptoKey },
  kind: 3 | 4,
): Promise<Uint8Array> {
  const keyMaterial = await deriveKeyMaterial(
    nodeKey,
    generationId,
    kind === 3
      ? `aeralyth/content/v1/${nodeId}/${generationNumber}`
      : `aeralyth/manifest/v1/${nodeId}/${recordVersion}`,
  );
  const wrapperId = randomBytes(16);
  try {
    const purpose = shareWrapperPurpose(
      context.shareId,
      context.epoch,
      nodeId,
      kind,
    );
    const ciphertext = await encryptDerivedRecord(
      context.epochKey,
      wrapperId,
      purpose,
      toBase64Url(wrapperId),
      recordVersion,
      keyMaterial,
    );
    return encodeWrapper({
      formatVersion: VAULT_FORMAT_VERSION,
      wrapperId,
      kind,
      nodeId,
      parentNodeId: null,
      generationId: kind === 3 ? generationId : null,
      shareId: context.shareId,
      epoch: context.epoch,
      recordVersion,
      ciphertext,
      aadSchemaId: VAULT_AAD_SCHEMA_ID,
    });
  } finally {
    wipe(keyMaterial, wrapperId);
  }
}

async function createHpkeEnvelope(input: {
  shareId: string;
  rootNodeId: string;
  senderId: string;
  epoch: number;
  recordVersion: number;
  previousRecordHash: Uint8Array | null;
  recipient: { userId: string; keyVersion: number; x25519PublicKey: string };
  wrapperSetRoot: Uint8Array;
  wrapperCount: number;
  epochMaterial: Uint8Array;
}): Promise<{ canonicalCbor: Uint8Array; signature: Uint8Array }> {
  const activeIdentity = requireIdentity();
  const envelopeId = randomBytes(16);
  const [recipientPublic, senderPrivate] = await Promise.all([
    hpkeSuite.kem.importKey(
      "raw",
      toArrayBuffer(fromBase64Url(input.recipient.x25519PublicKey)),
      true,
    ),
    hpkeSuite.kem.importKey(
      "raw",
      toArrayBuffer(activeIdentity.x25519PrivateKey),
      false,
    ),
  ]);
  const info = hpkeInfo(
    input.shareId,
    input.epoch,
    input.rootNodeId,
    envelopeId,
  );
  const aad = encodeRecordAad(
    `share-envelope-${input.shareId}-${input.epoch}`,
    toBase64Url(envelopeId),
    input.recordVersion,
  );
  const sender = await hpkeSuite.createSenderContext({
    recipientPublicKey: recipientPublic,
    senderKey: senderPrivate,
    info: asBufferSource(info),
  });
  const ciphertext = new Uint8Array(
    await sender.seal(asBufferSource(input.epochMaterial), asBufferSource(aad)),
  );
  const encapsulatedKey = new Uint8Array(sender.enc);
  if (encapsulatedKey.length !== 32 || ciphertext.length !== 48) {
    throw new Error("The HPKE suite returned invalid envelope material.");
  }
  const envelope: VaultShareEnvelopeRecord = {
    formatVersion: VAULT_SHARE_ENVELOPE_VERSION,
    suiteId: VAULT_SUITE_ID,
    envelopeId,
    shareId: input.shareId,
    epoch: input.epoch,
    senderId: input.senderId,
    senderKeyVersion: activeIdentity.keyVersion,
    recipientId: input.recipient.userId,
    recipientKeyVersion: input.recipient.keyVersion,
    nodeId: input.rootNodeId,
    permissions: 1,
    generationScope: null,
    recordVersion: input.recordVersion,
    previousRecordHash: input.previousRecordHash,
    encapsulatedKey,
    ciphertext,
    aadSchemaId: VAULT_AAD_SCHEMA_ID,
    wrapperHashes: [],
    wrapperSetRoot: input.wrapperSetRoot,
    wrapperCount: input.wrapperCount,
  };
  const canonical = encodeShareEnvelope(envelope);
  const signature = sodium.crypto_sign_detached(
    canonical,
    activeIdentity.ed25519PrivateKey,
  );
  wipe(envelopeId, info, aad, encapsulatedKey, ciphertext);
  return {
    canonicalCbor: canonical,
    signature,
  };
}

async function openSharedKeys(
  plan: VaultMetadataPlan,
  material: VerifiedPlanMaterial,
): Promise<{ manifestKey: CryptoKey; contentKey: CryptoKey | null }> {
  const { bootstrap, wrappers, wrapperBytes, wrapperHashes } = material;
  const share = plan.share;
  const activeIdentity = requireIdentity();
  if (!share) throw new Error("Shared key material is missing.");
  const envelopeBytes = fromBase64Url(share.envelopeCbor);
  const envelopeSignature = fromBase64Url(share.envelopeSignature);
  const senderEd25519 = fromBase64Url(share.senderEd25519PublicKey);
  if (
    !sodium.crypto_sign_verify_detached(
      envelopeSignature,
      envelopeBytes,
      senderEd25519,
    )
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share envelope signature is invalid.",
    );
  }
  const envelope = decodeShareEnvelope(envelopeBytes);
  const senderX25519 = fromBase64Url(share.senderX25519PublicKey);
  const [envelopeHash, senderFingerprint] = await Promise.all([
    sha256Parts(envelopeBytes, envelopeSignature),
    sha256Parts(senderX25519, senderEd25519),
  ]);
  const authorizationVersion = await shareAuthorizationVersion({
    shareId: share.shareId,
    epoch: share.epoch,
    recipientId: share.recipientId,
    recipientKeyVersion: share.recipientKeyVersion,
    shareRecordVersion: share.recordVersion,
    envelopeHash,
  });
  const expectedPreviousRecordHash = share.previousRecordHash
    ? fromBase64Url(share.previousRecordHash)
    : null;
  if (
    !equalBytes(envelopeHash, fromBase64Url(share.envelopeHash)) ||
    !equalBytes(
      authorizationVersion,
      fromBase64Url(share.authorizationVersion),
    ) ||
    (envelope.formatVersion !== VAULT_FORMAT_VERSION &&
      envelope.formatVersion !== VAULT_SHARE_ENVELOPE_VERSION) ||
    envelope.shareId !== share.shareId ||
    envelope.epoch !== share.epoch ||
    envelope.senderId !== share.senderId ||
    envelope.recipientId !== share.recipientId ||
    envelope.nodeId !== share.rootNodeId ||
    envelope.senderKeyVersion !== share.senderKeyVersion ||
    envelope.recipientKeyVersion !== activeIdentity.keyVersion ||
    envelope.recipientKeyVersion !== share.recipientKeyVersion ||
    envelope.recordVersion !== share.recordVersion ||
    envelope.generationScope !== null ||
    !nullableEqualBytes(
      envelope.previousRecordHash,
      expectedPreviousRecordHash,
    ) ||
    !equalBytes(
      senderFingerprint,
      fromBase64Url(share.senderFingerprintSha256),
    ) ||
    envelope.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
    envelope.suiteId !== VAULT_SUITE_ID
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share envelope scope is invalid.",
    );
  }
  const wrapperProofs = share.wrapperProofs ?? [];
  if (
    envelope.formatVersion === VAULT_SHARE_ENVELOPE_VERSION &&
    (envelope.wrapperSetRoot === null ||
      envelope.wrapperCount < 1 ||
      wrapperProofs.length !== wrapperBytes.length)
  ) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share wrapper commitment is invalid.",
    );
  }
  const directoryMaterial = share.directory;
  const directoryCbor = directoryMaterial
    ? fromBase64Url(directoryMaterial.canonicalCbor)
    : null;
  const directory = directoryCbor ? decodeShareDirectory(directoryCbor) : null;
  if (directory && directoryMaterial) {
    const directorySignature = fromBase64Url(directoryMaterial.signature);
    if (
      !sodium.crypto_sign_verify_detached(
        directorySignature,
        directoryCbor as Uint8Array,
        fromBase64Url(plan.signerEd25519PublicKey),
      ) ||
      directory.formatVersion !== VAULT_SHARE_DIRECTORY_VERSION ||
      directory.suiteId !== VAULT_SUITE_ID ||
      directory.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
      directory.nodeId !== plan.nodeId ||
      directory.recordVersion !== plan.recordVersion ||
      directory.generationNumber !== plan.generationNumber ||
      directory.signerKeyVersion !== plan.signerKeyVersion ||
      directory.wrapperCount < wrapperBytes.length ||
      directoryMaterial.wrapperProofs.length !== wrapperBytes.length ||
      !equalBytes(directory.recordHash, fromBase64Url(plan.recordHash)) ||
      !equalBytes(directory.generationId, fromBase64Url(plan.generationId))
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "The share-wrapper directory is invalid.",
      );
    }
  }
  const commitments = await mapWithConcurrency(
    wrapperHashes,
    SHARE_HASH_CRYPTO_CONCURRENCY,
    async (hashBytes, index) => {
      let committed = containsFixedHash(bootstrap.wrapperHashes, hashBytes);
      if (!committed && envelope.formatVersion === VAULT_FORMAT_VERSION) {
        committed = containsFixedHash(envelope.wrapperHashes, hashBytes);
      }
      if (
        !committed &&
        envelope.formatVersion === VAULT_SHARE_ENVELOPE_VERSION
      ) {
        const proof = wrapperProofs[index];
        if (proof !== null) {
          const proofBytes = fromBase64Url(proof.proof);
          try {
            committed = await verifyWrapperSetProof({
              wrapperHash: hashBytes,
              leafIndex: proof.leafIndex,
              proof: proofBytes,
              wrapperCount: envelope.wrapperCount,
              expectedRoot: envelope.wrapperSetRoot as Uint8Array,
            });
          } finally {
            wipe(proofBytes);
          }
        }
      }
      if (!committed && directory && directoryMaterial) {
        const proof = directoryMaterial.wrapperProofs[index];
        const proofBytes = fromBase64Url(proof.proof);
        try {
          committed = await verifyWrapperSetProof({
            wrapperHash: hashBytes,
            leafIndex: proof.leafIndex,
            proof: proofBytes,
            wrapperCount: directory.wrapperCount,
            expectedRoot: directory.wrapperSetRoot,
          });
        } finally {
          wipe(proofBytes);
        }
      }
      return { committed, hashBytes };
    },
  );
  const seenWrapperHashes: Uint8Array[] = [];
  for (const { committed, hashBytes } of commitments) {
    if (committed && !containsFixedHash(seenWrapperHashes, hashBytes)) {
      seenWrapperHashes.push(hashBytes);
    } else {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "A share wrapper is not committed.",
      );
    }
  }
  if (wrappers.length !== (plan.entryType === "file" ? 2 : 1)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share wrapper count is invalid.",
    );
  }
  for (const wrapper of wrappers) {
    if (
      (wrapper.kind !== 3 && wrapper.kind !== 4) ||
      wrapper.formatVersion !== VAULT_FORMAT_VERSION ||
      wrapper.aadSchemaId !== VAULT_AAD_SCHEMA_ID ||
      wrapper.nodeId !== plan.nodeId ||
      wrapper.shareId !== share.shareId ||
      wrapper.epoch !== share.epoch ||
      wrapper.recordVersion !== plan.recordVersion
    ) {
      throw vaultError(
        "AUTHENTICATION_FAILED",
        "A share wrapper has an invalid scope.",
      );
    }
  }
  // Scope, signature and per-node proofs have all been verified. Coalesce
  // only the expensive HPKE decapsulation of the exact same envelope.
  if (activeIdentity !== identity)
    throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  const epochId = JSON.stringify([
    share.authorizationVersion,
    share.envelopeHash,
    share.senderX25519PublicKey,
    share.senderEd25519PublicKey,
  ]);
  let opening = shareEpochKeys.get(epochId);
  if (!opening) {
    opening = (async () => {
      const [recipientPrivate, senderPublic] = await Promise.all([
        hpkeSuite.kem.importKey(
          "raw",
          toArrayBuffer(activeIdentity.x25519PrivateKey),
          false,
        ),
        hpkeSuite.kem.importKey("raw", toArrayBuffer(senderX25519), true),
      ]);
      const info = hpkeInfo(
        envelope.shareId,
        envelope.epoch,
        envelope.nodeId,
        envelope.envelopeId,
      );
      const aad = encodeRecordAad(
        `share-envelope-${envelope.shareId}-${envelope.epoch}`,
        toBase64Url(envelope.envelopeId),
        envelope.recordVersion,
      );
      const recipient = await hpkeSuite.createRecipientContext({
        recipientKey: recipientPrivate,
        senderPublicKey: senderPublic,
        enc: asBufferSource(envelope.encapsulatedKey),
        info: asBufferSource(info),
      });
      const epochMaterial = new Uint8Array(
        await recipient.open(
          asBufferSource(envelope.ciphertext),
          asBufferSource(aad),
        ),
      );
      try {
        if (epochMaterial.length !== 32)
          throw new Error("The share epoch key is invalid.");
        return await importHkdf(epochMaterial);
      } finally {
        wipe(info, aad, epochMaterial);
      }
    })();
    shareEpochKeys.set(epochId, opening);
    const pending = opening;
    void opening.catch(() => shareEpochKeys.deleteIfUnpinned(epochId, pending));
  }
  const epochKey = await opening;
  const metadataWrapper = wrappers.find(
    (wrapper) =>
      wrapper.kind === 4 &&
      wrapper.nodeId === plan.nodeId &&
      wrapper.shareId === share.shareId &&
      wrapper.epoch === share.epoch,
  );
  const generationWrapper = wrappers.find(
    (wrapper) =>
      wrapper.kind === 3 &&
      wrapper.nodeId === plan.nodeId &&
      wrapper.shareId === share.shareId &&
      wrapper.epoch === share.epoch &&
      wrapper.generationId !== null &&
      equalBytes(wrapper.generationId, fromBase64Url(plan.generationId)),
  );
  if (!metadataWrapper || (plan.entryType === "file" && !generationWrapper)) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The share wrappers are incomplete.",
    );
  }
  const metadataRaw = await decryptShareWrapper(epochKey, metadataWrapper);
  const generationRaw = generationWrapper
    ? await decryptShareWrapper(epochKey, generationWrapper)
    : null;
  try {
    return {
      manifestKey: await importAesKey(metadataRaw),
      contentKey: generationRaw ? await importAesKey(generationRaw) : null,
    };
  } finally {
    wipe(
      envelopeBytes,
      envelopeSignature,
      senderEd25519,
      senderX25519,
      senderFingerprint,
      expectedPreviousRecordHash,
      envelopeHash,
      authorizationVersion,
      directoryCbor,
      metadataRaw,
      generationRaw,
    );
  }
}

function nullableEqualBytes(
  left: Uint8Array | null,
  right: Uint8Array | null,
): boolean {
  if (left === null || right === null) return left === right;
  return equalBytes(left, right);
}

/**
 * Builds a node's next record with a new name. The generation, node key and
 * ciphertext stay as they are, so children wrapped under a folder's node key
 * and the stored content remain valid; only the manifest is re-encrypted and
 * the owner wrapper re-sealed for the new record version.
 */
function renameNode(input: VaultRenameInput): Promise<VaultRenameResult> {
  if (input.plan.share) {
    throw vaultError("NOT_OWNER", "Only the owner can rename this item.");
  }
  return reviseOwnerRecord(input.plan, { name: normalizeName(input.name) });
}

/**
 * Builds a node's next record under another parent folder. The node key is
 * unwrapped with the current parent's key (or the root key) and wrapped again
 * with the destination's, so descendants and content stay valid untouched.
 */
function moveNode(input: VaultMoveInput): Promise<VaultRenameResult> {
  if (input.plan.share) {
    throw vaultError("NOT_OWNER", "Only the owner can move this item.");
  }
  if (input.parentId === input.plan.nodeId) {
    throw new Error("A folder cannot be moved into itself.");
  }
  return reviseOwnerRecord(input.plan, { parentId: input.parentId });
}

async function reviseOwnerRecord(
  plan: VaultMetadataPlan,
  changes: { name?: string; parentId?: string | null },
): Promise<VaultRenameResult> {
  const sessionGeneration = vaultSessionGeneration;
  const activeIdentity = requireIdentity();
  const opened = await openCurrentPlan(plan);
  const nodeKey = opened.nodeKey?.key;
  if (!nodeKey) throw new Error("The owner node key is unavailable.");
  assertVaultSession(sessionGeneration);

  const current = decodeBootstrap(fromBase64Url(plan.bootstrapCbor));
  const ownerWrapper = plan.wrappers
    .map((wrapper) => decodeWrapper(fromBase64Url(wrapper)))
    .find((wrapper) => wrapper.kind === 1 || wrapper.kind === 2);
  if (!ownerWrapper || ownerWrapper.nodeId !== plan.nodeId) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "No owner node-key wrapper is available.",
    );
  }

  const recordVersion = plan.recordVersion + 1;
  const currentParentId = opened.parentId;
  const nextParentId =
    changes.parentId === undefined ? currentParentId : changes.parentId;
  const nextKind: 1 | 2 = nextParentId ? 2 : 1;
  const purpose = nodeWrapperPurpose(ownerWrapper.kind, plan.nodeId);
  const nextPurpose = nodeWrapperPurpose(nextKind, plan.nodeId);
  const wrapperId = randomBytes(16);
  let nodeMaterial: Uint8Array | null = null;
  let wrapperCiphertext: Uint8Array | null = null;
  let wrapperBytes: Uint8Array | null = null;
  let encryptedManifest: Uint8Array | null = null;
  let completed = false;
  const parentLease =
    ownerWrapper.kind === 2 && ownerWrapper.parentNodeId
      ? pinNodeKey(ownerWrapper.parentNodeId)
      : null;
  const nextParentLease =
    nextParentId && nextParentId !== currentParentId
      ? pinNodeKey(nextParentId)
      : null;
  try {
    const wrappingKey =
      ownerWrapper.kind === 1 ? requireRootKey() : (parentLease?.value ?? null);
    if (!wrappingKey) {
      throw vaultError(
        "PARENT_KEY_REQUIRED",
        `Unlock the parent folder first:${ownerWrapper.parentNodeId ?? ""}`,
      );
    }
    const nextWrappingKey =
      nextParentId === currentParentId
        ? wrappingKey
        : nextKind === 1
          ? requireRootKey()
          : (nextParentLease?.value ?? null);
    if (!nextWrappingKey) {
      throw vaultError(
        "PARENT_KEY_REQUIRED",
        `Unlock the destination folder first:${nextParentId ?? ""}`,
      );
    }
    nodeMaterial = await decryptDerivedRecord(
      wrappingKey,
      ownerWrapper.wrapperId,
      purpose,
      toBase64Url(ownerWrapper.wrapperId),
      ownerWrapper.recordVersion,
      ownerWrapper.ciphertext,
    );
    if (nodeMaterial.length !== 32) {
      throw new Error("The node key has an invalid length.");
    }
    wrapperCiphertext = await encryptDerivedRecord(
      nextWrappingKey,
      wrapperId,
      nextPurpose,
      toBase64Url(wrapperId),
      recordVersion,
      nodeMaterial,
    );
    assertVaultSession(sessionGeneration);
    wrapperBytes = encodeWrapper({
      ...ownerWrapper,
      kind: nextKind,
      parentNodeId: nextParentId,
      wrapperId,
      recordVersion,
      ciphertext: wrapperCiphertext,
    });

    const manifest: VaultManifest = {
      ...opened.manifest,
      name: changes.name ?? opened.manifest.name,
      parentId: nextParentId,
    };
    const sealed = await sealManifest(
      nodeKey,
      {
        nodeId: plan.nodeId,
        generationId: current.generationId,
        recordVersion,
      },
      manifest,
    );
    encryptedManifest = sealed.encryptedManifest;
    assertVaultSession(sessionGeneration);
    const bootstrap: VaultBootstrapRecord = {
      ...current,
      formatVersion: sealed.formatVersion,
      manifestIv: sealed.manifestIv,
      wrapperIds: [wrapperId],
      signerKeyVersion: activeIdentity.keyVersion,
      recordVersion,
      previousRecordHash: fromBase64Url(plan.recordHash),
      manifestHash: await sha256(encryptedManifest),
      wrapperHashes: [await sha256(wrapperBytes)],
    };
    const bootstrapCbor = encodeBootstrap(bootstrap);
    const bootstrapSignature = sodium.crypto_sign_detached(
      bootstrapCbor,
      activeIdentity.ed25519PrivateKey,
    );
    const recordHash = toBase64Url(
      await sha256Parts(bootstrapCbor, bootstrapSignature),
    );
    assertVaultSession(sessionGeneration);
    rememberMetadata({
      status: "ready",
      nodeId: plan.nodeId,
      recordVersion,
      recordHash,
      access: "owned",
      manifest,
    });
    // From here on the record before the move no longer says where the item
    // is. `forgetMove` takes this back when the move does not go through.
    if (nextParentId !== currentParentId) {
      rememberPlacement(plan.nodeId, recordVersion, nextParentId);
    }
    completed = true;
    return {
      record: {
        bootstrapCbor,
        bootstrapSignature,
        encryptedManifest,
        wrappers: [wrapperBytes],
      },
      recordVersion,
      recordHash,
      manifest,
    };
  } finally {
    parentLease?.release();
    nextParentLease?.release();
    wipe(nodeMaterial, wrapperCiphertext);
    if (!completed) wipe(wrapperId, wrapperBytes, encryptedManifest);
  }
}

function containsFixedHash(
  hashes: readonly Uint8Array[],
  expected: Uint8Array,
): boolean {
  return hashes.some((hash) => equalBytes(hash, expected));
}

function validFileManifestLayout(
  manifest: VaultManifest,
  ciphertextLength: number,
): boolean {
  if (
    manifest.plaintextBytes < 0 ||
    manifest.plaintextBytes > manifest.paddedBytes
  ) {
    return false;
  }
  try {
    const layout = encryptedLength(manifest.paddedBytes);
    return (
      layout.chunkCount === manifest.chunkCount &&
      layout.ciphertextBytes === ciphertextLength
    );
  } catch {
    return false;
  }
}

async function decryptShareWrapper(
  epochKey: CryptoKey,
  wrapper: VaultWrapperRecord,
): Promise<Uint8Array> {
  if (wrapper.kind !== 3 && wrapper.kind !== 4) {
    throw new Error("The share wrapper kind is invalid.");
  }
  return decryptDerivedRecord(
    epochKey,
    wrapper.wrapperId,
    shareWrapperPurpose(
      wrapper.shareId ?? "",
      wrapper.epoch ?? 0,
      wrapper.nodeId,
      wrapper.kind,
    ),
    toBase64Url(wrapper.wrapperId),
    wrapper.recordVersion,
    wrapper.ciphertext,
  );
}

/**
 * Confirms someone's encryption keys: the caller has compared the fingerprint
 * with them. The signature is what later shares are checked against.
 */
async function acceptContact(contact: VaultShareRecipient): Promise<string> {
  const activeIdentity = requireIdentity();
  await validateShareIdentity(contact);
  const statement = encodeContactAcceptance(contact);
  try {
    return toBase64Url(
      sodium.crypto_sign_detached(statement, activeIdentity.ed25519PrivateKey),
    );
  } finally {
    wipe(statement);
  }
}

/** Refuses keys that this vault did not confirm itself. */
async function assertAcceptedContact(
  contact: VaultShareRecipient,
): Promise<void> {
  const activeIdentity = requireIdentity();
  await validateShareIdentity(contact);
  const statement = encodeContactAcceptance(contact);
  const signature = contact.acceptanceSignature
    ? fromBase64Url(contact.acceptanceSignature)
    : null;
  const accepted =
    signature?.length === sodium.crypto_sign_BYTES &&
    sodium.crypto_sign_verify_detached(
      signature,
      statement,
      activeIdentity.ed25519PublicKey,
    );
  wipe(statement, signature);
  if (!accepted) {
    throw vaultError(
      "CONTACT_UNCONFIRMED",
      `Confirm this person's encryption key first:${contact.userId}`,
    );
  }
}

async function validateShareIdentity(
  recipient: VaultShareRecipient,
): Promise<void> {
  const x25519 = fromBase64Url(recipient.x25519PublicKey);
  const ed25519 = fromBase64Url(recipient.ed25519PublicKey);
  if (x25519.length !== 32 || ed25519.length !== 32) {
    throw new Error("The recipient identity keys are invalid.");
  }
  const fingerprint = await sha256Parts(x25519, ed25519);
  if (!equalBytes(fingerprint, fromBase64Url(recipient.fingerprintSha256))) {
    throw new Error("The recipient identity fingerprint is invalid.");
  }
  wipe(x25519, ed25519, fingerprint);
}

function hpkeInfo(
  shareId: string,
  epoch: number,
  rootNodeId: string,
  envelopeId: Uint8Array,
): Uint8Array {
  return utf8(
    `aeralyth/hpke-auth/v1/${shareId}/${epoch}/${rootNodeId}/${toBase64Url(envelopeId)}`,
  );
}

function shareOwnerPurpose(shareId: string, epoch: number): string {
  return `share-epoch-owner-${shareId}-${epoch}`;
}

function boundShareOwnerPurpose(share: ShareKeyScope): string {
  return `share-epoch-owner/v2/${share.shareId}/${share.epoch}/${share.rootNodeId}`;
}

function shareWrapperPurpose(
  shareId: string,
  epoch: number,
  nodeId: string,
  kind: 3 | 4,
): string {
  return `share-wrapper-${kind}-${shareId}-${epoch}-${nodeId}`;
}

function derivePasswordMaterial(
  password: string,
  salt: Uint8Array,
): Uint8Array {
  return sodium.crypto_pwhash(
    ARGON2ID_PROFILE.outputBytes,
    password,
    salt,
    ARGON2ID_PROFILE.operations,
    ARGON2ID_PROFILE.memoryBytes,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
}

async function importHkdf(material: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    asBufferSource(material),
    "HKDF",
    false,
    ["deriveBits", "deriveKey"],
  );
}

async function deriveAesKey(
  base: CryptoKey,
  salt: Uint8Array,
  info: string,
): Promise<CryptoKey> {
  if (base.usages.includes("deriveKey")) {
    return crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: asBufferSource(salt),
        info: asBufferSource(utf8(info)),
      },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
  // Older persisted roots were imported for deriveBits only.
  const material = await deriveKeyMaterial(base, salt, info);
  try {
    return await importAesKey(material);
  } finally {
    wipe(material);
  }
}

async function deriveKeyMaterial(
  base: CryptoKey,
  salt: Uint8Array,
  info: string,
): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: asBufferSource(salt),
        info: asBufferSource(utf8(info)),
      },
      base,
      256,
    ),
  );
}

async function importAesKey(material: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    asBufferSource(material),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function wrapRootMaterial(
  rootMaterial: Uint8Array,
  wrappingBase: CryptoKey,
  purpose: string,
  derivationSalt: Uint8Array,
  wrapperId: Uint8Array,
  version: number,
): Promise<Uint8Array> {
  return encryptDerivedRecord(
    wrappingBase,
    derivationSalt,
    purpose,
    toBase64Url(wrapperId),
    version,
    rootMaterial,
  );
}

async function unwrapRootMaterial(
  ciphertext: Uint8Array,
  wrappingBase: CryptoKey,
  purpose: string,
  derivationSalt: Uint8Array,
  wrapperId: Uint8Array,
  version: number,
): Promise<Uint8Array> {
  return decryptDerivedRecord(
    wrappingBase,
    derivationSalt,
    purpose,
    toBase64Url(wrapperId),
    version,
    ciphertext,
  );
}

async function encryptRootRecord(
  root: CryptoKey,
  purpose: string,
  recordId: Uint8Array,
  version: number,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  return encryptDerivedRecord(
    root,
    recordId,
    purpose,
    toBase64Url(recordId),
    version,
    plaintext,
  );
}

async function decryptRootRecord(
  root: CryptoKey,
  purpose: string,
  recordId: Uint8Array,
  version: number,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  return decryptDerivedRecord(
    root,
    recordId,
    purpose,
    toBase64Url(recordId),
    version,
    ciphertext,
  );
}

type ManifestScope = Pick<
  VaultBootstrapRecord,
  "nodeId" | "generationId" | "recordVersion"
>;

function deriveManifestKey(
  nodeKey: CryptoKey,
  { nodeId, generationId, recordVersion }: ManifestScope,
): Promise<CryptoKey> {
  return deriveAesKey(
    nodeKey,
    generationId,
    `aeralyth/manifest/v1/${nodeId}/${recordVersion}`,
  );
}

/** Encrypts a manifest in the node record format this release writes. */
async function sealManifest(
  nodeKey: CryptoKey,
  scope: ManifestScope,
  manifest: VaultManifest,
): Promise<{
  formatVersion: number;
  manifestIv: Uint8Array;
  encryptedManifest: Uint8Array;
}> {
  const formatVersion = VAULT_NODE_RECORD_VERSION;
  const padded = formatVersion === VAULT_PADDED_RECORD_VERSION;
  const manifestKey = await deriveManifestKey(nodeKey, scope);
  const encoded = encodeManifest(manifest);
  const plaintext = padded ? padManifest(encoded) : encoded;
  const aad = encodeRecordAad("manifest", scope.nodeId, scope.recordVersion);
  // Two devices can prepare the same version of a record at once, and both
  // derive this key. The random nonce keeps their manifests apart.
  const manifestIv = padded ? randomBytes(12) : zeroNonce();
  try {
    const encryptedManifest = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(manifestIv),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        manifestKey,
        asBufferSource(plaintext),
      ),
    );
    return { formatVersion, manifestIv, encryptedManifest };
  } finally {
    wipe(encoded, plaintext, aad);
  }
}

/** Decrypts the manifest of a node record whose signature has been checked. */
async function openManifest(
  manifestKey: CryptoKey,
  bootstrap: VaultBootstrapRecord,
  encryptedManifest: Uint8Array,
): Promise<VaultManifest> {
  const aad = encodeRecordAad(
    "manifest",
    bootstrap.nodeId,
    bootstrap.recordVersion,
  );
  let plaintext: Uint8Array | null = null;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(bootstrap.manifestIv),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        manifestKey,
        asBufferSource(encryptedManifest),
      ),
    );
  } catch (error) {
    throw vaultError(
      "AUTHENTICATION_FAILED",
      "The encrypted manifest is invalid.",
      error,
    );
  } finally {
    wipe(aad);
  }
  try {
    const manifest = decodeManifest(
      bootstrap.formatVersion === VAULT_PADDED_RECORD_VERSION
        ? unpadManifest(plaintext)
        : plaintext,
    );
    return { ...manifest, name: readableName(manifest.name) };
  } finally {
    wipe(plaintext);
  }
}

async function encryptDerivedRecord(
  base: CryptoKey,
  salt: Uint8Array,
  purpose: string,
  recordId: string,
  version: number,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const key = await deriveAesKey(
    base,
    salt,
    `aeralyth/${purpose}/v1/${recordId}/${version}`,
  );
  const aad = encodeRecordAad(purpose, recordId, version);
  try {
    return new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(zeroNonce()),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        key,
        asBufferSource(plaintext),
      ),
    );
  } finally {
    wipe(aad);
  }
}

async function decryptDerivedRecord(
  base: CryptoKey,
  salt: Uint8Array,
  purpose: string,
  recordId: string,
  version: number,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const key = await deriveAesKey(
    base,
    salt,
    `aeralyth/${purpose}/v1/${recordId}/${version}`,
  );
  const aad = encodeRecordAad(purpose, recordId, version);
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: asBufferSource(zeroNonce()),
          additionalData: asBufferSource(aad),
          tagLength: 128,
        },
        key,
        asBufferSource(ciphertext),
      ),
    );
  } finally {
    wipe(aad);
  }
}

function nodeWrapperPurpose(kind: 1 | 2 | 3 | 4, nodeId: string): string {
  return `node-wrapper-${kind}-${nodeId}`;
}

function assertUnlockMaterial(material: VaultUnlockMaterial): void {
  if (
    material.formatVersion !== VAULT_FORMAT_VERSION ||
    material.vaultVersion < 1
  ) {
    throw new Error("The server returned an unsupported vault format.");
  }
  assertArgon2idProfile(material.kdf);
  if (
    fromBase64Url(material.kdf.salt).length !== 16 ||
    fromBase64Url(material.passwordWrapper.id).length !== 16 ||
    fromBase64Url(material.passwordWrapper.ciphertext).length !== 48 ||
    fromBase64Url(material.recoveryWrapper.salt).length !== 16 ||
    fromBase64Url(material.recoveryWrapper.id).length !== 16 ||
    fromBase64Url(material.recoveryWrapper.ciphertext).length !== 48
  ) {
    throw new Error("The server returned invalid vault wrapping material.");
  }
  if (
    material.accountState &&
    (fromBase64Url(material.accountState.recordId).length !== 16 ||
      material.accountState.version !== material.vaultVersion ||
      !Number.isSafeInteger(material.accountState.ciphertextBytes) ||
      material.accountState.ciphertextBytes < 16 ||
      material.accountState.ciphertextBytes > 4 * 1024 * 1024)
  ) {
    throw new Error("The server returned an invalid account-state manifest.");
  }
}

function requireRootKey(): CryptoKey {
  if (!rootKey) throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  return rootKey;
}

/** The owner's root key, or the link key a plan for that link needs. */
function requirePlanSession(plan: VaultMetadataPlan): void {
  if (plan.link) {
    requireLinkSession(plan.link.shareId, plan.link.epoch);
  } else {
    requireRootKey();
  }
}

function requireAnySession(): void {
  if (!rootKey && !linkSession) {
    throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  }
}

function requireLinkSession(shareId: string, epoch: number): CryptoKey {
  if (
    !linkSession ||
    linkSession.shareId !== shareId ||
    linkSession.epoch !== epoch
  ) {
    throw vaultError(
      "LINK_KEY_REQUIRED",
      "This share link's key does not match the shared item.",
    );
  }
  return linkSession.epochKey;
}

function assertVaultSession(generation: number): void {
  if (generation !== vaultSessionGeneration || (!rootKey && !linkSession)) {
    throw vaultError(
      "VAULT_LOCKED",
      "The vault was locked during this operation.",
    );
  }
}

function requireIdentity(): IdentitySecrets {
  if (!identity) throw vaultError("VAULT_LOCKED", "Unlock the vault first.");
  return identity;
}

function requireEncryptionSession(sessionId: string): EncryptionSession {
  const session = encryptionSessions.get(sessionId);
  if (!session)
    throw new Error("The encryption session is no longer available.");
  assertEncryptionSessionActive(sessionId, session);
  return session;
}

function assertEncryptionSessionActive(
  sessionId: string,
  session: EncryptionSession,
): void {
  if (session.sessionGeneration !== vaultSessionGeneration) {
    throw vaultError("VAULT_LOCKED", "The vault locked during encryption.");
  }
  if (encryptionSessions.get(sessionId) !== session) {
    throw vaultError(
      "CRYPTO_SESSION_ABORTED",
      "The encryption session was aborted.",
    );
  }
}

function assertDecryptionSessionActive(
  sessionId: string,
  session: DecryptionSession,
): void {
  if (session.sessionGeneration !== vaultSessionGeneration) {
    throw vaultError("VAULT_LOCKED", "The vault locked during decryption.");
  }
  if (decryptionSessions.get(sessionId) !== session) {
    throw vaultError(
      "CRYPTO_SESSION_ABORTED",
      "The decryption session was aborted.",
    );
  }
}

function isCryptoLifecycleError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "VAULT_LOCKED" || code === "CRYPTO_SESSION_ABORTED";
}

/**
 * Accepts the passwords that accounts were given before there was a minimum: a
 * vault may still have to move to such a one. The forms and the MCP server hold
 * a new password to the present limits.
 */
function validatePassword(password: string): void {
  const passwordBytes = utf8(password);
  try {
    if (passwordBytes.length < 8 || passwordBytes.length > 1024) {
      throw new Error("Use a password between 8 and 1024 bytes.");
    }
  } finally {
    wipe(passwordBytes);
  }
}

function validateNodeId(nodeId: string): void {
  if (!isVaultNodeId(nodeId)) {
    throw new Error("The vault node ID is invalid.");
  }
}

/** Names written elsewhere, by another version or another account. */
function readableName(name: string): string {
  return withoutDisplayControls(name) || "Unnamed";
}

function normalizeName(name: string): string {
  const normalized = withoutDisplayControls(name.normalize("NFC")).trim();
  if (!normalized || normalized.length > 1024 || normalized.includes("\0")) {
    throw new Error("The file or folder name is invalid.");
  }
  return normalized;
}

function vaultError(
  code: string,
  message: string,
  cause?: unknown,
): Error & { code: string } {
  const error = new Error(
    message,
    cause === undefined ? undefined : { cause },
  ) as Error & {
    code: string;
  };
  error.code = code;
  return error;
}

function normalizeError(error: unknown): { message: string; code?: string } {
  if (error instanceof Error) {
    const coded = error as Error & { code?: unknown };
    return {
      message: error.message || "Vault operation failed.",
      ...(typeof coded.code === "string" ? { code: coded.code } : {}),
    };
  }
  return { message: "Vault operation failed." };
}
