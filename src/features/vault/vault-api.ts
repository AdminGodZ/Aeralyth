import type { PasswordProof } from "@/features/auth/account-credentials";
import { WeightedSemaphore } from "@/features/vault/bounded-async";
import type {
  VaultAccountStateManifest,
  VaultActiveShareContext,
  VaultDownloadPlan,
  VaultMetadataPlan,
  VaultMetadataReference,
  VaultNodeRecord,
  VaultPasswordRewrapPayload,
  VaultPublicIdentity,
  VaultRewrapPayload,
  VaultSetupPayload,
  VaultShareNodeSnapshot,
  VaultSharePreparationPlan,
  VaultShareRecipient,
  VaultUnlockMaterial,
} from "@/features/vault/protocol";
import {
  fromBase64Url,
  toArrayBuffer,
  toBase64Url,
} from "@/features/vault/protocol";
import { sendWithProgress } from "@/features/vault/send-with-progress";
import {
  rememberEndedShare,
  rememberShareEpoch,
} from "@/features/vault/share-epoch-memory";
import type { VaultShareKeyBindingInput } from "@/features/vault/vault-messages";
import {
  encodeCreateShareLinkPublication,
  encodeCreateSharePublication,
  encodeFolderBatchPublication,
  encodeInlineUploadBatch,
  encodeNodePublication,
  encodePublishEpochPublication,
  encodeShareDirectoryPublication,
  type InlineUploadEntry,
  VAULT_PUBLICATION_CONTENT_TYPE,
} from "@/features/vault/vault-wire";

export type VaultStatus = {
  mode: "migrate" | "required";
  configured: boolean;
  vaultVersion: number | null;
  migration: {
    legacyNodes: number;
    incompleteNodes: number;
    readyForRequired: boolean;
  };
};

export type VaultMigrationNode = {
  nodeId: string;
  parentId: string | null;
  entryType: "file" | "folder";
  name: string;
  mimeType: string | null;
  plaintextBytes: number;
  lastModified: number;
  downloadUrl: string | null;
};

export type VaultMigrationClaim = {
  node: VaultMigrationNode | null;
  migration: VaultStatus["migration"];
};

export type VaultUploadPlan = {
  uploadId: string;
  nodeId: string;
  mode: "none" | "single" | "multipart";
  partSizeBytes: number | null;
  /** Present when init received the single-object ciphertext checksum. */
  contentUrl?: VaultUploadUrl;
};

export type VaultUploadUrl = {
  url: string;
  contentLength: number;
};

export type VaultPartUploadUrl = VaultUploadUrl & {
  partNumber: number;
};

export type VaultPublishResponse = {
  nodeId: string;
  generationNumber: number;
  generationId: string;
  recordVersion: number;
  recordHash: string;
  shareSyncRequired: boolean;
};

export type VaultShareSyncJob = {
  nodeId: string;
  contextCacheKey?: string;
  entryType: "file" | "folder";
  generationNumber: number;
  generationId: string;
  recordVersion: number;
  recordHash: string;
};

export type VaultCompletedPart = {
  partNumber: number;
  etag: string;
  checksumSha256: string;
};

export type VaultSharePayload = {
  shareId: string;
  rootNodeId: string;
  recipientId: string;
  recipientKeyVersion: number;
  wrappers: Uint8Array[];
  envelopes: Array<{
    canonicalCbor: Uint8Array;
    signature: Uint8Array;
  }>;
  ownerEpochKey: { wrapperId: Uint8Array; ciphertext: Uint8Array };
};

export type VaultShareMutation = {
  shareId: string;
  activeEpoch: number;
  recordHash: string;
  limitation: string;
};

export type VaultOwnedShare = {
  shareId: string;
  rootNodeId: string;
  activeEpoch: number;
  pendingEpoch: number | null;
  pendingRevokedRecipientId: string | null;
  status: "active" | "rotating";
  recipients: Array<{
    userId: string;
    username: string;
    keyVersion: number;
  }>;
};

export type VaultOwnedSharePage = {
  shares: VaultOwnedShare[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type VaultEpochRotationPlan = {
  shareId: string;
  pendingEpoch: number;
  fenceSnapshotHash: string;
  nodes: VaultShareNodeSnapshot[];
  retainedRecipients: Array<Omit<VaultShareRecipient, "username">>;
  recordVersion: number;
  previousRecordHash: string;
};

export type FileTreeMutation = "trash" | "restore" | "delete";

type FileTreeMutationResponse = {
  status: "trashed" | "restored" | "deleted";
  fileId: string;
};

export class VaultApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "VaultApiError";
  }
}

const VAULT_RECURSIVE_OPERATION_ATTEMPTS = 4;
const VAULT_RECURSIVE_OPERATION_RETRY_BASE_MS = 250;
const vaultRecursiveOperationSlots = new WeightedSemaphore(1);
const vaultInteractiveOperationSlots = new WeightedSemaphore(1);
// Folder prefetches are opportunistic reads. In the recursive lane they would
// queue one at a time ahead of the trash, restore, delete and share requests
// that share it, so a sweep of the pointer across a few folders delayed the
// action that followed. Two leaves the server's per-user browsing queue room
// for the navigation itself.
const vaultFolderPrefetchSlots = new WeightedSemaphore(2);
// Publishes are admitted by the server's per-user upload-control limit (3 by
// default) and only take the recursive permit for their final transaction, so
// they get their own lane instead of queueing behind tree and share work.
// Two leaves headroom for the upload inits that share that server limit.
const vaultPublishSlots = new WeightedSemaphore(2);
// Every request the server admits through that per-user upload-control limit
// queues here instead of being shed: an inline batch holds its permit for a
// whole batch, so unqueued inits and folder batches would exhaust their
// retries against it.
export const VAULT_UPLOAD_CONTROL_REQUESTS = 3;
const VAULT_UPLOAD_CONTROL_ATTEMPTS = 6;
const VAULT_UPLOAD_UNREACHABLE_DELAYS_MS = [0, 500, 1_500, 4_000];
const vaultUploadControlSlots = new WeightedSemaphore(
  VAULT_UPLOAD_CONTROL_REQUESTS,
);

async function runVaultRecursiveOperation<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  slots: WeightedSemaphore | null = vaultRecursiveOperationSlots,
  uploadControl = false,
): Promise<T> {
  const attempts = uploadControl
    ? VAULT_UPLOAD_CONTROL_ATTEMPTS
    : VAULT_RECURSIVE_OPERATION_ATTEMPTS;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const release = slots ? await slots.acquire(1, signal) : null;
    let releaseControl: (() => void) | null = null;
    try {
      // Always the innermost lane, so the lanes cannot wait on one another.
      releaseControl = uploadControl
        ? await vaultUploadControlSlots.acquire(1, signal)
        : null;
      return await operation();
    } catch (error) {
      lastError = error;
      if (
        signal?.aborted ||
        !(error instanceof VaultApiError) ||
        ![429, 503].includes(error.status) ||
        attempt + 1 >= attempts
      ) {
        throw error;
      }
    } finally {
      // A capacity backoff must not hold the lane other operations wait on.
      releaseControl?.();
      release?.();
    }
    await waitForVaultCapacity(
      vaultCapacityRetryDelay(lastError as VaultApiError, attempt),
      signal,
    );
  }
  throw lastError;
}

function vaultCapacityRetryDelay(error: VaultApiError, attempt: number) {
  const retryAfter = error.retryAfter?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1_000);
    }
    const retryAt = Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) {
      return Math.max(0, retryAt - Date.now());
    }
  }
  return Math.min(
    2_000,
    VAULT_RECURSIVE_OPERATION_RETRY_BASE_MS * 2 ** attempt,
  );
}

function waitForVaultCapacity(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Repeats an upload request that got no answer, so a brief loss of connection
 * does not end the whole upload. Only for requests the API answers the same
 * way when an earlier attempt already went through.
 */
async function repeatWhenUnreachable<T>(
  request: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (const delay of VAULT_UPLOAD_UNREACHABLE_DELAYS_MS) {
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      return await request();
    } catch (error) {
      if (signal?.aborted || error instanceof VaultApiError) throw error;
    }
    if (delay > 0) await waitForVaultCapacity(delay, signal);
  }
  return request();
}

export function getVaultStatus(signal?: AbortSignal): Promise<VaultStatus> {
  return vaultRequest("/api/vault", { signal });
}

export async function mutateFileTree(
  entryId: string,
  mutation: FileTreeMutation,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<FileTreeMutationResponse> {
  const expectedStatus =
    mutation === "trash"
      ? "trashed"
      : mutation === "restore"
        ? "restored"
        : "deleted";
  const payload = await runVaultRecursiveOperation(async () => {
    const response = await fetch(
      `/api/files/${encodeURIComponent(entryId)}/${mutation}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf_token: csrfToken }),
        signal,
      },
    );
    if (!response.ok)
      throw new VaultApiError(
        (await response.text()) || "The file operation failed.",
        response.status,
        response.headers.get("retry-after"),
      );
    return (await response.json()) as {
      status?: string;
      fileId?: string;
      jobId?: string;
    };
  }, signal);
  if (payload.fileId !== entryId)
    throw new Error("The file operation returned an invalid response.");
  if (payload.status === expectedStatus)
    return { status: expectedStatus, fileId: entryId };
  if (
    payload.status !== "queued" ||
    !payload.jobId ||
    !/^[0-9]+$/.test(payload.jobId)
  ) {
    throw new Error("The file operation returned an invalid response.");
  }
  // Cancellation stops observing. The server keeps the durable job and its fence.
  // Polling never replays the original mutation, including after a transient outage.
  let delay = 500;
  for (;;) {
    await waitForVaultCapacity(delay, signal);
    let response: Response;
    try {
      response = await fetch(`/api/files/operations/${payload.jobId}`, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      )
        throw error;
      delay = Math.min(5000, delay * 2);
      continue;
    }
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        delay = Math.min(5000, delay * 2);
        continue;
      }
      throw new VaultApiError(
        (await response.text()) || "Unable to check the file operation.",
        response.status,
        response.headers.get("retry-after"),
      );
    }
    const progress = (await response.json()) as {
      status?: string;
      fileId?: string;
      action?: string;
    };
    if (
      progress.fileId !== entryId ||
      progress.action !== mutation ||
      !["pending", "running", "complete"].includes(progress.status ?? "")
    ) {
      throw new Error(
        "The file operation returned an invalid progress response.",
      );
    }
    if (progress.status === "complete")
      return { status: expectedStatus, fileId: entryId };
    delay = Math.min(3000, Math.round(delay * 1.25));
  }
}

const FILE_TREE_BATCH_LIMIT = 256;

export type FileTreeBatchResult = {
  completed: string[];
  missing: string[];
  deferred: string[];
};

/**
 * Applies one mutation to a multi-selection with one request per 256 ids.
 * Deferred ids need a durable job or a precise per-item error, so callers
 * finish them through `mutateFileTree`. A chunk that fails, including against
 * an API without the batch route, is deferred to that per-item path as well.
 */
export async function mutateFileTrees(
  entryIds: readonly string[],
  mutation: FileTreeMutation,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<FileTreeBatchResult> {
  const result: FileTreeBatchResult = {
    completed: [],
    missing: [],
    deferred: [],
  };
  for (let start = 0; start < entryIds.length; start += FILE_TREE_BATCH_LIMIT) {
    const ids = entryIds.slice(start, start + FILE_TREE_BATCH_LIMIT);
    try {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const payload = await runVaultRecursiveOperation(async () => {
        const response = await fetch("/api/files/operations", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "X-CSRF-Token": csrfToken,
          },
          body: JSON.stringify({ action: mutation, ids }),
          signal,
        });
        if (!response.ok)
          throw new VaultApiError(
            (await response.text()) || "The file operation failed.",
            response.status,
            response.headers.get("retry-after"),
          );
        return (await response.json()) as Partial<FileTreeBatchResult>;
      }, signal);
      const chunk = validFileTreeBatch(payload, ids);
      if (!chunk)
        throw new Error("The file operation returned an invalid response.");
      result.completed.push(...chunk.completed);
      result.missing.push(...chunk.missing);
      result.deferred.push(...chunk.deferred);
    } catch (error) {
      if (signal?.aborted) throw error;
      result.deferred.push(...ids);
    }
  }
  return result;
}

function validFileTreeBatch(
  payload: Partial<FileTreeBatchResult>,
  ids: readonly string[],
): FileTreeBatchResult | null {
  const lists = [payload.completed, payload.missing, payload.deferred];
  if (!lists.every((list) => Array.isArray(list))) return null;
  const returned = lists.flat();
  const requested = new Set(ids);
  if (
    returned.length !== requested.size ||
    new Set(returned).size !== returned.length ||
    !returned.every((id) => typeof id === "string" && requested.has(id))
  ) {
    return null;
  }
  return payload as FileTreeBatchResult;
}

export function getUnlockMaterial(
  signal?: AbortSignal,
): Promise<VaultUnlockMaterial> {
  return vaultRequest("/api/vault/unlock-material", { signal });
}

export async function getVaultAccountState(
  manifest: VaultAccountStateManifest,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch("/api/vault/account-state", {
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    throw new VaultApiError(
      (await response.text()) || "The vault account state is unavailable.",
      response.status,
    );
  }
  if (
    response.headers.get("x-vault-account-state-record-id") !==
      manifest.recordId ||
    Number(response.headers.get("x-vault-account-state-version")) !==
      manifest.version
  ) {
    throw new Error("The vault account-state revision changed.");
  }
  const ciphertext = new Uint8Array(await response.arrayBuffer());
  if (ciphertext.length !== manifest.ciphertextBytes) {
    throw new Error("The vault account-state length changed.");
  }
  return ciphertext;
}

/**
 * Creates the vault. The API refuses that for a session that cannot prove the
 * account password.
 */
export function setupVault(
  csrfToken: string,
  payload: VaultSetupPayload,
  proof?: PasswordProof,
  signal?: AbortSignal,
): Promise<{ vaultVersion: number }> {
  return vaultMutation(
    "/api/vault/setup",
    csrfToken,
    {
      ...payload,
      currentCredential: proof?.credential,
      currentPasswordCredential: proof?.passwordCredential,
    },
    signal,
  );
}

export function rewrapVault(
  csrfToken: string,
  payload: VaultRewrapPayload,
  signal?: AbortSignal,
): Promise<{ vaultVersion: number }> {
  return vaultMutation("/api/vault/rewrap", csrfToken, payload, signal);
}

export function rewrapVaultPassword(
  csrfToken: string,
  payload: VaultPasswordRewrapPayload,
  signal?: AbortSignal,
): Promise<{ vaultVersion: number }> {
  return vaultMutation(
    "/api/vault/rewrap-password",
    csrfToken,
    payload,
    signal,
  );
}

function runVaultUploadControl<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  slots: WeightedSemaphore | null = null,
): Promise<T> {
  return runVaultRecursiveOperation(operation, signal, slots, true);
}

export function initVaultUpload(
  csrfToken: string,
  payload: {
    nodeId: string;
    parentId: string | null;
    entryType: "file" | "folder";
    generationNumber: number;
    generationId: string;
    ciphertextLength: number;
    chunkCount: number;
    migration?: boolean;
    checksumSha256?: string;
  },
  signal?: AbortSignal,
): Promise<VaultUploadPlan> {
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () => vaultMutation("/api/vault/uploads", csrfToken, payload, signal),
        signal,
      ),
    signal,
  );
}

export function claimVaultMigration(
  csrfToken: string,
  signal?: AbortSignal,
): Promise<VaultMigrationClaim> {
  return vaultMutation("/api/vault/migrations/claim", csrfToken, {}, signal);
}

export function getVaultContentUrl(
  csrfToken: string,
  uploadId: string,
  checksumSha256: string,
  signal?: AbortSignal,
): Promise<VaultUploadUrl> {
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultMutation(
            `/api/vault/uploads/${encodeURIComponent(uploadId)}/content-url`,
            csrfToken,
            { checksumSha256 },
            signal,
          ),
        signal,
      ),
    signal,
  );
}

export function getVaultPartUrl(
  csrfToken: string,
  uploadId: string,
  partNumber: number,
  checksumSha256: string,
  signal?: AbortSignal,
): Promise<VaultUploadUrl> {
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultMutation(
            `/api/vault/uploads/${encodeURIComponent(uploadId)}/parts/${partNumber}`,
            csrfToken,
            { checksumSha256 },
            signal,
          ),
        signal,
      ),
    signal,
  );
}

export function getVaultPartUrls(
  csrfToken: string,
  uploadId: string,
  parts: Array<{ partNumber: number; checksumSha256: string }>,
  signal?: AbortSignal,
): Promise<{ parts: VaultPartUploadUrl[] }> {
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultMutation(
            `/api/vault/uploads/${encodeURIComponent(uploadId)}/parts`,
            csrfToken,
            { parts },
            signal,
          ),
        signal,
      ),
    signal,
  );
}

export function publishVaultUpload(
  csrfToken: string,
  uploadId: string,
  parts: VaultCompletedPart[],
  record: VaultNodeRecord,
  signal?: AbortSignal,
): Promise<VaultPublishResponse> {
  const payload = encodeNodePublication(parts, record);
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultBinaryMutation(
            `/api/vault/uploads/${encodeURIComponent(uploadId)}/publish`,
            csrfToken,
            payload,
            signal,
          ),
        signal,
      ),
    signal,
    vaultPublishSlots,
  );
}

/**
 * Publishes a node's next record for its current generation, such as a
 * rename. The server accepts it only on top of the head it was built from.
 */
export function publishVaultRecord(
  csrfToken: string,
  nodeId: string,
  record: VaultNodeRecord,
  signal?: AbortSignal,
): Promise<VaultPublishResponse> {
  const payload = encodeNodePublication([], record);
  return runVaultUploadControl(
    () =>
      vaultBinaryMutation(
        `/api/vault/nodes/${encodeURIComponent(nodeId)}/records`,
        csrfToken,
        payload,
        signal,
      ),
    signal,
    vaultPublishSlots,
  );
}

/**
 * Publishes a node's next record under the parent its owner wrapper names,
 * moving the node there. The server accepts it only on top of the head it
 * was built from.
 */
export function publishVaultMove(
  csrfToken: string,
  nodeId: string,
  record: VaultNodeRecord,
  signal?: AbortSignal,
): Promise<VaultPublishResponse> {
  const payload = encodeNodePublication([], record);
  return runVaultUploadControl(
    () =>
      vaultBinaryMutation(
        `/api/vault/nodes/${encodeURIComponent(nodeId)}/move`,
        csrfToken,
        payload,
        signal,
      ),
    signal,
    vaultPublishSlots,
  );
}

export type VaultInlineUploadResult =
  | { published: VaultPublishResponse; failed?: undefined }
  | { published?: undefined; failed: { status: number; message: string } };

/**
 * Publishes small encrypted files with their ciphertext in one request. Each
 * file succeeds or fails on its own; repeating a batch returns the records an
 * earlier attempt already published.
 */
export function publishVaultInlineUploads(
  csrfToken: string,
  uploads: InlineUploadEntry[],
  signal?: AbortSignal,
  onSent?: (sentBytes: number) => void,
): Promise<{ results: VaultInlineUploadResult[] }> {
  const payload = encodeInlineUploadBatch(uploads);
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultBinaryMutation(
            "/api/vault/uploads/inline",
            csrfToken,
            payload,
            signal,
            onSent,
          ),
        signal,
      ),
    signal,
  );
}

export async function publishVaultFoldersBatch(
  csrfToken: string,
  records: VaultNodeRecord[],
  signal?: AbortSignal,
): Promise<{ folders: VaultPublishResponse[] }> {
  const payload = encodeFolderBatchPublication(records);
  return runVaultUploadControl(
    () =>
      repeatWhenUnreachable(
        () =>
          vaultBinaryMutation(
            "/api/vault/folders/batch",
            csrfToken,
            payload,
            signal,
          ),
        signal,
      ),
    signal,
    vaultRecursiveOperationSlots,
  );
}

export function getShareSyncJobs(signal?: AbortSignal): Promise<{
  jobs: VaultShareSyncJob[];
  /** Whether owner keys from before they named the shared item remain. */
  unboundShareKeys?: boolean;
}> {
  return vaultRequest("/api/vault/share-sync-jobs", { signal });
}

/** An earlier owner key with the evidence for which item it was made. */
export type VaultUnboundShareKey = VaultShareKeyBindingInput;

/** The unbound owner keys after `after`, in order of their share ID. */
export function getUnboundShareKeys(
  after: string | null,
  signal?: AbortSignal,
): Promise<{ shareKeys: VaultUnboundShareKey[]; hasMore: boolean }> {
  const search = after ? `?${new URLSearchParams({ after })}` : "";
  return vaultRequest(`/api/vault/share-keys/unbound${search}`, { signal });
}

/** Replaces an unbound owner key with the one that names the shared item. */
export async function publishBoundShareKey(
  csrfToken: string,
  previous: VaultUnboundShareKey,
  ownerKey: { wrapperId: Uint8Array; ciphertext: Uint8Array },
  signal?: AbortSignal,
): Promise<void> {
  await vaultMutation(
    `/api/vault/share-keys/${encodeURIComponent(previous.shareId)}/bind`,
    csrfToken,
    {
      epoch: previous.epoch,
      previousWrapperId: previous.wrapperId,
      wrapperId: toBase64Url(ownerKey.wrapperId),
      ciphertext: toBase64Url(ownerKey.ciphertext),
    },
    signal,
  );
}

export async function publishShareDirectory(
  csrfToken: string,
  job: VaultShareSyncJob,
  payload: {
    directoryCbor: Uint8Array;
    directorySignature: Uint8Array;
    wrappers: Uint8Array[];
  } | null,
  signal?: AbortSignal,
): Promise<void> {
  const publication = encodeShareDirectoryPublication(payload);
  await runVaultUploadControl(
    () =>
      vaultBinaryMutation(
        `/api/vault/share-sync-jobs/${encodeURIComponent(job.nodeId)}`,
        csrfToken,
        publication,
        signal,
      ),
    signal,
    vaultRecursiveOperationSlots,
  );
}

export async function abortVaultUpload(
  csrfToken: string,
  uploadId: string,
): Promise<void> {
  await vaultRequest(
    `/api/vault/uploads/${encodeURIComponent(uploadId)}`,
    {
      method: "DELETE",
      headers: { "X-CSRF-Token": csrfToken },
    },
    true,
  );
}

export function getVaultDownloadPlan(
  nodeId: string,
  signal?: AbortSignal,
): Promise<VaultDownloadPlan> {
  // Download plans take no server admission permit, so previews and downloads
  // never wait behind uploads or tree work; capacity responses still back off.
  return runVaultRecursiveOperation(
    () =>
      vaultRequest(
        `/api/vault/nodes/${encodeURIComponent(nodeId)}/download-plan`,
        { signal },
      ),
    signal,
    null,
  );
}

/** Nodes per batched download-plan request, as the server accepts. */
export const MAX_VAULT_DOWNLOAD_PLAN_BATCH = 100;

type VaultDownloadPlanResult = {
  nodeId: string;
  status: number;
  plan?: VaultDownloadPlan;
  error?: string;
};

/**
 * Download plans for several nodes in one request, in the order requested.
 * Each node gets its plan or the error the single route would have answered,
 * so one inaccessible node fails only its own entry. A plan too large for the
 * batch response is fetched on its own.
 */
export async function getVaultDownloadPlans(
  csrfToken: string,
  nodeIds: readonly string[],
  signal?: AbortSignal,
): Promise<Array<VaultDownloadPlan | VaultApiError>> {
  if (nodeIds.length === 0) return [];
  if (nodeIds.length > MAX_VAULT_DOWNLOAD_PLAN_BATCH) {
    throw new Error("Too many download plans were requested at once.");
  }
  // Like single plans, batches take no client admission lane.
  const { results } = await runVaultRecursiveOperation(
    () =>
      vaultMutation<{ results: VaultDownloadPlanResult[] }>(
        "/api/vault/nodes/download-plans",
        csrfToken,
        { nodeIds },
        signal,
      ),
    signal,
    null,
  );
  if (
    !Array.isArray(results) ||
    results.length !== nodeIds.length ||
    results.some(
      (result, index) =>
        result.nodeId !== nodeIds[index] ||
        (result.status === 200 && result.plan?.nodeId !== nodeIds[index]),
    )
  ) {
    throw new Error("The download plan batch does not match the request.");
  }
  return Promise.all(
    results.map(async (result) => {
      if (result.status === 200 && result.plan) return result.plan;
      if (result.status === 413) {
        try {
          return await getVaultDownloadPlan(result.nodeId, signal);
        } catch (error) {
          if (signal?.aborted || !(error instanceof VaultApiError)) throw error;
          return error;
        }
      }
      return new VaultApiError(
        result.error || `Vault request failed with status ${result.status}.`,
        result.status,
      );
    }),
  );
}

export function getVaultMetadataPlans(
  csrfToken: string,
  nodeIds: readonly string[],
  continuation?: number,
  signal?: AbortSignal,
  purpose?: "sharePreparation",
  snapshot?: string,
): Promise<{
  plans: VaultMetadataPlan[];
  /** Requested nodes without a plan; the others are not affected by them. */
  unavailable?: Array<{ nodeId: string; status: number }>;
  continuation?: number;
  snapshot?: string;
}> {
  return runVaultRecursiveOperation(
    () =>
      vaultMutation(
        "/api/vault/nodes/metadata-plans",
        csrfToken,
        {
          nodeIds,
          ...(continuation === undefined ? {} : { continuation }),
          ...(purpose ? { purpose } : {}),
          ...(snapshot ? { snapshot } : {}),
        },
        signal,
      ),
    signal,
    purpose ? vaultRecursiveOperationSlots : vaultInteractiveOperationSlots,
  );
}

export async function getVaultSharePreparationPlans(
  csrfToken: string,
  nodes: readonly VaultShareNodeSnapshot[],
  signal?: AbortSignal,
): Promise<VaultSharePreparationPlan[]> {
  const plans = new Map<string, VaultMetadataPlan>();
  for (let offset = 0; offset < nodes.length; offset += 100) {
    const page = nodes.slice(offset, offset + 100);
    let continuation: number | undefined;
    let snapshot: string | undefined;
    do {
      const response = await getVaultMetadataPlans(
        csrfToken,
        page.map((node) => node.nodeId),
        continuation,
        signal,
        "sharePreparation",
        snapshot,
      );
      for (const plan of response.plans) plans.set(plan.nodeId, plan);
      if (
        response.continuation !== undefined &&
        (!Number.isSafeInteger(response.continuation) ||
          response.continuation <= (continuation ?? -1))
      ) {
        throw new Error("The metadata plan continuation is invalid.");
      }
      if (snapshot && response.snapshot !== snapshot) {
        throw new Error("The metadata snapshot changed. Refresh and retry.");
      }
      snapshot = response.snapshot;
      continuation = response.continuation;
    } while (continuation !== undefined);
  }
  return nodes.map((snapshot) => {
    const metadata = plans.get(snapshot.nodeId);
    if (
      !metadata ||
      metadata.recordVersion !== snapshot.recordVersion ||
      metadata.recordHash !== snapshot.recordHash ||
      metadata.generationId !== snapshot.generationId
    ) {
      throw new Error("The share-preparation metadata snapshot changed.");
    }
    return { snapshot, metadata };
  });
}

export async function getVaultFolderMetadataReferences(
  folderId: string,
  view: "files" | "shared",
  signal?: AbortSignal,
): Promise<{
  references: VaultMetadataReference[];
  plans?: VaultMetadataPlan[];
}> {
  const response = await runVaultRecursiveOperation(
    () =>
      vaultRequest<{ entries?: unknown; metadataPlans?: unknown }>(
        `/api/files?${new URLSearchParams({
          view,
          folder: folderId,
          sort: "name",
          direction: "asc",
          limit: "100",
          includePlans: "true",
        })}`,
        { signal },
      ),
    signal,
    vaultFolderPrefetchSlots,
  );
  if (!Array.isArray(response.entries)) {
    throw new Error("The folder metadata prefetch response is invalid.");
  }
  // The resolver binds each plan to a listed revision and the worker verifies
  // it, so a malformed or missing page only costs a metadata-plans request.
  const plans = Array.isArray(response.metadataPlans)
    ? (response.metadataPlans as VaultMetadataPlan[])
    : undefined;
  const references = response.entries.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const entry = value as Record<string, unknown>;
    if (
      entry.e2eeState !== "encrypted" ||
      typeof entry.id !== "string" ||
      !(typeof entry.parentId === "string" || entry.parentId === null) ||
      typeof entry.vaultRecordVersion !== "number" ||
      typeof entry.vaultRecordHash !== "string" ||
      typeof entry.vaultGenerationId !== "string"
    ) {
      return [];
    }
    return [
      {
        nodeId: entry.id,
        access: view === "shared" ? ("shared" as const) : ("owned" as const),
        parentId: entry.parentId,
        recordVersion: entry.vaultRecordVersion,
        recordHash: entry.vaultRecordHash,
        generationId: entry.vaultGenerationId,
      },
    ];
  });
  return { references, plans };
}

export function getVaultIdentity(
  username: string,
  signal?: AbortSignal,
): Promise<VaultPublicIdentity> {
  return vaultRequest(`/api/vault/identities/${encodeURIComponent(username)}`, {
    signal,
  });
}

/** Records that this account confirmed someone's keys, with its signature. */
export async function trustVaultIdentity(
  csrfToken: string,
  identity: Pick<
    VaultShareRecipient,
    "userId" | "keyVersion" | "fingerprintSha256"
  >,
  acceptanceSignature: string,
  signal?: AbortSignal,
): Promise<void> {
  await vaultMutation(
    `/api/vault/identities/${encodeURIComponent(identity.userId)}/trust`,
    csrfToken,
    {
      keyVersion: identity.keyVersion,
      fingerprintSha256: identity.fingerprintSha256,
      acceptanceSignature,
    },
    signal,
  );
}

export function getVaultSharePlan(
  nodeId: string,
  signal?: AbortSignal,
): Promise<{ nodes: VaultShareNodeSnapshot[] }> {
  return runVaultRecursiveOperation(
    () =>
      vaultRequest(
        `/api/vault/nodes/${encodeURIComponent(nodeId)}/share-plan`,
        { signal },
      ),
    signal,
  );
}

export function getActiveShareContexts(
  nodeId: string,
  signal?: AbortSignal,
): Promise<VaultActiveShareContext[]> {
  return runVaultRecursiveOperation(
    () =>
      vaultRequest(
        `/api/vault/nodes/${encodeURIComponent(nodeId)}/share-contexts`,
        { signal },
      ),
    signal,
  );
}

export function createVaultShare(
  csrfToken: string,
  payload: VaultSharePayload,
  signal?: AbortSignal,
): Promise<VaultShareMutation> {
  const publication = encodeCreateSharePublication(payload);
  return runVaultRecursiveOperation(
    () =>
      vaultBinaryMutation("/api/vault/shares", csrfToken, publication, signal),
    signal,
  );
}

export type VaultShareLinkScope = "public" | "account";

export type VaultShareLinkSummary = {
  shareId: string;
  rootNodeId: string;
  accessScope: VaultShareLinkScope;
  expiresAt: string | null;
  createdAt: string;
  status: "active" | "expired";
};

/**
 * A link as listed for its owner, with the owner's copy of its key. An expired
 * link has none: its keys are deleted, and it cannot be extended any more.
 */
export type VaultOwnedShareLink = VaultShareLinkSummary & {
  epoch: number;
  ownerEpochKey: { wrapperId: string; ciphertext: string } | null;
};

export function createVaultShareLink(
  csrfToken: string,
  payload: {
    shareId: string;
    rootNodeId: string;
    accessHash: Uint8Array;
    accessScope: VaultShareLinkScope;
    expiresAt: number | null;
    wrappers: Uint8Array[];
    ownerEpochKey: { wrapperId: Uint8Array; ciphertext: Uint8Array };
  },
  signal?: AbortSignal,
): Promise<VaultShareLinkSummary> {
  const publication = encodeCreateShareLinkPublication(payload);
  return runVaultRecursiveOperation(
    () =>
      vaultBinaryMutation(
        "/api/vault/share-links",
        csrfToken,
        publication,
        signal,
      ),
    signal,
  );
}

export async function getOwnedVaultShareLinks(
  rootNodeId: string,
  signal?: AbortSignal,
): Promise<VaultOwnedShareLink[]> {
  const page = await vaultRequest<{ links: VaultOwnedShareLink[] }>(
    `/api/vault/share-links?${new URLSearchParams({ rootNodeId })}`,
    { signal },
  );
  return page.links;
}

export function updateVaultShareLink(
  csrfToken: string,
  shareId: string,
  payload: { accessScope: VaultShareLinkScope; expiresAt: string | null },
): Promise<VaultShareLinkSummary> {
  return vaultMutation(
    `/api/vault/share-links/${encodeURIComponent(shareId)}`,
    csrfToken,
    payload,
  );
}

export async function revokeVaultShareLink(
  csrfToken: string,
  shareId: string,
): Promise<void> {
  await vaultRequest(
    `/api/vault/share-links/${encodeURIComponent(shareId)}`,
    { method: "DELETE", headers: { "X-CSRF-Token": csrfToken } },
    true,
  );
  rememberEndedShare(shareId);
}

export function getOwnedVaultShares(
  rootNodeId: string,
  cursor?: string,
  signal?: AbortSignal,
): Promise<VaultOwnedSharePage> {
  return vaultRequest(
    `/api/vault/shares?${new URLSearchParams({
      rootNodeId,
      ...(cursor ? { cursor } : {}),
    })}`,
    { signal },
  );
}

export function beginVaultEpochRotation(
  csrfToken: string,
  shareId: string,
  revokedRecipientId: string,
  signal?: AbortSignal,
): Promise<VaultEpochRotationPlan> {
  return runVaultRecursiveOperation(
    () =>
      vaultMutation(
        `/api/vault/shares/${encodeURIComponent(shareId)}/epochs`,
        csrfToken,
        { revokedRecipientId },
        signal,
      ),
    signal,
  );
}

export function getPendingVaultEpochRotation(
  shareId: string,
  signal?: AbortSignal,
): Promise<VaultEpochRotationPlan> {
  return runVaultRecursiveOperation(
    () =>
      vaultRequest(
        `/api/vault/shares/${encodeURIComponent(shareId)}/epochs/pending`,
        { signal },
      ),
    signal,
  );
}

export async function publishVaultEpochRotation(
  csrfToken: string,
  shareId: string,
  epoch: number,
  payload: {
    fenceSnapshotHash: string;
    wrappers: Uint8Array[];
    envelopes: Array<{
      canonicalCbor: Uint8Array;
      signature: Uint8Array;
    }>;
    ownerEpochKey: { wrapperId: Uint8Array; ciphertext: Uint8Array };
  },
  signal?: AbortSignal,
): Promise<VaultShareMutation> {
  const publication = encodePublishEpochPublication({
    ...payload,
    fenceSnapshotHash: fromBase64Url(payload.fenceSnapshotHash),
  });
  const published = await runVaultRecursiveOperation(
    () =>
      vaultBinaryMutation<VaultShareMutation>(
        `/api/vault/shares/${encodeURIComponent(shareId)}/epochs/${epoch}/publish`,
        csrfToken,
        publication,
        signal,
      ),
    signal,
  );
  rememberShareEpoch(shareId, epoch);
  return published;
}

export async function abortVaultEpochRotation(
  csrfToken: string,
  shareId: string,
  epoch: number,
): Promise<void> {
  await vaultMutation(
    `/api/vault/shares/${encodeURIComponent(shareId)}/epochs/${epoch}/abort`,
    csrfToken,
    {},
  );
}

async function vaultMutation<T>(
  url: string,
  csrfToken: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return vaultRequest(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(payload),
    signal,
  });
}

async function vaultBinaryMutation<T>(
  url: string,
  csrfToken: string,
  payload: Uint8Array,
  signal?: AbortSignal,
  onSent?: (sentBytes: number) => void,
): Promise<T> {
  const headers = {
    "Content-Type": VAULT_PUBLICATION_CONTENT_TYPE,
    "X-CSRF-Token": csrfToken,
  };
  const body = toArrayBuffer(payload);
  // Only XMLHttpRequest reports how much of a request body has left.
  return onSent && typeof XMLHttpRequest !== "undefined"
    ? readVaultResponse(
        await sendWithProgress({ url, headers, body, signal, onSent }),
      )
    : vaultRequest(url, { method: "POST", headers, body, signal });
}

async function vaultRequest<T>(
  url: string,
  init: RequestInit,
  allowEmpty = false,
): Promise<T> {
  const response = await fetch(url, {
    cache: "no-store",
    credentials: "same-origin",
    ...init,
  });
  return readVaultResponse(response, allowEmpty);
}

async function readVaultResponse<T>(
  response: Response,
  allowEmpty = false,
): Promise<T> {
  if (!response.ok) {
    const message = (await response.text()).trim();
    throw new VaultApiError(
      message || `Vault request failed with status ${response.status}.`,
      response.status,
      response.headers.get("Retry-After"),
    );
  }
  if (allowEmpty || response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}
