import { randomPrefixedId } from "@/features/vault/protocol";
import { shareLinkUrl } from "@/features/vault/share-link-key";
import {
  abortVaultEpochRotation,
  beginVaultEpochRotation,
  createVaultShare,
  createVaultShareLink,
  getOwnedVaultShareLinks,
  getOwnedVaultShares,
  getPendingVaultEpochRotation,
  getVaultIdentity,
  getVaultSharePlan,
  getVaultSharePreparationPlans,
  publishVaultEpochRotation,
  revokeVaultShareLink,
  trustVaultIdentity,
  updateVaultShareLink,
  type VaultEpochRotationPlan,
  type VaultOwnedShare,
  type VaultOwnedShareLink,
  type VaultShareLinkScope,
} from "@/features/vault/vault-api";
import type { ResolvedNode, Target, VaultOperations } from "@/mcp/operations";
import type { AeralythSession, Connection } from "@/mcp/session";

export type ShareLinkView = {
  shareId: string;
  url: string | null;
  accessScope: VaultShareLinkScope;
  expiresAt: string | null;
  createdAt: string;
  status: "active" | "expired";
};

export type ShareView = {
  shareId: string;
  status: "active" | "rotating";
  recipients: string[];
  pendingRevocation: string | null;
};

const MAX_SHARE_PAGES = 50;

/**
 * Sharing works like the browser's share dialog: keys are wrapped here, in
 * the vault worker, and the server only ever receives the wrapped copies.
 */
export class VaultSharing {
  constructor(
    private readonly session: AeralythSession,
    private readonly operations: VaultOperations,
  ) {}

  private async ownedNode(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<ResolvedNode & { id: string }> {
    const node = await this.operations.resolve(connection, target, signal);
    if (!node.id) {
      throw new Error("The top level cannot be shared; share a folder in it.");
    }
    return node as ResolvedNode & { id: string };
  }

  /** Creates a link that opens the item without an account (or with one). */
  async createLink(
    connection: Connection,
    target: Target,
    {
      accessScope,
      expiresAt,
      signal,
      progress,
    }: {
      accessScope: VaultShareLinkScope;
      expiresAt: number | null;
      signal?: AbortSignal;
      progress(done: number, total?: number): void;
    },
  ): Promise<{ node: ResolvedNode; link: ShareLinkView }> {
    const node = await this.ownedNode(connection, target, signal);
    const plan = await getVaultSharePlan(node.id, signal);
    const plans = await getVaultSharePreparationPlans(
      connection.csrfToken,
      plan.nodes,
      signal,
    );
    const shareId = randomPrefixedId("shr_");
    const material = await connection.client.createShareLinkMaterial(
      {
        shareId,
        rootNodeId: node.id,
        senderId: connection.user.id,
        nodes: plan.nodes,
        plans,
      },
      {
        onProgress: (next) => progress(next.completedNodes, next.totalNodes),
      },
    );
    try {
      const summary = await createVaultShareLink(
        connection.csrfToken,
        {
          shareId,
          rootNodeId: node.id,
          accessHash: material.accessHash,
          accessScope,
          expiresAt,
          wrappers: material.wrappers,
          ownerEpochKey: material.ownerEpochKey,
        },
        signal,
      );
      return {
        node,
        link: {
          shareId,
          url: shareLinkUrl(this.session.origin, shareId, material.linkKey),
          accessScope: summary.accessScope,
          expiresAt: summary.expiresAt,
          createdAt: summary.createdAt,
          status: summary.status,
        },
      };
    } finally {
      material.linkKey.fill(0);
    }
  }

  /** Lists an item's links, each with its full URL rebuilt from the key. */
  async listLinks(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<{ node: ResolvedNode; links: ShareLinkView[] }> {
    const node = await this.ownedNode(connection, target, signal);
    const owned = await getOwnedVaultShareLinks(node.id, signal);
    const links: ShareLinkView[] = [];
    for (const link of owned) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      links.push(await this.linkView(connection, link));
    }
    return { node, links };
  }

  private async linkView(
    connection: Connection,
    link: VaultOwnedShareLink,
  ): Promise<ShareLinkView> {
    let url: string | null = null;
    try {
      const key = await connection.client.revealShareLinkKey({
        shareId: link.shareId,
        epoch: link.epoch,
        wrapperId: link.ownerEpochKey.wrapperId,
        ciphertext: link.ownerEpochKey.ciphertext,
      });
      try {
        url = shareLinkUrl(this.session.origin, link.shareId, key);
      } finally {
        key.fill(0);
      }
    } catch {
      url = null;
    }
    return {
      shareId: link.shareId,
      url,
      accessScope: link.accessScope,
      expiresAt: link.expiresAt,
      createdAt: link.createdAt,
      status: link.status,
    };
  }

  async updateLink(
    connection: Connection,
    shareId: string,
    {
      accessScope,
      expiresAt,
    }: { accessScope: VaultShareLinkScope; expiresAt: string | null },
  ) {
    return updateVaultShareLink(connection.csrfToken, shareId, {
      accessScope,
      expiresAt,
    });
  }

  async revokeLink(connection: Connection, shareId: string): Promise<void> {
    await revokeVaultShareLink(connection.csrfToken, shareId);
  }

  /** Every person an item is shared with, page by page. */
  async listShares(
    connection: Connection,
    target: Target,
    signal?: AbortSignal,
  ): Promise<{ node: ResolvedNode; shares: ShareView[] }> {
    const node = await this.ownedNode(connection, target, signal);
    const shares = await this.ownedShares(node.id, signal);
    return {
      node,
      shares: shares.map((share) => ({
        shareId: share.shareId,
        status: share.status,
        recipients: share.recipients.map((recipient) => recipient.username),
        pendingRevocation:
          share.recipients.find(
            (recipient) => recipient.userId === share.pendingRevokedRecipientId,
          )?.username ??
          share.pendingRevokedRecipientId ??
          null,
      })),
    };
  }

  private async ownedShares(
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<VaultOwnedShare[]> {
    const shares: VaultOwnedShare[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_SHARE_PAGES; page += 1) {
      // Each cursor comes from the page before it.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const next = await getOwnedVaultShares(nodeId, cursor, signal);
      shares.push(...next.shares);
      if (!next.hasMore || !next.nextCursor) break;
      cursor = next.nextCursor;
    }
    return shares;
  }

  /**
   * Shares an item with another Aeralyth user. Their public key must be
   * confirmed once by its fingerprint, as end-to-end encryption requires.
   */
  async shareWithUser(
    connection: Connection,
    target: Target,
    {
      username,
      fingerprint,
      signal,
      progress,
    }: {
      username: string;
      fingerprint?: string;
      signal?: AbortSignal;
      progress(done: number, total?: number): void;
    },
  ): Promise<{ node: ResolvedNode; recipient: string; trusted: boolean }> {
    const node = await this.ownedNode(connection, target, signal);
    const name = username.trim();
    if (name.toLowerCase() === connection.username.toLowerCase()) {
      throw new Error("That is this account; share with someone else.");
    }
    const identity = await getVaultIdentity(name, signal).catch((error) => {
      throw new Error(
        `No Aeralyth user “${name}” with a vault was found (${error instanceof Error ? error.message : String(error)}).`,
      );
    });
    const existing = await this.ownedShares(node.id, signal);
    if (
      existing.some((share) =>
        share.recipients.some(
          (recipient) => recipient.userId === identity.userId,
        ),
      )
    ) {
      throw new Error(
        `${node.path ?? node.name} is already shared with ${identity.username}.`,
      );
    }
    let trusted = false;
    if (identity.trustStatus !== "accepted") {
      const expected = normalizeFingerprint(identity.fingerprintSha256);
      if (!fingerprint) {
        throw new Error(
          `${identity.username}'s encryption key is ${
            identity.trustStatus === "changed"
              ? "new since you last confirmed it"
              : "not confirmed yet"
          }. Its fingerprint is ${formatFingerprint(expected)}. Confirm it with ${identity.username} over a channel you trust (their own account_info shows it), then call again with fingerprint set to it.`,
        );
      }
      if (normalizeFingerprint(fingerprint) !== expected) {
        throw new Error(
          `That fingerprint does not match ${identity.username}'s key (${formatFingerprint(expected)}). Do not share until this is cleared up.`,
        );
      }
      await trustVaultIdentity(connection.csrfToken, identity, signal);
      trusted = true;
    }
    const plan = await getVaultSharePlan(node.id, signal);
    const plans = await getVaultSharePreparationPlans(
      connection.csrfToken,
      plan.nodes,
      signal,
    );
    const shareId = randomPrefixedId("shr_");
    const material = await connection.client.createShareMaterial(
      {
        shareId,
        rootNodeId: node.id,
        senderId: connection.user.id,
        recipient: identity,
        nodes: plan.nodes,
        plans,
      },
      {
        onProgress: (next) => progress(next.completedNodes, next.totalNodes),
      },
    );
    await createVaultShare(
      connection.csrfToken,
      {
        shareId,
        rootNodeId: node.id,
        recipientId: identity.userId,
        recipientKeyVersion: identity.keyVersion,
        ...material,
      },
      signal,
    );
    return { node, recipient: identity.username, trusted };
  }

  /**
   * Stops sharing an item with one person. Their access ends by moving the
   * share to a new key that only the remaining recipients receive.
   */
  async unshare(
    connection: Connection,
    target: Target,
    {
      username,
      signal,
      progress,
    }: {
      username: string;
      signal?: AbortSignal;
      progress(done: number, total?: number): void;
    },
  ): Promise<{ node: ResolvedNode; recipient: string }> {
    const node = await this.ownedNode(connection, target, signal);
    const name = username.trim().toLowerCase();
    const shares = await this.ownedShares(node.id, signal);
    const share = shares.find((candidate) =>
      candidate.recipients.some(
        (recipient) => recipient.username.toLowerCase() === name,
      ),
    );
    const recipient = share?.recipients.find(
      (candidate) => candidate.username.toLowerCase() === name,
    );
    if (!share || !recipient) {
      throw new Error(
        `${node.path ?? node.name} is not shared with ${username}.`,
      );
    }
    let plan: VaultEpochRotationPlan;
    if (share.pendingEpoch !== null) {
      if (share.pendingRevokedRecipientId !== recipient.userId) {
        throw new Error(
          "Another change to this share is still pending; try again in a moment.",
        );
      }
      plan = await getPendingVaultEpochRotation(share.shareId, signal);
    } else {
      plan = await beginVaultEpochRotation(
        connection.csrfToken,
        share.shareId,
        recipient.userId,
        signal,
      );
    }
    try {
      const plans = await getVaultSharePreparationPlans(
        connection.csrfToken,
        plan.nodes,
        signal,
      );
      const material = await connection.client.rotateShareMaterial(
        {
          shareId: share.shareId,
          rootNodeId: node.id,
          senderId: connection.user.id,
          epoch: plan.pendingEpoch,
          recordVersion: plan.recordVersion,
          previousRecordHash: plan.previousRecordHash,
          recipients: plan.retainedRecipients,
          nodes: plan.nodes,
          plans,
        },
        {
          onProgress: (next) => progress(next.completedNodes, next.totalNodes),
        },
      );
      await publishVaultEpochRotation(
        connection.csrfToken,
        share.shareId,
        plan.pendingEpoch,
        { fenceSnapshotHash: plan.fenceSnapshotHash, ...material },
        signal,
      );
    } catch (error) {
      await abortVaultEpochRotation(
        connection.csrfToken,
        share.shareId,
        plan.pendingEpoch,
      ).catch(() => undefined);
      throw error;
    }
    return { node, recipient: recipient.username };
  }
}

/** Fingerprints are base64url, so case matters; only spacing is ignored. */
function normalizeFingerprint(value: string): string {
  return value.replace(/\s+/gu, "");
}

function formatFingerprint(value: string): string {
  return value.match(/.{1,4}/gu)?.join(" ") ?? value;
}
