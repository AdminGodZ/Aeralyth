import { keptRecipients } from "@/features/vault/kept-recipients";
import { normalizeKeyFingerprint } from "@/features/vault/key-fingerprint";
import {
  randomPrefixedId,
  type VaultPublicIdentity,
} from "@/features/vault/protocol";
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
import { VaultWorkerError } from "@/features/vault/vault-client";
import type { ResolvedNode, Target, VaultOperations } from "@/mcp/operations";
import { labelOf, printable } from "@/mcp/printable";
import {
  type AeralythSession,
  type Connection,
  messageOf,
} from "@/mcp/session";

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
// The fingerprint itself is never part of a message. Repeating it back would
// look like a confirmation without anyone having compared anything.
const HOW_TO_CONFIRM =
  "Ask them for their key fingerprint over a channel you trust, such as in person or on a call. They find it in their Aeralyth settings under Security, or with account_info.";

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
          url: shareLinkUrl(this.session.origin, shareId, material),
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
      links.push(await this.linkView(connection, node.id, link));
    }
    return { node, links };
  }

  private async linkView(
    connection: Connection,
    nodeId: string,
    link: VaultOwnedShareLink,
  ): Promise<ShareLinkView> {
    let url: string | null = null;
    try {
      if (!link.ownerEpochKey) throw new Error("The link has ended.");
      const secret = await connection.client.revealShareLinkKey({
        shareId: link.shareId,
        epoch: link.epoch,
        rootNodeId: nodeId,
        wrapperId: link.ownerEpochKey.wrapperId,
        ciphertext: link.ownerEpochKey.ciphertext,
      });
      try {
        url = shareLinkUrl(this.session.origin, link.shareId, secret);
      } finally {
        secret.linkKey.fill(0);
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
   * confirmed once by its fingerprint, as end-to-end encryption requires. For
   * someone who has access already, a fingerprint only confirms their key.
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
  ): Promise<{
    node: ResolvedNode;
    recipient: string;
    trusted: boolean;
    alreadyShared: boolean;
  }> {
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
    if (identity.username.toLowerCase() !== name.toLowerCase()) {
      throw new Error(
        `The server answered with someone other than “${printable(name)}”. Nothing was shared.`,
      );
    }
    const existing = await this.ownedShares(node.id, signal);
    const alreadyShared = existing.some((share) =>
      share.recipients.some(
        (recipient) => recipient.userId === identity.userId,
      ),
    );
    if (alreadyShared && !fingerprint) {
      throw new Error(
        `${labelOf(node)} is already shared with ${printable(identity.username)}.`,
      );
    }
    const recipient = fingerprint
      ? await this.confirmKey(connection, identity, fingerprint, signal)
      : identity;
    const outcome = {
      node,
      recipient: identity.username,
      trusted: recipient !== identity,
      alreadyShared,
    };
    if (alreadyShared) return outcome;
    if (!recipient.acceptanceSignature) throw unconfirmedKey(identity);
    const plan = await getVaultSharePlan(node.id, signal);
    const plans = await getVaultSharePreparationPlans(
      connection.csrfToken,
      plan.nodes,
      signal,
    );
    const shareId = randomPrefixedId("shr_");
    const material = await connection.client
      .createShareMaterial(
        {
          shareId,
          rootNodeId: node.id,
          senderId: connection.user.id,
          recipient,
          nodes: plan.nodes,
          plans,
        },
        {
          onProgress: (next) => progress(next.completedNodes, next.totalNodes),
        },
      )
      .catch((failure) => {
        throw unconfirmedContact(failure) ? unconfirmedKey(identity) : failure;
      });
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
    return outcome;
  }

  /** Confirms someone's key once the fingerprint they gave matches it. */
  private async confirmKey(
    connection: Connection,
    identity: VaultPublicIdentity,
    fingerprint: string,
    signal: AbortSignal | undefined,
  ): Promise<VaultPublicIdentity> {
    if (
      normalizeKeyFingerprint(fingerprint) !==
      normalizeKeyFingerprint(identity.fingerprintSha256)
    ) {
      throw new Error(
        `That fingerprint does not match ${printable(identity.username)}'s key. Check it with them again, and do not share until it matches.`,
      );
    }
    const acceptanceSignature = await connection.client.acceptContact(identity);
    await trustVaultIdentity(
      connection.csrfToken,
      identity,
      acceptanceSignature,
      signal,
    );
    return { ...identity, acceptanceSignature };
  }

  /**
   * Stops sharing an item with one person. Their access ends by moving the
   * share to a new key that only the remaining recipients receive. An item
   * can have been shared with somebody twice, so every such share is changed.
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
    const access = shares.flatMap((share) => {
      const recipient = share.recipients.find(
        (candidate) => candidate.username.toLowerCase() === name,
      );
      return recipient ? [{ share, recipient }] : [];
    });
    if (access.length === 0) {
      throw new Error(`${labelOf(node)} is not shared with ${username}.`);
    }
    for (const [index, { share, recipient }] of access.entries()) {
      try {
        // Each change prepares new keys for the whole item.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await this.revokeAccess(connection, node.id, share, recipient, {
          signal,
          progress,
        });
      } catch (failure) {
        if (index === 0) throw failure;
        throw new Error(
          `${labelOf(node)} was shared with ${printable(recipient.username)} more than once, and only ${index} of ${access.length} shares ended, so they still have access. Try again. ${messageOf(failure)}`,
        );
      }
    }
    return { node, recipient: access[0].recipient.username };
  }

  private async revokeAccess(
    connection: Connection,
    rootNodeId: string,
    share: VaultOwnedShare,
    recipient: VaultOwnedShare["recipients"][number],
    {
      signal,
      progress,
    }: {
      signal?: AbortSignal;
      progress(done: number, total?: number): void;
    },
  ): Promise<void> {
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
          rootNodeId,
          senderId: connection.user.id,
          epoch: plan.pendingEpoch,
          recordVersion: plan.recordVersion,
          previousRecordHash: plan.previousRecordHash,
          recipients: keptRecipients(plan, share.recipients, recipient.userId),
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
      const contact = unconfirmedContact(error);
      if (!contact) throw error;
      const name = printable(
        share.recipients.find(({ userId }) => userId === contact)?.username ??
          contact,
      );
      throw new Error(
        `Nothing was changed. Removing ${printable(recipient.username)} gives everyone who keeps access a new key, and ${name}'s encryption key is not confirmed by this vault. ${HOW_TO_CONFIRM} Call share_with_user for this item with username ${name} and that fingerprint, then try again.`,
      );
    }
  }
}

function unconfirmedKey(identity: VaultPublicIdentity): Error {
  const reason =
    identity.trustStatus === "changed"
      ? "has changed since you last confirmed it"
      : "is not confirmed by this vault yet";
  return new Error(
    `${printable(identity.username)}'s encryption key ${reason}. ${HOW_TO_CONFIRM} Then call again with fingerprint set to what they gave you.`,
  );
}

/** The person a worker error says has no confirmed key, or null. */
function unconfirmedContact(failure: unknown): string | null {
  return failure instanceof VaultWorkerError &&
    failure.code === "CONTACT_UNCONFIRMED"
    ? failure.message.slice(failure.message.lastIndexOf(":") + 1)
    : null;
}
