import type {
  VaultAccess,
  VaultActiveShareContext,
  VaultDownloadPlan,
  VaultEntryType,
  VaultManifest,
  VaultMetadataPlan,
  VaultMetadataReference,
  VaultNodeRecord,
  VaultPasswordRewrapPayload,
  VaultRewrapPayload,
  VaultSetupPayload,
  VaultShareNodeSnapshot,
  VaultSharePreparationPlan,
  VaultShareRecipient,
  VaultUnlockMaterial,
} from "@/features/vault/protocol";

export type VaultWorkerRequest =
  | { id: number; type: "preflight" }
  | {
      id: number;
      type: "encryptInline";
      input: VaultEncryptionInput;
      plaintext: ArrayBuffer;
    }
  | {
      id: number;
      type: "deriveAuthCredential";
      username: string;
      password: string;
      salt: string;
    }
  | {
      id: number;
      type: "derivePasswordCredential";
      password: string;
      salt: string;
      /** Hold the calculation for the vault step that follows. */
      keep: boolean;
    }
  | {
      id: number;
      type: "setup";
      password: string;
      /** The account's own salt, so one calculation serves both. */
      salt?: string;
    }
  | {
      id: number;
      type: "unlock";
      password: string;
      material: VaultUnlockMaterial;
    }
  | {
      id: number;
      type: "resume";
      sessionId: string;
      sessionBinding: string;
      material: VaultUnlockMaterial;
    }
  | {
      id: number;
      type: "persistSession";
      sessionId: string;
      sessionBinding: string;
      expiresAt: number;
      vaultVersion: number;
    }
  | {
      id: number;
      type: "extendSession";
      sessionId: string;
      expiresAt: number;
    }
  | {
      id: number;
      type: "recover";
      recoveryCode: string;
      newPassword: string;
      material: VaultUnlockMaterial;
      newSalt?: string;
    }
  | {
      id: number;
      type: "rewrapPassword";
      currentPassword: string;
      newPassword: string;
      material: VaultUnlockMaterial;
      newSalt?: string;
    }
  | { id: number; type: "lock" }
  | {
      id: number;
      type: "openPlan";
      plan: VaultMetadataPlan;
    }
  | {
      id: number;
      type: "getCachedMetadata";
      references: VaultMetadataReference[];
    }
  | {
      id: number;
      type: "openMetadataPlans";
      plans: VaultMetadataPlan[];
      concurrency: number;
      priorityCount: number;
    }
  | {
      id: number;
      type: "cancelMetadataOperation";
      operationId: number;
    }
  | {
      id: number;
      type: "startEncryption";
      input: VaultEncryptionInput;
    }
  | {
      id: number;
      type: "encryptChunk";
      sessionId: string;
      chunkIndex: number;
      plaintext: ArrayBuffer;
    }
  | {
      id: number;
      type: "finalizeEncryption";
      sessionId: string;
    }
  | {
      id: number;
      type: "abortEncryption";
      sessionId: string;
      nodeId: string;
    }
  | {
      id: number;
      type: "createShareDirectory";
      input: VaultShareDirectoryInput;
    }
  | {
      id: number;
      type: "renameNode";
      input: VaultRenameInput;
    }
  | {
      id: number;
      type: "moveNode";
      input: VaultMoveInput;
    }
  | {
      id: number;
      /** Asks which items an earlier listing showed in a newer version. */
      type: "findOutdated";
      references: VaultMetadataReference[];
    }
  | {
      id: number;
      type: "acceptOutdated";
      nodeIds: string[];
    }
  | {
      id: number;
      type: "forgetMove";
      nodeId: string;
      recordVersion: number;
    }
  | {
      id: number;
      type: "clearShareContextCache";
      cacheKey: string;
    }
  | {
      id: number;
      type: "startDecryption";
      plan: VaultDownloadPlan;
      /** Accept each chunk once in any order, for playback that seeks. */
      anyOrder?: boolean;
    }
  | {
      id: number;
      type: "decryptChunk";
      sessionId: string;
      chunkIndex: number;
      ciphertext: ArrayBuffer;
    }
  | {
      id: number;
      type: "finalizeDecryption";
      sessionId: string;
    }
  | {
      id: number;
      type: "abortDecryption";
      sessionId: string;
    }
  | {
      id: number;
      type: "createShareMaterial";
      input: VaultShareMaterialInput;
    }
  | {
      id: number;
      type: "rotateShareMaterial";
      input: VaultShareRotationInput;
    }
  | {
      id: number;
      type: "createShareLinkMaterial";
      input: VaultShareLinkMaterialInput;
    }
  | {
      id: number;
      type: "revealShareLinkKey";
      input: VaultShareLinkRevealInput;
    }
  | {
      id: number;
      type: "bindShareKey";
      input: VaultShareKeyBindingInput;
    }
  | {
      id: number;
      type: "ownKeyFingerprint";
    }
  | {
      id: number;
      type: "acceptContact";
      contact: VaultShareRecipient;
    }
  | {
      id: number;
      type: "openLinkSession";
      input: VaultLinkSessionInput;
    };

export type VaultEncryptionInput = {
  nodeId?: string;
  parentId: string | null;
  entryType: VaultEntryType;
  name: string;
  mimeType: string | null;
  plaintextBytes: number;
  lastModified: number;
  generationNumber?: number;
  recordVersion?: number;
  previousRecordHash?: string | null;
};

export type VaultEncryptionStart = {
  sessionId: string;
  nodeId: string;
  generationNumber: number;
  generationId: string;
  recordVersion: number;
  paddedBytes: number;
  ciphertextLength: number;
  chunkCount: number;
};

export type VaultEncryptedChunk = {
  ciphertext: ArrayBuffer;
  ciphertextBytes: number;
};

export type VaultEncryptionComplete = {
  nodeId: string;
  generationNumber: number;
  generationId: string;
  recordVersion: number;
  ciphertextLength: number;
  chunkCount: number;
  record: VaultNodeRecord;
};

/** The owner's current head of a node, and the name its next record carries. */
export type VaultRenameInput = {
  plan: VaultMetadataPlan;
  name: string;
};

/** Moves a node under `parentId`, or to the top level when it is null. */
export type VaultMoveInput = {
  plan: VaultMetadataPlan;
  parentId: string | null;
};

/**
 * The node's next record: the same generation, node key and ciphertext, with
 * a re-encrypted manifest and a re-wrapped owner node key for the new version.
 */
export type VaultRenameResult = {
  record: VaultNodeRecord;
  recordVersion: number;
  recordHash: string;
  manifest: VaultManifest;
};

export type VaultShareDirectoryInput = {
  nodeId: string;
  entryType: VaultEntryType;
  generationNumber: number;
  generationId: string;
  recordVersion: number;
  recordHash: string;
  shareContexts: VaultActiveShareContext[];
  shareContextCacheKey?: string;
};

export type VaultShareDirectoryResult = {
  directoryCbor: Uint8Array;
  directorySignature: Uint8Array;
  wrappers: Uint8Array[];
};

export type VaultOpenPlanResult = {
  manifest: VaultManifest;
};

export type VaultMetadataOpenResult =
  | {
      status: "ready";
      nodeId: string;
      recordHash: string;
      access: VaultAccess;
      manifest: VaultManifest;
    }
  | {
      status: "unavailable";
      nodeId: string;
      recordHash: string;
      error: string;
      code?: string;
    };

export type VaultCachedMetadataResult = Extract<
  VaultMetadataOpenResult,
  { status: "ready" }
>;

export type VaultShareMaterialProgress = {
  completedNodes: number;
  totalNodes: number;
};

export type VaultWorkerProgress =
  | {
      type: "openMetadataPlans";
      results: VaultMetadataOpenResult[];
    }
  | (VaultShareMaterialProgress & {
      type: "shareMaterial";
      nodeId: string;
      wrappers: Uint8Array[];
    });

export type VaultDecryptionStart = VaultOpenPlanResult & {
  sessionId: string;
};

export type VaultDecryptedChunk = {
  plaintext: ArrayBuffer;
  plaintextBytes: number;
};

export type VaultSetupResult = {
  payload: VaultSetupPayload;
  recoveryCode: string;
};

export type VaultUnlockResult = {
  vaultVersion: number;
  identityFingerprint: string;
};

export type VaultResumeResult =
  | { resumed: true; expiresAt: number }
  | { resumed: false };

export type VaultRecoveryResult = {
  payload: VaultRewrapPayload;
  recoveryCode: string;
};

export type VaultPasswordRewrapResult = {
  payload: VaultPasswordRewrapPayload;
};

export type VaultShareMaterialInput = {
  shareId: string;
  rootNodeId: string;
  senderId: string;
  recipient: VaultShareRecipient;
  nodes: VaultShareNodeSnapshot[];
  plans: VaultSharePreparationPlan[];
};

export type VaultShareRotationInput = {
  shareId: string;
  rootNodeId: string;
  senderId: string;
  epoch: number;
  recordVersion: number;
  previousRecordHash: string;
  recipients: VaultShareRecipient[];
  nodes: VaultShareNodeSnapshot[];
  plans: VaultSharePreparationPlan[];
};

export type VaultShareMaterialResult = {
  wrappers: Uint8Array[];
  envelopes: Array<{ canonicalCbor: Uint8Array; signature: Uint8Array }>;
  ownerEpochKey: VaultShareOwnerKey;
};

export type VaultShareLinkMaterialInput = {
  shareId: string;
  rootNodeId: string;
  senderId: string;
  nodes: VaultShareNodeSnapshot[];
  plans: VaultSharePreparationPlan[];
};

/** The link key is the fragment; only `accessHash` is sent to the server. */
/** What an owner puts into a link: its key and their own signing key's mark. */
export type VaultShareLinkSecret = { linkKey: Uint8Array; owner: string };

export type VaultShareLinkMaterialResult = VaultShareMaterialResult &
  VaultShareLinkSecret & { accessHash: Uint8Array };

/** The owner's copy of a share key as stored, encrypted under the root key. */
export type VaultShareOwnerKey = {
  wrapperId: Uint8Array;
  ciphertext: Uint8Array;
};

/**
 * An owner key made before these records named the shared item, together with
 * the evidence that the key already opens that item: a wrapper made for the
 * item under the share key, and the item's own record of the same version.
 */
export type VaultShareKeyBindingInput = VaultActiveShareContext & {
  rootPlan: VaultMetadataPlan;
  rootWrapper: string;
};

/** The owner's root-key copy of a link's share-epoch key. */
export type VaultShareLinkRevealInput = {
  shareId: string;
  epoch: number;
  rootNodeId: string;
  wrapperId: string;
  ciphertext: string;
};

export type VaultLinkSessionInput = {
  shareId: string;
  epoch: number;
  linkKey: Uint8Array;
  /** The mark of the owner's signing key; null for links made without it. */
  owner: string | null;
};

export type VaultWorkerResult =
  | { type: "preflight"; supported: true }
  | { type: "deriveAuthCredential"; credential: string }
  | { type: "derivePasswordCredential"; credential: string }
  | { type: "setup"; result: VaultSetupResult }
  | { type: "unlock"; result: VaultUnlockResult }
  | { type: "resume"; result: VaultResumeResult }
  | { type: "persistSession" }
  | { type: "extendSession" }
  | { type: "recover"; result: VaultRecoveryResult }
  | { type: "rewrapPassword"; result: VaultPasswordRewrapResult }
  | { type: "lock" }
  | { type: "openPlan"; result: VaultOpenPlanResult }
  | { type: "getCachedMetadata"; results: VaultCachedMetadataResult[] }
  | { type: "openMetadataPlans"; results: VaultMetadataOpenResult[] }
  | { type: "cancelMetadataOperation" }
  | { type: "startEncryption"; result: VaultEncryptionStart }
  | { type: "encryptChunk"; result: VaultEncryptedChunk }
  | {
      type: "encryptInline";
      result: {
        sessionId: string;
        complete: VaultEncryptionComplete;
        ciphertext: ArrayBuffer;
      };
    }
  | { type: "finalizeEncryption"; result: VaultEncryptionComplete }
  | { type: "abortEncryption" }
  | { type: "createShareDirectory"; result: VaultShareDirectoryResult }
  | { type: "renameNode"; result: VaultRenameResult }
  | { type: "moveNode"; result: VaultRenameResult }
  | { type: "findOutdated"; nodeIds: string[] }
  | { type: "acceptOutdated" }
  | { type: "forgetMove" }
  | { type: "clearShareContextCache" }
  | { type: "startDecryption"; result: VaultDecryptionStart }
  | { type: "decryptChunk"; result: VaultDecryptedChunk }
  | { type: "finalizeDecryption" }
  | { type: "abortDecryption" }
  | { type: "createShareMaterial"; result: VaultShareMaterialResult }
  | { type: "rotateShareMaterial"; result: VaultShareMaterialResult }
  | { type: "createShareLinkMaterial"; result: VaultShareLinkMaterialResult }
  | { type: "revealShareLinkKey"; result: VaultShareLinkSecret }
  | { type: "bindShareKey"; result: VaultShareOwnerKey }
  | { type: "ownKeyFingerprint"; fingerprint: string }
  | { type: "acceptContact"; signature: string }
  | { type: "openLinkSession" };

export type VaultWorkerResponse =
  | { id: number; ok: true; result: VaultWorkerResult }
  | { id: number; ok: true; progress: VaultWorkerProgress }
  | { id: number; ok: false; error: string; code?: string };
