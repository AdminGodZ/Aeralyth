import {
  type PasswordProof,
  provePassword,
} from "@/features/auth/account-credentials";
import {
  type AccountLoginResult,
  getAccountAuthInfo,
  INVALID_CREDENTIALS_MESSAGE,
  loginAccount,
} from "@/features/auth/auth-api";
import { needsFirstPassword } from "@/features/auth/first-password";
import { WeightedSemaphore } from "@/features/vault/bounded-async";
import { BoundedLruCache } from "@/features/vault/bounded-lru-cache";
import {
  assertPlanAccess,
  planAccess,
  toBase64Url,
  type VaultAccess,
  type VaultDownloadPlan,
  type VaultManifest,
  type VaultMetadataPlan,
  type VaultMetadataReference,
} from "@/features/vault/protocol";
import {
  getUnlockMaterial,
  getVaultDownloadPlan,
  getVaultDownloadPlans,
  getVaultMetadataPlans,
  MAX_VAULT_DOWNLOAD_PLAN_BATCH,
  VaultApiError,
} from "@/features/vault/vault-api";
import {
  VaultCryptoClient,
  VaultWorkerError,
  type VaultWorkerPort,
} from "@/features/vault/vault-client";
import { VaultMetadataResolver } from "@/features/vault/vault-metadata-resolver";
import type { CurrentUser, FileEntry, FolderBreadcrumb } from "@/lib/api";
import { postForm } from "@/mcp/api-calls";
import {
  CallScope,
  type FolderPage,
  FolderReading,
  MAX_FOLDER_ENTRIES,
} from "@/mcp/call-scope";
import { ContentCache } from "@/mcp/content-cache";
import type { PasswordStore } from "@/mcp/password-store";
import { printable, printableMessage, printableName } from "@/mcp/printable";

/** A file or folder as the tools present it, with its decrypted name. */
export type VaultEntry = {
  id: string;
  name: string;
  type: "file" | "folder";
  parentId: string | null;
  /** Plaintext bytes for files; null for folders. */
  size: number | null;
  mimeType: string | null;
  createdAt: string;
  updatedAt: string;
  state: "active" | "trashed";
  trashedAt: string | null;
  favorite: boolean;
  shared: boolean;
  hasActiveShareLink: boolean;
  owner: string | null;
  encrypted: boolean;
  /** Set when the name could not be decrypted. */
  unreadable?: string;
  /** The listing's identity for this revision, used to resolve replacements. */
  record: {
    version: number;
    hash: string;
    generationId: string;
    /** Known when the listing delivered this record's plan along with it. */
    generationNumber?: number;
  } | null;
};

export type FolderListing = {
  folderId: string | null;
  /** As printed; "/" for the root, null when this is not a folder view. */
  path: string | null;
  entries: VaultEntry[];
  truncated: boolean;
};

export type ListView = "files" | "shared" | "trash" | "recent" | "favorites";

export type SessionConfig = {
  /** The Aeralyth origin, used to build share and invitation links. */
  origin: string;
  username: string;
  password(): Promise<string>;
  /** Knows what a password change that was interrupted left behind. */
  passwordStore?: Pick<PasswordStore, "previous" | "settle">;
  startWorker(): VaultWorkerPort;
  log(message: string): void;
};

type SignedIn = {
  client: VaultCryptoClient;
  csrfToken: string;
  username: string;
  user: CurrentUser;
  signedInAt: number;
};

/** The session as one tool call uses it. */
export type Connection = SignedIn & {
  /** What this call has already read from the server. */
  scope: CallScope;
};

/** Where a name was last seen: which id to ask for early, never an answer. */
export type EntryHint = { id: string; type: "file" | "folder" };

type FilesPage = {
  entries: FileEntry[];
  currentFolderId: string | null;
  breadcrumbs: FolderBreadcrumb[];
  nextCursor: string | null;
  hasMore: boolean;
  metadataPlans?: VaultMetadataPlan[];
};

const PAGE_SIZE = 100;
const DEFAULT_MAX_ENTRIES = 2_000;
// A session lasts 24 hours, so that one a killed process could not end is soon
// gone. It is renewed in the background, also under calls that take longer.
const SESSION_RENEW_MS = 22 * 60 * 60 * 1000;
const SESSION_RENEW_RETRY_MS = 10 * 60 * 1000;
const SESSION_USE_MS = 23.5 * 60 * 60 * 1000;
/** Ending the process never waits longer for a server that does not answer. */
const SIGN_OUT_MS = 1_500;
const API_RETRY_ATTEMPTS = 4;
// The API admits sixteen listings per account and works on two at a time. This
// leaves room for the browser.
const LISTING_REQUESTS = 6;
const REMEMBERED_NAMES = 20_000;
const REMEMBERED_PAGED_FOLDERS = 200;
// The server gives one answer to a wrong password and to an account whose
// older sign-in only a browser still offers, so this has to help with both.
const SIGN_IN_REFUSED =
  "The username or password was not accepted. Check AERALYTH_USERNAME and the password this server is given. If both are right, the account may still use the older sign-in: sign in once in a browser, use the older sign-in offered there, then try again.";

export class AeralythSession {
  private readonly resolver = new VaultMetadataResolver();
  private readonly nodeOpenFlights = new Map<string, Promise<VaultManifest>>();
  private readonly listingRequests = new WeightedSemaphore(LISTING_REQUESTS);
  /** Listings under way for calls that only read. */
  private readonly sharedReadings = new Map<
    string | null,
    { reading: FolderReading; changes: number }
  >();
  /** Verified manifests by record, so an unchanged name is decrypted once. */
  private readonly manifests = new BoundedLruCache<
    string,
    { manifest: VaultManifest; generationId: string }
  >(REMEMBERED_NAMES);
  private readonly hints = new BoundedLruCache<string, EntryHint>(
    REMEMBERED_NAMES,
  );
  private readonly pageCursors = new BoundedLruCache<string, string[]>(
    REMEMBERED_PAGED_FOLDERS,
  );
  /** Who shared an item, as listings of shared items said. */
  private readonly owners = new BoundedLruCache<string, string>(
    REMEMBERED_NAMES,
  );
  readonly contents = new ContentCache();
  /** Counts what this process sent that may have changed the vault. */
  private changes = 0;
  private client: VaultCryptoClient | null = null;
  private connection: SignedIn | null = null;
  private connecting: Promise<SignedIn> | null = null;
  private unlocked = false;
  private sessionExpired = false;
  private passwordOverride: string | null = null;
  /** What the last sign-in sent. It also renews the session. */
  private proof: PasswordProof | null = null;
  private renewal: ReturnType<typeof setTimeout> | null = null;
  /** Sign-ins the server has not answered yet. */
  private readonly signingIn = new Set<Promise<unknown>>();
  private closed = false;
  private fingerprint: string | null = null;

  constructor(private readonly config: SessionConfig) {}

  get origin(): string {
    return this.config.origin;
  }

  /**
   * This account's identity key fingerprint, from the unlock material the
   * vault worker checked against the keys it unlocked.
   */
  get identityFingerprint(): string | null {
    return this.fingerprint;
  }

  /** The password the session signs in with, as the configuration gives it. */
  async password(): Promise<string> {
    return this.passwordOverride ?? (await this.config.password());
  }

  /**
   * Signs in with a new password from now on, as after a password change
   * that ended every session. The vault key itself is unchanged.
   */
  adoptPassword(password: string): void {
    this.passwordOverride = password;
    this.signInAgain();
  }

  /** Has the next call sign in with the password, not with this session. */
  signInAgain(): void {
    this.proof = null;
    this.connection = null;
  }

  /**
   * Whether the account accepts a password's proof, after a password change whose
   * answer was lost. If so, the session is a new one that signed in with it.
   */
  async accepts(proof: PasswordProof): Promise<boolean> {
    const current = this.connection;
    if (!current) throw new Error("The vault is not open.");
    return (await this.signIn(current.client, proof)) !== null;
  }

  /** Called by the API fetch for every response; a 401 ends the session. */
  noteApiResponse(status: number, path: string): void {
    if (status === 401 && !path.startsWith("/api/auth/")) {
      this.sessionExpired = true;
    }
  }

  /** Called around every API request that may change the vault. */
  noteApiChange(): void {
    this.changes += 1;
  }

  /** Signs in and unlocks the vault once; later calls reuse the session. */
  async connect(): Promise<SignedIn> {
    const current = this.connection;
    if (
      current &&
      this.unlocked &&
      !this.sessionExpired &&
      Date.now() - current.signedInAt < SESSION_USE_MS
    ) {
      return current;
    }
    this.connecting ??= this.establish().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /**
   * Runs one operation against a ready session. Reads are repeated once when
   * the API session ran out underneath them; writes report it instead, since
   * part of the write may already have landed. A repeatable operation that
   * still changes something says so with `readOnly: false`.
   */
  async run<T>(
    operation: (connection: Connection) => Promise<T>,
    {
      repeatable,
      readOnly = repeatable,
    }: { repeatable: boolean; readOnly?: boolean },
  ): Promise<T> {
    const attempt = (signedIn: SignedIn) =>
      operation({ ...signedIn, scope: new CallScope(readOnly) });
    const signedIn = await this.connect();
    try {
      return await attempt(signedIn);
    } catch (failure) {
      const expired =
        failure instanceof VaultApiError && failure.status === 401;
      if (!expired && !this.sessionExpired) throw failure;
      this.sessionExpired = true;
      if (!repeatable) {
        throw new Error(
          "The Aeralyth session expired during this change, so it may be incomplete. Check the folder, then retry what is missing.",
        );
      }
      return attempt(await this.connect());
    }
  }

  /** Signs out, if the server answers soon, and forgets the vault. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.renewal) clearTimeout(this.renewal);
    const signal = AbortSignal.timeout(SIGN_OUT_MS);
    const timeout = new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([this.signOut(signal), timeout]).catch(() => undefined);
    const client = this.client;
    this.client = null;
    this.connection = null;
    this.unlocked = false;
    this.forgetMetadata();
    await client?.close().catch(() => undefined);
  }

  /** Ends this process's own session; others of the account go on. */
  private async signOut(signal: AbortSignal): Promise<void> {
    // A sign-in that is under way would leave a session behind as well.
    await Promise.allSettled(this.signingIn);
    await this.endSession(signal);
  }

  private async endSession(signal: AbortSignal): Promise<void> {
    const { connection } = this;
    if (!connection || this.sessionExpired) return;
    this.sessionExpired = true;
    await postForm("/api/auth/logout", connection.csrfToken, {}, signal);
  }

  private getClient(): VaultCryptoClient {
    if (this.client) return this.client;
    const client = new VaultCryptoClient((failure) => {
      if (this.client !== client) return;
      this.config.log(`The vault worker stopped: ${failure.message}`);
      this.client = null;
      this.connection = null;
      this.unlocked = false;
      this.forgetMetadata();
      this.nodeOpenFlights.clear();
    }, this.config.startWorker);
    this.client = client;
    return client;
  }

  private async establish(): Promise<SignedIn> {
    const client = this.getClient();
    if (this.unlocked && this.proof) {
      const signedIn = await this.signIn(client, this.proof);
      if (signedIn) return signedIn;
      // The password was changed elsewhere, so read it again.
      this.proof = null;
    }
    const username = this.config.username.trim();
    for await (const { password, origin } of this.passwords()) {
      // The password also unlocks the vault, so the server only ever gets the
      // credentials derived from it, whatever sign-in it says the account uses.
      const proof = await provePassword(
        client,
        username,
        password,
        await getAccountAuthInfo(username),
        { keep: !this.unlocked },
      );
      const signedIn = await this.signIn(client, proof);
      if (!signedIn) continue;
      if (!this.unlocked) {
        try {
          await this.unlock(client, password, signedIn);
        } catch (failure) {
          // The next call starts over, and would leave this session behind.
          await this.endSession(AbortSignal.timeout(SIGN_OUT_MS)).catch(
            () => undefined,
          );
          throw failure;
        }
      }
      await this.settlePassword(password, origin);
      return signedIn;
    }
    throw this.signInFailure(SIGN_IN_REFUSED);
  }

  /**
   * The passwords that may be right, the likeliest first: one changed here,
   * the configured one, and the one before a change that was interrupted.
   */
  private async *passwords(): AsyncGenerator<{
    password: string;
    origin: "changed" | "saved" | "previous";
  }> {
    const changed = this.passwordOverride;
    if (changed !== null) yield { password: changed, origin: "changed" };
    const saved = await this.config.password();
    if (saved !== changed) yield { password: saved, origin: "saved" };
    const previous = await this.config.passwordStore?.previous(saved);
    if (previous && previous !== changed) {
      yield { password: previous, origin: "previous" };
    }
  }

  private async settlePassword(
    password: string,
    origin: "changed" | "saved" | "previous",
  ): Promise<void> {
    if (origin === "changed") return;
    this.passwordOverride = origin === "previous" ? password : null;
    try {
      await this.config.passwordStore?.settle(origin, password);
    } catch (failure) {
      this.config.log(messageOf(failure));
    }
  }

  /** Starts a session, or returns null when the password is not accepted. */
  private async signIn(
    client: VaultCryptoClient,
    proof: PasswordProof,
    isStillWanted: () => boolean = () => true,
  ): Promise<SignedIn | null> {
    const signingIn = this.login(proof).then((login) =>
      login && isStillWanted() ? this.startSession(client, proof, login) : null,
    );
    this.signingIn.add(signingIn);
    try {
      return await signingIn;
    } finally {
      this.signingIn.delete(signingIn);
    }
  }

  private async login(
    proof: PasswordProof,
  ): Promise<AccountLoginResult | null> {
    if (this.closed) throw new Error("The server is stopping.");
    try {
      return await loginAccount({
        ...proof,
        username: this.config.username.trim(),
        remember: false,
      });
    } catch (failure) {
      const reason = messageOf(failure);
      if (reason === INVALID_CREDENTIALS_MESSAGE) return null;
      throw this.signInFailure(reason);
    }
  }

  private signInFailure(reason: string): Error {
    return new Error(
      `Signing in to Aeralyth as “${this.config.username.trim()}” failed: ${reason}`,
    );
  }

  private startSession(
    client: VaultCryptoClient,
    proof: PasswordProof,
    login: AccountLoginResult,
  ): SignedIn {
    this.sessionExpired = false;
    this.proof = proof;
    this.connection = {
      client,
      csrfToken: login.csrfToken,
      username: login.user.username,
      user: login.user,
      signedInAt: Date.now(),
    };
    this.renewAfter(SESSION_RENEW_MS);
    return this.connection;
  }

  private renewAfter(milliseconds: number): void {
    if (this.renewal) clearTimeout(this.renewal);
    this.renewal = setTimeout(() => void this.renew(), milliseconds);
    this.renewal.unref();
  }

  /** Replaces the session before it ends, without asking for the password. */
  private async renew(): Promise<void> {
    const { connection, proof } = this;
    if (this.closed || this.sessionExpired || !connection || !proof) {
      return;
    }
    // The password may change while the answer is on its way.
    const isStillWanted = () => !this.sessionExpired && this.proof === proof;
    try {
      const { client } = connection;
      const signedIn = await this.signIn(client, proof, isStillWanted);
      if (!signedIn && isStillWanted()) this.signInAgain();
    } catch (failure) {
      this.config.log(`The session was not renewed: ${messageOf(failure)}`);
      if (!this.closed) this.renewAfter(SESSION_RENEW_RETRY_MS);
    }
  }

  private async unlock(
    client: VaultCryptoClient,
    password: string,
    { user }: SignedIn,
  ): Promise<void> {
    if (!user.vaultConfigured) {
      throw new Error(
        needsFirstPassword(user)
          ? "An administrator set the password of this account. Sign in to Aeralyth in a browser once to choose your own and create the vault, then give this server the new password."
          : "This account has no vault yet. Sign in to Aeralyth in a browser once to create it and save the recovery key, then try again.",
      );
    }
    const material = await getUnlockMaterial();
    try {
      await client.unlock(password, material);
    } catch (failure) {
      if (
        failure instanceof VaultWorkerError &&
        failure.code === "INVALID_PASSWORD"
      ) {
        throw new Error(
          "Signed in, but the vault did not unlock with this password. If the vault still has a separate password, sign in once in the browser to finish moving to one password.",
        );
      }
      throw failure;
    }
    this.unlocked = true;
    this.fingerprint = material.identity.fingerprintSha256;
    this.config.log(
      `Signed in as ${printable(user.username)}; vault unlocked.`,
    );
  }

  /** Opens a node's signed record, unlocking ancestors it is wrapped by. */
  openNode(
    connection: Connection,
    nodeId: string,
    plan?: VaultMetadataPlan,
    signal?: AbortSignal,
    /** Say "shared" only for an item known to belong to someone else. */
    access: VaultAccess = "owned",
  ): Promise<VaultManifest> {
    const key = `${access}:${plan ? `${nodeId}:${plan.recordHash}` : nodeId}`;
    const existing = this.nodeOpenFlights.get(key);
    if (existing) return existing;
    const operation = (async () => {
      const nodePlan = plan ?? (await getVaultDownloadPlan(nodeId, signal));
      assertPlanAccess(nodePlan, access);
      let manifest: VaultManifest;
      try {
        manifest = (await connection.client.openPlan(nodePlan)).manifest;
      } catch (failure) {
        const parentId = requiredParentId(failure);
        if (!parentId) throw failure;
        await this.openNode(connection, parentId, undefined, signal);
        manifest = (await connection.client.openPlan(nodePlan)).manifest;
      }
      this.resolver.remember({
        status: "ready",
        nodeId,
        recordHash: nodePlan.recordHash,
        access: planAccess(nodePlan),
        manifest,
      });
      this.rememberManifest(
        nodeId,
        nodePlan.recordHash,
        planAccess(nodePlan),
        manifest,
      );
      return manifest;
    })();
    this.nodeOpenFlights.set(key, operation);
    const clear = () => {
      if (this.nodeOpenFlights.get(key) === operation) {
        this.nodeOpenFlights.delete(key);
      }
    };
    void operation.then(clear, clear);
    return operation;
  }

  /** Lists a folder (or a whole view) with every name decrypted. */
  async list(
    connection: Connection,
    {
      folderId,
      view = "files",
      signal,
      maxEntries = DEFAULT_MAX_ENTRIES,
    }: {
      folderId: string | null;
      view?: ListView;
      signal?: AbortSignal;
      maxEntries?: number;
    },
  ): Promise<FolderListing> {
    const reading = this.readFolder(connection, folderId, view, signal);
    const contents = await reading.read(maxEntries);
    signal?.throwIfAborted();
    return { folderId, ...contents };
  }

  /** Requests a folder's listing ahead of the step that will need it. */
  prefetch(
    connection: Connection,
    folderId: string | null,
    signal?: AbortSignal,
    maxEntries = MAX_FOLDER_ENTRIES,
  ): void {
    this.readFolder(connection, folderId, "files", signal)
      .read(maxEntries)
      .catch(() => undefined);
  }

  /** The id a name had when its folder was last listed. */
  hint(parentId: string | null, name: string): EntryHint | undefined {
    return this.hints.get(hintKey(parentId, name));
  }

  forgetHint(parentId: string | null, name: string): void {
    this.hints.delete(hintKey(parentId, name));
  }

  /**
   * The listing this call already has, or another reading call's that is
   * still under way, or a new one. A call that changes something only ever
   * uses listings requested after it began.
   */
  private readFolder(
    connection: Connection,
    folderId: string | null,
    view: ListView,
    signal: AbortSignal | undefined,
  ): FolderReading {
    if (view !== "files") {
      const reading = new FolderReading((cursor, pageSignal) =>
        this.requestPage(connection, folderId, view, cursor, pageSignal),
      );
      reading.follow(signal);
      return reading;
    }
    const { scope } = connection;
    const held = scope.reading(folderId, this.changes);
    if (held) return held;
    const shared = scope.readOnly ? this.sharedReadings.get(folderId) : null;
    if (shared?.changes === this.changes && shared.reading.inFlight) {
      shared.reading.follow(signal);
      scope.holdReading(folderId, shared.reading, shared.changes);
      return shared.reading;
    }
    const reading: FolderReading = new FolderReading(
      (cursor, pageSignal) =>
        this.requestPage(connection, folderId, view, cursor, pageSignal),
      this.pageCursors.get(folderId ?? ""),
      () => {
        if (this.sharedReadings.get(folderId)?.reading === reading) {
          this.sharedReadings.delete(folderId);
        }
      },
    );
    reading.follow(signal);
    scope.holdReading(folderId, reading, this.changes);
    if (scope.readOnly) {
      this.sharedReadings.set(folderId, { reading, changes: this.changes });
    }
    return reading;
  }

  private async requestPage(
    connection: Connection,
    folderId: string | null,
    view: ListView,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<FolderPage> {
    const withPlans = view === "files" || view === "shared";
    const search = new URLSearchParams({
      view,
      limit: String(PAGE_SIZE),
      ...(folderId ? { folder: folderId } : {}),
      ...(cursor ? { cursor } : {}),
      ...(withPlans ? { includePlans: "true" } : {}),
    });
    const release = await this.listingRequests.acquire(1, signal);
    let page: FilesPage;
    try {
      page = await apiJson<FilesPage>(`/api/files?${search}`, signal);
    } finally {
      release();
    }
    const nextCursor = page.hasMore ? page.nextCursor : null;
    if (page.hasMore && !nextCursor) {
      throw new Error("The folder listing could not be continued.");
    }
    if (view === "files") this.rememberCursor(folderId, cursor, nextCursor);
    const access = view === "shared" ? "shared" : "owned";
    const names = await this.decryptNames(
      connection,
      [
        ...page.entries.flatMap((entry) => {
          const reference = entryReference(entry, access);
          return reference ? [reference] : [];
        }),
        ...(cursor === null
          ? breadcrumbReferences(page.breadcrumbs, access)
          : []),
      ],
      page.metadataPlans,
      signal,
    );
    const plans = new Map(
      page.metadataPlans?.map((plan) => [plan.nodeId, plan]),
    );
    const entries = page.entries.map((entry) =>
      toVaultEntry(entry, names.get(entry.id), plans.get(entry.id)),
    );
    if (view === "files") this.rememberHints(folderId, entries);
    for (const entry of entries) {
      if (entry.owner) this.owners.set(entry.id, entry.owner);
    }
    return {
      entries,
      path:
        withPlans && cursor === null
          ? `/${page.breadcrumbs
              .map((crumb) =>
                printableName(nameOf(crumb.id, crumb.name, names)),
              )
              .join("/")}`
          : null,
      nextCursor,
    };
  }

  private rememberHints(parentId: string | null, entries: VaultEntry[]): void {
    for (const entry of entries) {
      if (entry.unreadable) continue;
      this.hints.set(hintKey(parentId, entry.name), {
        id: entry.id,
        type: entry.type,
      });
    }
  }

  /** Keeps the page boundaries of folders longer than one page. */
  private rememberCursor(
    folderId: string | null,
    cursor: string | null,
    nextCursor: string | null,
  ): void {
    const key = folderId ?? "";
    const known = this.pageCursors.get(key) ?? [];
    const index = cursor === null ? 0 : known.indexOf(cursor) + 1;
    if (cursor !== null && index === 0) return;
    if (known[index] === (nextCursor ?? undefined)) return;
    this.pageCursors.set(key, [
      ...known.slice(0, index),
      ...(nextCursor === null ? [] : [nextCursor]),
    ]);
  }

  private rememberManifest(
    nodeId: string,
    recordHash: string,
    access: VaultAccess,
    manifest: VaultManifest,
  ): void {
    this.manifests.set(`${access}:${nodeId}:${recordHash}`, {
      manifest,
      generationId: toBase64Url(manifest.generationId),
    });
  }

  /** A node's current plan, requested once per call. */
  plan(
    connection: Connection,
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<VaultDownloadPlan> {
    return connection.scope.plan(nodeId, this.changes, () =>
      getVaultDownloadPlan(nodeId, signal),
    );
  }

  /** Requests many plans in batches, for `plan` calls that follow at once. */
  requestPlans(
    connection: Connection,
    nodeIds: string[],
    signal?: AbortSignal,
  ): void {
    const unique = [...new Set(nodeIds)];
    const size = MAX_VAULT_DOWNLOAD_PLAN_BATCH;
    for (let offset = 0; offset < unique.length; offset += size) {
      const ids = unique.slice(offset, offset + size);
      const batch = getVaultDownloadPlans(connection.csrfToken, ids, signal);
      for (const [index, id] of ids.entries()) {
        connection.scope
          .plan(id, this.changes, async () => {
            const result = (await batch)[index];
            if (result instanceof VaultApiError) throw result;
            return result;
          })
          .catch(() => undefined);
      }
    }
  }

  /** The current plans of up to 100 nodes; ones it cannot read are left out. */
  async plans(
    connection: Connection,
    nodeIds: string[],
    signal?: AbortSignal,
  ): Promise<Map<string, VaultDownloadPlan>> {
    const results =
      nodeIds.length <= 2
        ? await Promise.all(
            nodeIds.map((id) =>
              this.plan(connection, id, signal).catch(() => null),
            ),
          )
        : await getVaultDownloadPlans(connection.csrfToken, nodeIds, signal);
    signal?.throwIfAborted();
    return new Map(
      results.flatMap((plan) =>
        plan && !(plan instanceof VaultApiError) ? [[plan.nodeId, plan]] : [],
      ),
    );
  }

  /** Describes one node by id, with its decrypted manifest. */
  async describe(
    connection: Connection,
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<{ plan: VaultDownloadPlan; manifest: VaultManifest }> {
    const plan = await this.plan(connection, nodeId, signal);
    // An id can name a shared item. The plan says so, and the tools tell.
    const manifest = await this.openNode(
      connection,
      nodeId,
      plan,
      signal,
      planAccess(plan),
    );
    return { plan, manifest };
  }

  /**
   * Finds items by id among those in the trash, reading its listing no
   * further than needed. Items inside a trashed folder are not listed there.
   */
  async findInTrash(
    connection: Connection,
    ids: string[],
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Map<string, VaultEntry>> {
    const wanted = new Set(ids);
    const found = new Map<string, VaultEntry>();
    let cursor: string | null = null;
    while (wanted.size > 0) {
      // Each cursor comes from the page before it.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const page: FolderPage = await this.requestPage(
        connection,
        null,
        "trash",
        cursor,
        signal,
      );
      for (const entry of page.entries) {
        if (wanted.delete(entry.id)) found.set(entry.id, entry);
      }
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    return found;
  }

  /**
   * The name of an item inside a trashed folder. Only metadata plans cover
   * the trash; they come with the folders above the item, topmost first.
   */
  async nameInTrashedFolder(
    connection: Connection,
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { plans } = await getVaultMetadataPlans(
      connection.csrfToken,
      [nodeId],
      undefined,
      signal,
    );
    for (const plan of plans) {
      // Each folder's key opens the next one.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const { name } = await this.openNode(
        connection,
        plan.nodeId,
        plan,
        signal,
      );
      if (plan.nodeId === nodeId) return name;
    }
    throw new Error("The item could not be read.");
  }

  /** The username of whoever shared an item, from a listing where possible. */
  async ownerOf(
    connection: Connection,
    nodeId: string,
    share: { rootNodeId: string; senderId: string },
    signal?: AbortSignal,
  ): Promise<string> {
    const known = () =>
      this.owners.get(nodeId) ?? this.owners.get(share.rootNodeId);
    if (known() === undefined) {
      await this.list(connection, {
        folderId: null,
        view: "shared",
        signal,
      }).catch(() => undefined);
      signal?.throwIfAborted();
    }
    return known() ?? `the user with id ${share.senderId}`;
  }

  forgetMetadata(): void {
    this.resolver.clear();
    this.manifests.clear();
    this.hints.clear();
    this.owners.clear();
    this.pageCursors.clear();
    this.contents.clear();
  }

  private async decryptNames(
    connection: Connection,
    references: VaultMetadataReference[],
    plans: VaultMetadataPlan[] | undefined,
    signal?: AbortSignal,
  ): Promise<Map<string, VaultManifest | string>> {
    const names = new Map<string, VaultManifest | string>();
    const unknown = references.filter((reference) => {
      const known = this.manifests.get(
        `${reference.access}:${reference.nodeId}:${reference.recordHash}`,
      );
      if (known?.generationId !== reference.generationId) return true;
      names.set(reference.nodeId, known.manifest);
      return false;
    });
    if (unknown.length === 0) return names;
    const results = await this.resolver.resolve(
      unknown,
      {
        csrfToken: connection.csrfToken,
        client: connection.client,
        openNode: (nodeId, plan, nodeSignal) =>
          this.openNode(connection, nodeId, plan, nodeSignal),
      },
      { signal, ...(plans ? { plans } : {}) },
    );
    for (const result of results) {
      if (result.status === "ready") {
        this.rememberManifest(
          result.nodeId,
          result.recordHash,
          result.access,
          result.manifest,
        );
        names.set(result.nodeId, result.manifest);
      } else names.set(result.nodeId, result.error);
    }
    return names;
  }
}

export function entryReference(
  entry: Pick<
    FileEntry,
    | "id"
    | "parentId"
    | "vaultRecordHash"
    | "vaultRecordVersion"
    | "vaultGenerationId"
  >,
  access: VaultAccess,
): VaultMetadataReference | null {
  if (
    entry.vaultRecordHash === null ||
    entry.vaultRecordVersion === null ||
    entry.vaultGenerationId === null
  ) {
    return null;
  }
  return {
    nodeId: entry.id,
    access,
    parentId: entry.parentId,
    recordVersion: entry.vaultRecordVersion,
    recordHash: entry.vaultRecordHash,
    generationId: entry.vaultGenerationId,
  };
}

function breadcrumbReferences(
  breadcrumbs: FolderBreadcrumb[],
  access: VaultAccess,
): VaultMetadataReference[] {
  return breadcrumbs.flatMap((crumb, index) =>
    crumb.vaultRecordHash !== null &&
    crumb.vaultRecordVersion !== null &&
    crumb.vaultGenerationId !== null
      ? [
          {
            nodeId: crumb.id,
            access,
            parentId: index > 0 ? breadcrumbs[index - 1].id : null,
            recordVersion: crumb.vaultRecordVersion,
            recordHash: crumb.vaultRecordHash,
            generationId: crumb.vaultGenerationId,
          },
        ]
      : [],
  );
}

function nameOf(
  id: string,
  fallback: string,
  names: Map<string, VaultManifest | string>,
): string {
  const resolved = names.get(id);
  return resolved && typeof resolved !== "string" ? resolved.name : fallback;
}

function toVaultEntry(
  entry: FileEntry,
  resolved: VaultManifest | string | undefined,
  plan: VaultMetadataPlan | undefined,
): VaultEntry {
  const manifest = resolved && typeof resolved !== "string" ? resolved : null;
  const encrypted = entry.e2eeState === "encrypted";
  const record =
    entry.vaultRecordHash !== null &&
    entry.vaultRecordVersion !== null &&
    entry.vaultGenerationId !== null
      ? {
          version: entry.vaultRecordVersion,
          hash: entry.vaultRecordHash,
          generationId: entry.vaultGenerationId,
          ...(plan?.recordHash === entry.vaultRecordHash &&
          plan.recordVersion === entry.vaultRecordVersion
            ? { generationNumber: plan.generationNumber }
            : {}),
        }
      : null;
  return {
    id: entry.id,
    name:
      manifest?.name ??
      (encrypted ? `(encrypted item ${entry.id})` : entry.name),
    type: entry.entryType,
    parentId: entry.parentId,
    size:
      entry.entryType === "folder"
        ? null
        : (manifest?.plaintextBytes ?? (encrypted ? null : entry.sizeBytes)),
    mimeType: manifest?.mimeType ?? null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    state: entry.state,
    trashedAt: entry.trashedAt ?? null,
    favorite: entry.favorite === true,
    shared: entry.shared,
    hasActiveShareLink: entry.hasActiveShareLink === true,
    owner: entry.ownerUsername,
    encrypted,
    ...(encrypted && !manifest
      ? {
          unreadable:
            typeof resolved === "string"
              ? resolved
              : "The encrypted name is not available.",
        }
      : {}),
    record,
  };
}

/** GETs an API path as JSON, waiting out 429 and 503 answers a few times. */
export async function apiJson<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const response = await fetch(path, {
      headers: { Accept: "application/json" },
      signal,
    });
    if (response.ok) return (await response.json()) as T;
    const retryAfter = response.headers.get("Retry-After");
    const message = (await response.text()).trim();
    if (
      (response.status === 429 || response.status === 503) &&
      attempt < API_RETRY_ATTEMPTS
    ) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await delay(retryDelay(retryAfter, attempt), signal);
      continue;
    }
    throw new VaultApiError(
      message || `Aeralyth answered ${response.status}.`,
      response.status,
      retryAfter,
    );
  }
}

function retryDelay(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter);
  if (retryAfter && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(10_000, seconds * 1000);
  }
  return Math.min(4_000, 250 * 2 ** attempt);
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function requiredParentId(error: unknown): string | null {
  if (
    !(error instanceof VaultWorkerError) ||
    error.code !== "PARENT_KEY_REQUIRED"
  ) {
    return null;
  }
  const separator = error.message.lastIndexOf(":");
  const parentId = separator >= 0 ? error.message.slice(separator + 1) : "";
  return parentId || null;
}

function hintKey(parentId: string | null, name: string): string {
  return `${parentId ?? ""}/${name}`;
}

/** An error's message on one line, whatever the server or a name put in it. */
export function messageOf(failure: unknown): string {
  return printableMessage(
    failure instanceof Error && failure.message
      ? failure.message
      : String(failure),
  );
}
