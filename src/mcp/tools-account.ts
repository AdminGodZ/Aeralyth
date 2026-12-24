import path from "node:path";

import type { AdminUser, ProfileUpdate, VaultAccount } from "@/mcp/account";
import { printable, printablePath } from "@/mcp/printable";
import type { AeralythSession } from "@/mcp/session";
import type { JsonSchema, ToolDefinition } from "@/mcp/stdio-server";
import {
  formatBytes,
  formatDate,
  readOnlyAnnotations,
  text,
} from "@/mcp/tool-helpers";

const usernameProperty: JsonSchema = {
  type: "string",
  minLength: 3,
  maxLength: 32,
  description:
    "Account name: 3 to 32 letters, digits, dots, dashes or underscores.",
};
const roleProperty: JsonSchema = { type: "string", enum: ["user", "admin"] };
const MAX_CURSOR_LENGTH = 512;
const passwordProperty: JsonSchema = {
  type: "string",
  minLength: 12,
  maxLength: 128,
  description:
    "Leave this out, so that the password never appears in this conversation. Only for clients that have to choose it themselves.",
};

/** A username, with the display name the person chose, if any. */
function formatPerson(user: {
  username: string;
  displayName: string | null;
}): string {
  const name = printable(user.username);
  return user.displayName ? `${name} (${printable(user.displayName)})` : name;
}

function formatUser(user: AdminUser): string {
  return `${formatPerson(user)}  (${printable(user.role)}, ${printable(user.status)}, id ${printable(user.id)}, since ${formatDate(user.createdAt)})`;
}

export function createAccountTools(
  session: AeralythSession,
  account: VaultAccount,
): ToolDefinition[] {
  return [
    {
      name: "account_info",
      title: "Account",
      description:
        "The signed-in account: username, role, profile and settings, and this account's encryption key fingerprint (what others confirm before sharing with it).",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: readOnlyAnnotations,
      handler: (_args, { signal }) =>
        session.run(
          async () => {
            // Running inside the session means the vault is unlocked, so
            // the fingerprint is known.
            const { user, fingerprint } = await account.info(signal);
            return text(
              [
                `Signed in to ${session.origin} as ${formatPerson(user)}, ${printable(user.role)}, ${printable(user.status)}.`,
                `User id: ${printable(user.id)}`,
                `Key fingerprint: ${fingerprint ?? "not available"}`,
                `Theme: ${printable(user.themePreference)}; accent color ${printable(user.accentColor)}`,
                `Trash keeps items for ${formatMinutes(user.trashRetentionMinutes)}.`,
                `Vault locks in the browser after ${formatMinutes(user.vaultAutoLockMinutes)} idle.`,
                `Ask before zipping folder downloads: ${user.folderZipPromptEnabled ? "yes" : "no"}`,
                `Profile picture: ${user.profileImageUrl ? "set" : "none"}`,
              ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "storage_usage",
      title: "Storage usage",
      description:
        "How much space the vault uses and has left, with counts of files, folders, trashed, favorite and shared items.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: readOnlyAnnotations,
      handler: (_args, { signal }) =>
        session.run(
          async () => {
            const { summary, storage } = await account.storage(signal);
            const percent =
              storage.totalBytes > 0
                ? ` (${((storage.aeralythUsedBytes / storage.totalBytes) * 100).toFixed(1)}%)`
                : "";
            return text(
              [
                `Used ${formatBytes(storage.aeralythUsedBytes)} of ${formatBytes(storage.totalBytes)}${percent}; ${formatBytes(storage.availableBytes)} free.`,
                `${summary.totalFiles} file(s) and ${summary.totalFolders} folder(s): ${summary.activeFiles} active, ${summary.trashedFiles} in trash, ${summary.favoriteFiles} favorite, ${summary.sharedFiles} shared.`,
                ...(summary.treeOperationPending
                  ? ["A large move, trash or delete is still running."]
                  : []),
              ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "update_profile",
      title: "Update profile and settings",
      description:
        "Change the display name, profile picture, theme, accent color, browser vault auto-lock or the folder-zip prompt. Give only what should change; a replaced or removed profile picture is deleted. How long the trash keeps items is set with set_trash_retention.",
      inputSchema: {
        type: "object",
        properties: {
          display_name: { type: "string", maxLength: 80 },
          theme: { type: "string", enum: ["system", "light", "dark"] },
          accent_color: {
            type: "string",
            maxLength: 7,
            description: "Hex color like #1a2b3c.",
          },
          vault_auto_lock_minutes: {
            type: "integer",
            enum: [0, 5, 15, 30, 60],
            description:
              "Idle minutes before the browser locks the vault (0 never).",
          },
          folder_zip_prompt: {
            type: "boolean",
            description: "Ask before downloading a folder as a zip.",
          },
          profile_image: {
            type: "string",
            maxLength: 4096,
            description:
              "Local PNG, JPEG, GIF or WebP file of at most 2 MB for the profile picture. The server stores it unencrypted.",
          },
          remove_profile_image: { type: "boolean" },
        },
        additionalProperties: false,
      },
      movedArguments: {
        trash_retention_minutes:
          "trash_retention_minutes is no longer part of update_profile, and nothing was changed. Use the tool set_trash_retention with minutes instead.",
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const update: ProfileUpdate = {
              displayName: args.display_name as string | undefined,
              themePreference: args.theme as ProfileUpdate["themePreference"],
              accentColor: args.accent_color as string | undefined,
              vaultAutoLockMinutes: args.vault_auto_lock_minutes as
                | number
                | undefined,
              folderZipPromptEnabled: args.folder_zip_prompt as
                | boolean
                | undefined,
              profileImagePath:
                args.remove_profile_image === true
                  ? null
                  : (args.profile_image as string | undefined),
            };
            await account.updateProfile(connection, update, signal);
            return text("Saved the profile settings.");
          },
          { repeatable: false },
        ),
    },
    {
      name: "set_trash_retention",
      title: "Set trash retention",
      description:
        "Set how long the trash keeps items before they are deleted for good. This applies to what is in the trash now: anything that has been there for longer is deleted soon afterwards, and nothing brings it back. account_info shows the current time.",
      inputSchema: {
        type: "object",
        properties: {
          minutes: {
            type: "integer",
            minimum: 1,
            maximum: 525_600,
            description: "Minutes the trash keeps items (a day is 1440).",
          },
        },
        required: ["minutes"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const minutes = args.minutes as number;
            await account.updateProfile(
              connection,
              { trashRetentionMinutes: minutes },
              signal,
            );
            return text(
              `The trash now keeps items for ${formatMinutes(minutes)}. Anything that has been in it for longer is deleted for good.`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "change_password",
      title: "Change password",
      description:
        "Change the account password. This server makes a strong one, saves it with AERALYTH_PASSWORD_STORE_COMMAND where it reads its own password from, checks that, and only then changes the account; the answer does not contain it. Every other session (browsers, devices) is signed out, and the user needs the new password to sign in there again.",
      inputSchema: {
        type: "object",
        properties: { new_password: passwordProperty },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const given = args.new_password as string | undefined;
            const result = await account.changePassword(
              connection,
              given,
              signal,
            );
            if (given === undefined) {
              return text(
                "Changed the password and saved the new one where this server reads it. Other sessions are signed out. The user finds it in that place, for example the keychain item, to sign in elsewhere.",
              );
            }
            return text(
              result.stored
                ? "Changed the password and saved it for this server. Other sessions are signed out."
                : `Changed the password; other sessions are signed out. This server keeps working with it until it restarts, but it was not saved: ${result.storeError} Update the password source (for example the keychain item) now.`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "changes_since",
      title: "Changes since",
      description:
        "What changed in the vault since an earlier call: call without cursor to get one, keep it, and pass it later. Lists the kinds of change and the folders affected, so you can list just those.",
      inputSchema: {
        type: "object",
        properties: {
          cursor: {
            type: "string",
            maxLength: 20,
            description: "The cursor an earlier call returned.",
          },
        },
        additionalProperties: false,
      },
      annotations: readOnlyAnnotations,
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const cursor = args.cursor as string | undefined;
            const result = await account.changes(
              cursor,
              async (folderId) =>
                (
                  await session.list(connection, {
                    folderId,
                    signal,
                    maxEntries: 1,
                  })
                ).path ?? printable(folderId),
              signal,
            );
            if (cursor === undefined) {
              return text(
                `Cursor: ${printable(result.cursor)}\nPass it as cursor later to see what changed after now.`,
              );
            }
            if (result.reset) {
              return text(
                `Too much changed (or the cursor is too old) to list. List the folders you care about again.\nNew cursor: ${printable(result.cursor)}`,
              );
            }
            if (result.changes.length === 0) {
              return text(
                `Nothing changed.\nCursor: ${printable(result.cursor)}`,
              );
            }
            return text(
              [
                ...result.changes.map(
                  (change) =>
                    `- ${change.scope}${change.folders.length > 0 ? `: ${change.folders.join(", ")}` : ""}`,
                ),
                `Cursor: ${printable(result.cursor)}`,
              ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "admin_list_users",
      title: "Admin: list users",
      description:
        "List the instance's users and invitations, with totals. Needs an admin account. query filters by name.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", maxLength: 100 },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          users_cursor: { type: "string", maxLength: MAX_CURSOR_LENGTH },
          invitations_cursor: { type: "string", maxLength: MAX_CURSOR_LENGTH },
        },
        additionalProperties: false,
      },
      annotations: readOnlyAnnotations,
      handler: (args, { signal }) =>
        session.run(
          async () => {
            const page = await account.listUsers(
              {
                query: args.query as string | undefined,
                limit: args.limit as number | undefined,
                usersCursor: args.users_cursor as string | undefined,
                invitationsCursor: args.invitations_cursor as
                  | string
                  | undefined,
              },
              signal,
            );
            return text(
              [
                `${page.summary.totalUsers} user(s), ${page.summary.activeUsers} active, ${page.summary.admins} admin(s), ${page.summary.pendingInvites} open invitation(s).`,
                "Users:",
                ...page.users.map((user) => `- ${formatUser(user)}`),
                ...(page.usersHasMore
                  ? [
                      `More users: pass users_cursor ${printable(page.usersNextCursor ?? "", MAX_CURSOR_LENGTH)}`,
                    ]
                  : []),
                "Invitations:",
                ...(page.invitations.length === 0 ? ["- none"] : []),
                ...page.invitations.map(
                  (invitation) =>
                    `- ${printable(invitation.invitedUsername)}  (${printable(invitation.role)}, ${printable(invitation.status)}, expires ${formatDate(invitation.expiresAt)}, by ${printable(invitation.createdByUsername)})`,
                ),
                ...(page.invitationsHasMore
                  ? [
                      `More invitations: pass invitations_cursor ${printable(page.invitationsNextCursor ?? "", MAX_CURSOR_LENGTH)}`,
                    ]
                  : []),
              ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "admin_invite_user",
      title: "Admin: invite user",
      description:
        "Create a seven-day invitation for a new account and return its setup link. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: { username: usernameProperty, role: roleProperty },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const url = await account.invite(
              connection,
              args.username as string,
              (args.role as "admin" | "user") ?? "user",
              signal,
            );
            return text(
              `Invited ${args.username as string}. Setup link (valid seven days): ${url}`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_rotate_invitation",
      title: "Admin: renew invitation",
      description:
        "Issue a fresh setup link for an open or expired invitation; the old link stops working. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: { username: usernameProperty },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const url = await account.rotateInvitation(
              connection,
              args.username as string,
              signal,
            );
            return text(
              `New setup link for ${args.username as string}: ${url}`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_revoke_invitation",
      title: "Admin: revoke invitation",
      description: "Cancel an open invitation. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: { username: usernameProperty },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            await account.revokeInvitation(
              connection,
              args.username as string,
              signal,
            );
            return text(
              `Revoked the invitation for ${args.username as string}.`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_create_user",
      title: "Admin: create user",
      description:
        "Create an account right away, without an invitation. This server makes a strong password and saves it in a private file on this computer; the answer names the file, not the password. The person chooses a password of their own and sets up their vault (and gets their recovery key) at first sign-in in a browser. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: {
          username: usernameProperty,
          password: passwordProperty,
          role: roleProperty,
        },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const file = await account.createUser(
              connection,
              args.username as string,
              args.password as string | undefined,
              (args.role as "admin" | "user") ?? "user",
              signal,
            );
            return text(
              `Created the account ${args.username as string}.${
                file
                  ? ` Its password is in ${printablePath(file, path.sep)}. The user passes it on and then deletes that file.`
                  : ""
              }`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_update_user",
      title: "Admin: change user",
      description:
        "Rename a user or change their display name, role (user/admin) or status (active/disabled; disabled users cannot sign in). Needs an admin account; an admin cannot change their own account here.",
      inputSchema: {
        type: "object",
        properties: {
          username: usernameProperty,
          new_username: usernameProperty,
          display_name: { type: "string", maxLength: 80 },
          role: roleProperty,
          status: { type: "string", enum: ["active", "disabled"] },
        },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            await account.updateUser(
              connection,
              args.username as string,
              {
                username: args.new_username as string | undefined,
                displayName: args.display_name as string | undefined,
                role: args.role as "admin" | "user" | undefined,
                status: args.status as "active" | "disabled" | undefined,
              },
              signal,
            );
            return text(`Updated ${args.username as string}.`);
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_delete_user",
      title: "Admin: delete user",
      description:
        "Delete a user account and everything it stores. This cannot be undone. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: { username: usernameProperty },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const user = await account.deleteUser(
              connection,
              args.username as string,
              signal,
            );
            return text(`Deleted the account ${printable(user.username)}.`);
          },
          { repeatable: false },
        ),
    },
    {
      name: "admin_storage_overview",
      title: "Admin: storage overview",
      description:
        "Instance-wide storage figures for the admin dashboard. Needs an admin account.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: readOnlyAnnotations,
      handler: (_args, { signal }) =>
        session.run(
          async () =>
            text(
              JSON.stringify(
                await account.storageOverview(signal),
                (_key, value) =>
                  typeof value === "string" ? printable(value) : value,
                2,
              ),
            ),
          { repeatable: true },
        ),
    },
  ];
}

function formatMinutes(minutes: number): string {
  if (minutes === 0) return "never";
  if (minutes % 1440 === 0) return `${minutes / 1440} day(s)`;
  if (minutes % 60 === 0) return `${minutes / 60} hour(s)`;
  return `${minutes} minute(s)`;
}
