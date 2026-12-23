import type { VaultShareLinkScope } from "@/features/vault/vault-api";
import type { VaultOperations } from "@/mcp/operations";
import type { AeralythSession, Connection } from "@/mcp/session";
import type { ShareLinkView, VaultSharing } from "@/mcp/sharing";
import type { JsonSchema, ToolDefinition } from "@/mcp/stdio-server";
import {
  formatBytes,
  formatDate,
  idProperty,
  pathProperty,
  targetOf,
  text,
} from "@/mcp/tool-helpers";

const DEFAULT_LINK_HOURS = 7 * 24;

const accessProperty: JsonSchema = {
  type: "string",
  enum: ["public", "account"],
  description:
    "public: anyone with the link. account: only people signed in to Aeralyth.",
};
const expiresProperty: JsonSchema = {
  type: "number",
  minimum: 0.02,
  maximum: 24 * 365 * 10,
  description: `Hours until the link stops working (default ${DEFAULT_LINK_HOURS}).`,
};
const neverExpiresProperty: JsonSchema = {
  type: "boolean",
  description: "Keep the link working until it is revoked.",
};
const shareIdProperty: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "Link id (shr_…) from create_share_link or list_share_links.",
};

function requireTarget(args: Record<string, unknown>) {
  const target = targetOf(args);
  if (!target.path && !target.id) {
    throw new Error("Name the item with path or id.");
  }
  return target;
}

function formatLink(link: ShareLinkView): string {
  const access =
    link.accessScope === "public" ? "anyone with the link" : "signed-in users";
  const expiry = link.expiresAt
    ? `${link.status === "expired" ? "expired" : "expires"} ${formatDate(link.expiresAt)}`
    : "never expires";
  return `${link.url ?? "(link key unavailable)"}  (id ${link.shareId}, ${access}, ${expiry}, created ${formatDate(link.createdAt)})`;
}

export function createSharingTools(
  session: AeralythSession,
  operations: VaultOperations,
  sharing: VaultSharing,
): ToolDefinition[] {
  const sharingDetails = async (
    connection: Connection,
    id: string,
    signal: AbortSignal,
  ): Promise<string[]> => {
    // Items shared with this account belong to someone else, and neither
    // question is answered for them.
    const people = sharing.listShares(connection, { id }, signal).then(
      ({ shares }) => {
        const names = shares.flatMap((share) => share.recipients);
        return [
          names.length > 0
            ? `Shared with: ${names.join(", ")}`
            : "Shared with: nobody",
        ];
      },
      () => [],
    );
    const links = sharing.listLinks(connection, { id }, signal).then(
      (result) => [
        result.links.length > 0
          ? `Links (${result.links.length}):`
          : "Links: none",
        ...result.links.map((link) => `- ${formatLink(link)}`),
      ],
      () => [],
    );
    return [...(await people), ...(await links)];
  };

  return [
    {
      name: "file_info",
      title: "Item details",
      description:
        "Everything about one file or folder: full path, id, type, size, dates, favorite and trash state, owner, who it is shared with and its share links (with their URLs).",
      inputSchema: {
        type: "object",
        properties: { path: pathProperty, id: idProperty },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const { node, entry } = await operations.info(
              connection,
              targetOf(args),
              signal,
            );
            if (!node.id) {
              return text(
                "/ is the top level of the vault. Use list_folder to see it and storage_usage for totals.",
              );
            }
            const lines = [
              `${node.path ?? node.name}`,
              `Id: ${node.id}`,
              `Type: ${node.type}${node.type === "file" ? `, ${formatBytes(node.size)}, ${node.mimeType || "unknown type"}` : ""}`,
              `Parent folder id: ${node.parentId ?? "top level"}`,
            ];
            if (entry) {
              lines.push(
                `Created: ${formatDate(entry.createdAt)}`,
                `Modified: ${formatDate(entry.updatedAt)}`,
                `State: ${entry.state === "trashed" ? `in trash${entry.trashedAt ? ` since ${formatDate(entry.trashedAt)}` : ""}` : "active"}`,
                `Favorite: ${entry.favorite ? "yes" : "no"}`,
                `Owner: ${entry.owner ?? connection.username}`,
              );
            }
            lines.push(...(await sharingDetails(connection, node.id, signal)));
            return text(lines.join("\n"));
          },
          { repeatable: true },
        ),
    },
    {
      name: "create_share_link",
      title: "Create share link",
      description:
        "Create a link that opens a file or folder in the browser, for anyone with it (access=public) or only for people signed in to Aeralyth (access=account). The key is in the part after #, which never reaches the server. Returns the full URL.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathProperty,
          id: idProperty,
          access: accessProperty,
          expires_in_hours: expiresProperty,
          never_expires: neverExpiresProperty,
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      handler: (args, { signal, progress }) =>
        session.run(
          async (connection) => {
            const expiresAt =
              args.never_expires === true
                ? null
                : Date.now() +
                  Math.round(
                    ((args.expires_in_hours as number) ?? DEFAULT_LINK_HOURS) *
                      3_600_000,
                  );
            const { node, link } = await sharing.createLink(
              connection,
              requireTarget(args),
              {
                accessScope:
                  (args.access as VaultShareLinkScope | undefined) ?? "public",
                expiresAt,
                signal,
                progress,
              },
            );
            return text(
              `Created a link to ${node.path ?? node.name}:\n${formatLink(link)}`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "list_share_links",
      title: "List share links",
      description:
        "List the share links of a file or folder, with their full URLs, access and expiry.",
      inputSchema: {
        type: "object",
        properties: { path: pathProperty, id: idProperty },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const { node, links } = await sharing.listLinks(
              connection,
              requireTarget(args),
              signal,
            );
            if (links.length === 0) {
              return text(`${node.path ?? node.name} has no share links.`);
            }
            return text(
              [
                `${node.path ?? node.name}: ${links.length} link(s).`,
                ...links.map((link) => `- ${formatLink(link)}`),
              ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "update_share_link",
      title: "Change share link",
      description:
        "Change who a share link works for or when it expires. Name the item (path or id) and the link (share_id). Settings you leave out stay as they are.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathProperty,
          id: idProperty,
          share_id: shareIdProperty,
          access: accessProperty,
          expires_in_hours: expiresProperty,
          never_expires: neverExpiresProperty,
        },
        required: ["share_id"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const { links } = await sharing.listLinks(
              connection,
              requireTarget(args),
              signal,
            );
            const link = links.find((item) => item.shareId === args.share_id);
            if (!link) {
              throw new Error(
                `That item has no link ${args.share_id as string}; see list_share_links.`,
              );
            }
            const expiresAt =
              args.never_expires === true
                ? null
                : typeof args.expires_in_hours === "number"
                  ? new Date(
                      Date.now() +
                        Math.round(args.expires_in_hours * 3_600_000),
                    ).toISOString()
                  : link.expiresAt;
            const updated = await sharing.updateLink(connection, link.shareId, {
              accessScope:
                (args.access as VaultShareLinkScope | undefined) ??
                link.accessScope,
              expiresAt,
            });
            return text(
              `Updated the link:\n${formatLink({ ...link, ...updated, url: link.url })}`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "revoke_share_link",
      title: "Revoke share link",
      description:
        "Turn a share link off for good. Anyone holding it loses access.",
      inputSchema: {
        type: "object",
        properties: { share_id: shareIdProperty },
        required: ["share_id"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: (args) =>
        session.run(
          async (connection) => {
            await sharing.revokeLink(connection, args.share_id as string);
            return text(`Revoked the link ${args.share_id as string}.`);
          },
          { repeatable: false },
        ),
    },
    {
      name: "share_with_user",
      title: "Share with a person",
      description:
        "Share a file or folder with another Aeralyth user, end-to-end encrypted to their key. The first time, their key must be confirmed: the call fails with the key's fingerprint; confirm it with that person over a channel you trust, then call again with fingerprint set.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathProperty,
          id: idProperty,
          username: { type: "string", minLength: 1, maxLength: 64 },
          fingerprint: {
            type: "string",
            maxLength: 200,
            description:
              "The recipient's key fingerprint, once confirmed with them.",
          },
        },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      handler: (args, { signal, progress }) =>
        session.run(
          async (connection) => {
            const result = await sharing.shareWithUser(
              connection,
              requireTarget(args),
              {
                username: args.username as string,
                fingerprint: args.fingerprint as string | undefined,
                signal,
                progress,
              },
            );
            return text(
              `Shared ${result.node.path ?? result.node.name} with ${result.recipient}${
                result.trusted ? " (their key is now confirmed)" : ""
              }. It appears under their shared items.`,
            );
          },
          { repeatable: false },
        ),
    },
    {
      name: "list_shares",
      title: "List people with access",
      description: "List the people a file or folder is shared with.",
      inputSchema: {
        type: "object",
        properties: { path: pathProperty, id: idProperty },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: (args, { signal }) =>
        session.run(
          async (connection) => {
            const { node, shares } = await sharing.listShares(
              connection,
              requireTarget(args),
              signal,
            );
            const people = shares.flatMap((share) =>
              share.recipients.map(
                (name) =>
                  `- ${name}${share.pendingRevocation === name ? " (access being removed)" : ""}`,
              ),
            );
            return text(
              people.length === 0
                ? `${node.path ?? node.name} is not shared with anyone.`
                : [
                    `${node.path ?? node.name} is shared with ${people.length} person(s):`,
                    ...people,
                  ].join("\n"),
            );
          },
          { repeatable: true },
        ),
    },
    {
      name: "unshare",
      title: "Stop sharing with a person",
      description:
        "Remove one person's access to a shared file or folder. The share moves to new keys that only the remaining people receive.",
      inputSchema: {
        type: "object",
        properties: {
          path: pathProperty,
          id: idProperty,
          username: { type: "string", minLength: 1, maxLength: 64 },
        },
        required: ["username"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      handler: (args, { signal, progress }) =>
        session.run(
          async (connection) => {
            const result = await sharing.unshare(
              connection,
              requireTarget(args),
              { username: args.username as string, signal, progress },
            );
            return text(
              `${result.recipient} no longer has access to ${result.node.path ?? result.node.name}.`,
            );
          },
          { repeatable: false },
        ),
    },
  ];
}
