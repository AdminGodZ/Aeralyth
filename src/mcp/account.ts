import { openAsBlob } from "node:fs";
import path from "node:path";

import { getAccountAuthInfo } from "@/features/auth/auth-api";
import { mapWithConcurrency } from "@/features/vault/bounded-async";
import { randomBytes, toBase64Url } from "@/features/vault/protocol";
import { getUnlockMaterial } from "@/features/vault/vault-api";
import type { CurrentUser } from "@/lib/api";
import { postForm, postJson, postMultipart } from "@/mcp/api-calls";
import { guessMimeType, resolveLocalPath } from "@/mcp/local-files";
import { printable } from "@/mcp/printable";
import {
  type AeralythSession,
  apiJson,
  type Connection,
  messageOf,
} from "@/mcp/session";

export type FilesSummary = {
  totalFiles: number;
  totalFolders: number;
  activeFiles: number;
  trashedFiles: number;
  favoriteFiles: number;
  sharedFiles: number;
  usedBytes: number;
  treeOperationPending: boolean;
};

export type StorageStats = {
  storagePath: string;
  totalBytes: number;
  availableBytes: number;
  aeralythUsedBytes: number;
};

export type ProfileUpdate = {
  displayName?: string;
  themePreference?: "system" | "light" | "dark";
  accentColor?: string;
  folderZipPromptEnabled?: boolean;
  vaultAutoLockMinutes?: number;
  /** Shortening it deletes what has been in the trash for longer. */
  trashRetentionMinutes?: number;
  /** Local image to use as the profile picture; null removes it. */
  profileImagePath?: string | null;
};

export type AdminUser = {
  id: string;
  username: string;
  displayName: string | null;
  role: "admin" | "user";
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
};

export type AdminInvitation = {
  id: string;
  invitedUsername: string;
  role: string;
  status: string;
  createdByUsername: string;
  expiresAt: string;
  createdAt: string;
};

export type AdminUsersPage = {
  users: AdminUser[];
  invitations: AdminInvitation[];
  summary: {
    totalUsers: number;
    activeUsers: number;
    admins: number;
    pendingInvites: number;
  };
  usersNextCursor: string | null;
  usersHasMore: boolean;
  invitationsNextCursor: string | null;
  invitationsHasMore: boolean;
};

export type ChangeSummary = {
  cursor: string;
  reset: boolean;
  changes: Array<{ scope: string; folders: string[] }>;
};

const FOLDER_LOOKUPS = 4;
const PROFILE_MESSAGES: Record<string, string> = {
  "invalid-image":
    "The profile picture must be a PNG, JPEG, GIF or WebP image.",
  "image-too-large": "The profile picture is too large.",
};

const ADMIN_MESSAGES: Record<string, string> = {
  "invalid-username":
    "Usernames are 3 to 32 letters, digits, dots, dashes or underscores.",
  "invalid-role": "The role must be admin or user.",
  "invalid-status": "The status must be active or disabled.",
  "user-exists": "A user with that name already exists.",
  "invite-exists": "An open invitation for that name already exists.",
  "self-protected": "An admin cannot change or delete their own account here.",
  "last-admin": "The last admin cannot be removed or demoted.",
  missing: "No such user or invitation.",
};

export type AccountConfig = {
  /** Saves a new password where the server reads it from, if configured. */
  storePassword?: (password: string) => Promise<void>;
};

export class VaultAccount {
  constructor(
    private readonly session: AeralythSession,
    private readonly config: AccountConfig = {},
  ) {}

  /** The signed-in user, with this account's own key fingerprint. */
  async info(
    signal?: AbortSignal,
  ): Promise<{ user: CurrentUser; fingerprint: string | null }> {
    const me = await apiJson<{ user: CurrentUser | null }>(
      "/api/auth/me",
      signal,
    );
    if (!me.user) throw new Error("The Aeralyth session is not signed in.");
    return { user: me.user, fingerprint: this.session.identityFingerprint };
  }

  async storage(signal?: AbortSignal): Promise<{
    summary: FilesSummary;
    storage: StorageStats;
  }> {
    const [summary, storage] = await Promise.all([
      apiJson<{ summary: FilesSummary }>("/api/files/summary", signal),
      apiJson<StorageStats>("/api/storage", signal),
    ]);
    return { summary: summary.summary, storage };
  }

  async updateProfile(
    connection: Connection,
    update: ProfileUpdate,
    signal?: AbortSignal,
  ): Promise<void> {
    const fields: Array<[string, string | Blob, string?]> = [];
    if (update.displayName !== undefined) {
      fields.push(["display_name", update.displayName]);
    }
    if (update.themePreference !== undefined) {
      fields.push(["theme_preference", update.themePreference]);
    }
    if (update.accentColor !== undefined) {
      if (!/^#[0-9a-f]{6}$/iu.test(update.accentColor)) {
        throw new Error("accent_color must look like #1a2b3c.");
      }
      fields.push(["accent_color", update.accentColor]);
    }
    if (update.folderZipPromptEnabled !== undefined) {
      fields.push([
        "folder_zip_prompt_enabled",
        update.folderZipPromptEnabled ? "1" : "0",
      ]);
    }
    if (update.vaultAutoLockMinutes !== undefined) {
      fields.push([
        "vault_auto_lock_minutes",
        String(update.vaultAutoLockMinutes),
      ]);
    }
    if (update.trashRetentionMinutes !== undefined) {
      fields.push([
        "trash_retention_minutes",
        String(update.trashRetentionMinutes),
      ]);
    }
    if (update.profileImagePath === null) {
      fields.push(["remove_profile_image", "1"]);
    } else if (update.profileImagePath !== undefined) {
      const local = resolveLocalPath(update.profileImagePath);
      const type = guessMimeType(local);
      const image = await openAsBlob(local, { type });
      fields.push(["profile_image", image, path.basename(local)]);
    }
    if (fields.length === 0)
      throw new Error("Give at least one setting to change.");
    const location = await postMultipart(
      "/api/profile",
      connection.csrfToken,
      fields,
      signal,
    );
    const result = location?.searchParams.get("profile");
    if (result !== "updated") {
      throw new Error(
        PROFILE_MESSAGES[result ?? ""] ?? "Aeralyth did not save the settings.",
      );
    }
  }

  /**
   * Changes the account password and re-wraps the vault key for it. Every
   * session ends, so the server signs in again with the new password and,
   * when a store command is configured, saves it there for later starts.
   */
  async changePassword(
    connection: Connection,
    newPassword: string,
    signal?: AbortSignal,
  ): Promise<{ stored: boolean; storeError: string | null }> {
    const bytes = new TextEncoder().encode(newPassword).byteLength;
    if (bytes < 12 || bytes > 128) {
      throw new Error("Use a new password between 12 and 128 bytes.");
    }
    const currentPassword = await this.session.password();
    if (currentPassword === newPassword) {
      throw new Error("Choose a password different from the current one.");
    }
    if (!connection.user.onePasswordEnabled) {
      throw new Error(
        "This account still has a separate vault password. Sign in once in a browser to move to one password, then try again.",
      );
    }
    const { client, username } = connection;
    const authInfo = await getAccountAuthInfo(username, signal);
    const currentCredential = await client.deriveAuthCredential(
      username,
      currentPassword,
      authInfo.salt,
    );
    const newSalt = toBase64Url(randomBytes(16));
    const newCredential = await client.deriveAuthCredential(
      username,
      newPassword,
      newSalt,
    );
    const vault = connection.user.vaultConfigured
      ? await client.rewrapPassword(
          currentPassword,
          newPassword,
          await getUnlockMaterial(signal),
        )
      : undefined;
    await postJson(
      "/api/vault/change-one-password",
      connection.csrfToken,
      { currentCredential, newCredential, newSalt, vault },
      signal,
    );
    this.session.adoptPassword(newPassword);
    if (!this.config.storePassword) {
      return {
        stored: false,
        storeError:
          "AERALYTH_PASSWORD_STORE_COMMAND is not set, so the new password lives only in this running server.",
      };
    }
    try {
      await this.config.storePassword(newPassword);
      return { stored: true, storeError: null };
    } catch (error) {
      return { stored: false, storeError: messageOf(error) };
    }
  }

  /**
   * What changed since a cursor from an earlier call. Without one, it only
   * returns the current cursor. Folder ids become printed paths where readable.
   */
  async changes(
    cursor: string | undefined,
    describeFolder: (id: string) => Promise<string>,
    signal?: AbortSignal,
  ): Promise<ChangeSummary> {
    if (cursor !== undefined && !/^[0-9]{1,20}$/u.test(cursor)) {
      throw new Error("cursor must be the value an earlier call returned.");
    }
    const sync = await apiJson<{
      cursor: string;
      reset: boolean;
      changes: Array<{ scope: string; folderIds: string[] }>;
    }>(`/api/events/sync${cursor ? `?cursor=${cursor}` : ""}`, signal);
    const changes: ChangeSummary["changes"] = [];
    for (const change of sync.changes) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const folders = await mapWithConcurrency(
        change.folderIds.slice(0, 50),
        FOLDER_LOOKUPS,
        (id) => describeFolder(id).catch(() => printable(id)),
      );
      if (change.folderIds.length > 50) {
        folders.push(`… and ${change.folderIds.length - 50} more`);
      }
      changes.push({ scope: printable(change.scope), folders });
    }
    return {
      cursor: sync.cursor,
      reset: cursor !== undefined && sync.reset,
      changes,
    };
  }

  // Administration. The API checks the admin role on every call.

  async listUsers(
    {
      query,
      limit,
      usersCursor,
      invitationsCursor,
    }: {
      query?: string;
      limit?: number;
      usersCursor?: string;
      invitationsCursor?: string;
    },
    signal?: AbortSignal,
  ): Promise<AdminUsersPage> {
    const search = new URLSearchParams({
      ...(query ? { q: query } : {}),
      ...(limit ? { limit: String(limit) } : {}),
      ...(usersCursor ? { users_cursor: usersCursor } : {}),
      ...(invitationsCursor ? { invitations_cursor: invitationsCursor } : {}),
    });
    return apiJson<AdminUsersPage>(`/api/admin/users?${search}`, signal);
  }

  async findUser(username: string, signal?: AbortSignal): Promise<AdminUser> {
    const name = username.trim().toLowerCase();
    const page = await this.listUsers({ query: name, limit: 100 }, signal);
    const user = page.users.find(
      (candidate) => candidate.username.toLowerCase() === name,
    );
    if (!user) throw new Error(`No user named “${username}”.`);
    return user;
  }

  async findInvitation(
    username: string,
    statuses: string[],
    signal?: AbortSignal,
  ): Promise<AdminInvitation> {
    const name = username.trim().toLowerCase();
    const page = await this.listUsers({ query: name, limit: 100 }, signal);
    const invitation = page.invitations.find(
      (candidate) =>
        candidate.invitedUsername.toLowerCase() === name &&
        statuses.includes(candidate.status),
    );
    if (!invitation) {
      throw new Error(
        `No ${statuses.join(" or ")} invitation for “${username}”.`,
      );
    }
    return invitation;
  }

  /** Creates an invitation and returns its seven-day setup link. */
  async invite(
    connection: Connection,
    username: string,
    role: "admin" | "user",
    signal?: AbortSignal,
  ): Promise<string> {
    const location = await postForm(
      "/api/admin/invitations",
      connection.csrfToken,
      { username, role },
      signal,
    );
    return this.invitationUrl(location);
  }

  async rotateInvitation(
    connection: Connection,
    username: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const invitation = await this.findInvitation(
      username,
      ["pending", "expired"],
      signal,
    );
    const location = await postForm(
      `/api/admin/invitations/${encodeURIComponent(invitation.id)}/rotate`,
      connection.csrfToken,
      {},
      signal,
    );
    return this.invitationUrl(location);
  }

  async revokeInvitation(
    connection: Connection,
    username: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const invitation = await this.findInvitation(username, ["pending"], signal);
    const location = await postForm(
      `/api/admin/invitations/${encodeURIComponent(invitation.id)}/revoke`,
      connection.csrfToken,
      {},
      signal,
    );
    expectOutcome(location, "invite", "revoked");
  }

  /** Creates an account with a password, ready to sign in at once. */
  async createUser(
    connection: Connection,
    username: string,
    password: string,
    role: "admin" | "user",
    signal?: AbortSignal,
  ): Promise<void> {
    const bytes = new TextEncoder().encode(password).byteLength;
    if (bytes < 12 || bytes > 128) {
      throw new Error("Use a password between 12 and 128 bytes.");
    }
    const salt = toBase64Url(randomBytes(16));
    const credential = await connection.client.deriveAuthCredential(
      username,
      password,
      salt,
    );
    await postJson(
      "/api/admin/users/one-password",
      connection.csrfToken,
      { username, credential, salt, role },
      signal,
    );
  }

  async updateUser(
    connection: Connection,
    username: string,
    changes: {
      username?: string;
      displayName?: string;
      role?: "admin" | "user";
      status?: "active" | "disabled";
    },
    signal?: AbortSignal,
  ): Promise<AdminUser> {
    const user = await this.findUser(username, signal);
    const location = await postForm(
      `/api/admin/users/${encodeURIComponent(user.id)}`,
      connection.csrfToken,
      {
        username: changes.username ?? user.username,
        display_name: changes.displayName ?? user.displayName ?? "",
        role: changes.role ?? user.role,
        status: changes.status ?? user.status,
      },
      signal,
    );
    expectOutcome(location, "user", "updated");
    return user;
  }

  async deleteUser(
    connection: Connection,
    username: string,
    signal?: AbortSignal,
  ): Promise<AdminUser> {
    const user = await this.findUser(username, signal);
    const location = await postForm(
      `/api/admin/users/${encodeURIComponent(user.id)}/delete`,
      connection.csrfToken,
      {},
      signal,
    );
    expectOutcome(location, "user", "deleted");
    return user;
  }

  async storageOverview(signal?: AbortSignal): Promise<unknown> {
    return apiJson("/api/admin/storage", signal);
  }

  private invitationUrl(location: URL | null): string {
    const token = new URLSearchParams(location?.hash.replace(/^#/u, "") ?? "")
      .get("invitation")
      ?.trim();
    if (!token || !/^[A-Za-z0-9_-]{32,128}$/u.test(token)) {
      expectOutcome(location, "invite", "created");
      throw new Error("Aeralyth did not return the invitation link.");
    }
    return `${this.session.origin}/invite/${token}`;
  }
}

function expectOutcome(location: URL | null, key: string, expected: string) {
  const outcome = location?.searchParams.get(key) ?? null;
  if (outcome === expected) return;
  throw new Error(
    ADMIN_MESSAGES[outcome ?? ""] ??
      `Aeralyth answered “${printable(outcome ?? "without a result")}”.`,
  );
}
