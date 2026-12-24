import { beforeAll, describe, expect, it } from "vitest";

import { decodeWrapper, encodeWrapper } from "@/features/vault/cbor";
import {
  concatBytes,
  encodeRecordAad,
  fromBase64Url,
  randomBytes,
  toBase64Url,
  utf8,
  type VaultActiveShareContext,
  type VaultDownloadPlan,
  type VaultShareRecipient,
} from "@/features/vault/protocol";
import type {
  VaultRenameResult,
  VaultShareDirectoryResult,
  VaultShareLinkMaterialResult,
  VaultShareMaterialResult,
  VaultShareOwnerKey,
} from "@/features/vault/vault-messages";
import {
  createVault,
  encryptNode,
  ownerPlan,
  request,
  send,
  sendForWrappers,
  sharePlan,
  startVaultWorker,
  TEST_PASSWORD,
  type TestVault,
} from "@/features/vault/worker-test-harness";

let vault: TestVault;

beforeAll(async () => {
  await startVaultWorker();
  vault = await createVault();
}, 60_000);

type Link = {
  shareId: string;
  root: VaultDownloadPlan;
  material: VaultShareLinkMaterialResult;
};

async function folderPlan(
  name: string,
  parentId: string | null = null,
): Promise<VaultDownloadPlan> {
  const { complete } = await encryptNode({
    parentId,
    entryType: "folder",
    name,
  });
  return ownerPlan(vault, complete, "folder");
}

async function shareByLink(root: VaultDownloadPlan): Promise<Link> {
  const shareId = `shr_${toBase64Url(randomBytes(18))}`;
  const plans = [sharePlan(root, null, 0)];
  const material = await sendForWrappers<VaultShareLinkMaterialResult>({
    type: "createShareLinkMaterial",
    input: {
      shareId,
      rootNodeId: root.nodeId,
      senderId: "usr_owner",
      nodes: plans.map((plan) => plan.snapshot),
      plans,
    },
  });
  // Preparing a share drops the keys it opened.
  await send({ type: "openPlan", plan: root });
  return { shareId, root, material };
}

function contextFor(
  link: Link,
  ownerKey: VaultShareOwnerKey = link.material.ownerEpochKey,
): VaultActiveShareContext {
  return {
    shareId: link.shareId,
    epoch: 1,
    rootNodeId: link.root.nodeId,
    wrapperId: toBase64Url(ownerKey.wrapperId),
    ciphertext: toBase64Url(ownerKey.ciphertext),
  };
}

function shareDirectory(
  plan: VaultDownloadPlan,
  shareContexts: VaultActiveShareContext[],
): Promise<VaultShareDirectoryResult> {
  return send<VaultShareDirectoryResult>({
    type: "createShareDirectory",
    input: {
      nodeId: plan.nodeId,
      entryType: plan.entryType,
      generationNumber: plan.generationNumber,
      generationId: plan.generationId,
      recordVersion: plan.recordVersion,
      recordHash: plan.recordHash,
      shareContexts,
    },
  });
}

/** An owner key as every version before the shared item's ID was added. */
async function earlierOwnerKey(link: Link): Promise<VaultShareOwnerKey> {
  const wrapperId = randomBytes(16);
  const purpose = `share-epoch-owner-${link.shareId}-1`;
  const recordId = toBase64Url(wrapperId);
  const base = await crypto.subtle.importKey(
    "raw",
    vault.root.slice().buffer,
    "HKDF",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: wrapperId.slice().buffer,
      info: utf8(`aeralyth/${purpose}/v1/${recordId}/1`).slice().buffer,
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(12),
      additionalData: encodeRecordAad(purpose, recordId, 1).slice().buffer,
      tagLength: 128,
    },
    key,
    link.material.linkKey.slice().buffer,
  );
  return { wrapperId, ciphertext: new Uint8Array(ciphertext) };
}

function reveal(context: VaultActiveShareContext): Promise<{
  linkKey: Uint8Array;
}> {
  return send({ type: "revealShareLinkKey", input: context });
}

describe("the folder a share key belongs to", () => {
  it("opens an owner key only for the item that was shared", async () => {
    const link = await shareByLink(await folderPlan("Shared"));
    const other = await folderPlan("Private");
    expect(link.material.ownerEpochKey.ciphertext).toHaveLength(49);

    const context = contextFor(link);
    expect((await reveal(context)).linkKey).toEqual(link.material.linkKey);
    await expect(shareDirectory(link.root, [context])).resolves.toMatchObject({
      wrappers: [expect.any(Uint8Array)],
    });

    const redirected = { ...context, rootNodeId: other.nodeId };
    await expect(reveal(redirected)).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    await expect(shareDirectory(other, [redirected])).rejects.toThrow();
  });

  it("adds an item only to a share whose folder contains it", async () => {
    const shared = await folderPlan("Shared");
    const inside = await folderPlan("Inside", shared.nodeId);
    const deeper = await folderPlan("Deeper", inside.nodeId);
    const outside = await folderPlan("Outside");
    const link = await shareByLink(shared);
    const context = contextFor(link);

    await expect(shareDirectory(deeper, [context])).resolves.toBeTruthy();
    await expect(shareDirectory(outside, [context])).rejects.toMatchObject({
      code: "OUTSIDE_SHARE",
    });
    // One share that covers the item does not vouch for another.
    const own = await shareByLink(outside);
    await expect(
      shareDirectory(outside, [contextFor(own), context]),
    ).rejects.toMatchObject({ code: "OUTSIDE_SHARE" });
  });

  it("follows an item that was moved out of the shared folder", async () => {
    const shared = await folderPlan("Shared");
    const created = await encryptNode({
      parentId: shared.nodeId,
      entryType: "folder",
      name: "Travels",
    });
    const before = await ownerPlan(vault, created.complete, "folder");
    const context = contextFor(await shareByLink(shared));
    await shareDirectory(before, [context]);

    const moved = await send<VaultRenameResult>({
      type: "moveNode",
      input: { plan: before, parentId: null },
    });
    const after = await ownerPlan(
      vault,
      created.complete,
      "folder",
      moved.record,
    );
    // The older record is still valid, but it no longer says where it is,
    // whether or not the new one has been read back.
    for (const plan of [before, after, before]) {
      await send({ type: "openPlan", plan });
      for (const claimed of [before, after]) {
        await expect(shareDirectory(claimed, [context])).rejects.toMatchObject({
          code: "OUTSIDE_SHARE",
        });
      }
    }
    // Nor does it bring the item into a new share of its former folder.
    const plans = [
      sharePlan(shared, null, 0),
      sharePlan(before, shared.nodeId, 1),
    ];
    await expect(
      sendForWrappers({
        type: "createShareLinkMaterial",
        input: {
          shareId: `shr_${toBase64Url(randomBytes(18))}`,
          rootNodeId: shared.nodeId,
          senderId: "usr_owner",
          nodes: plans.map((plan) => plan.snapshot),
          plans,
        },
      }),
    ).rejects.toMatchObject({ code: "OUTSIDE_SHARE" });
  });

  it("leaves an item where it was when its move fails", async () => {
    const shared = await folderPlan("Shared");
    const item = await folderPlan("Travels", shared.nodeId);
    const context = contextFor(await shareByLink(shared));
    const moved = await send<VaultRenameResult>({
      type: "moveNode",
      input: { plan: item, parentId: null },
    });
    const forget = (recordVersion: number) =>
      send({ type: "forgetMove", nodeId: item.nodeId, recordVersion });

    // Only the move that failed is taken back.
    await forget(moved.recordVersion + 1);
    await expect(shareDirectory(item, [context])).rejects.toMatchObject({
      code: "OUTSIDE_SHARE",
    });
    await forget(moved.recordVersion);
    await expect(shareDirectory(item, [context])).rejects.toMatchObject({
      code: "PLACEMENT_REQUIRED",
      message: expect.stringMatching(new RegExp(`:${item.nodeId}$`, "u")),
    });
    await send({ type: "openPlan", plan: item });
    await expect(shareDirectory(item, [context])).resolves.toBeTruthy();
  });

  it("shares only items whose own record puts them in the folder", async () => {
    const shared = await folderPlan("Shared");
    const inside = await folderPlan("Inside", shared.nodeId);
    const outside = await folderPlan("Outside");
    const create = (plans: ReturnType<typeof sharePlan>[]) =>
      sendForWrappers<VaultShareLinkMaterialResult>({
        type: "createShareLinkMaterial",
        input: {
          shareId: `shr_${toBase64Url(randomBytes(18))}`,
          rootNodeId: shared.nodeId,
          senderId: "usr_owner",
          nodes: plans.map((plan) => plan.snapshot),
          plans,
        },
      });

    await expect(
      create([sharePlan(shared, null, 0), sharePlan(inside, shared.nodeId, 1)]),
    ).resolves.toMatchObject({ wrappers: { length: 2 } });
    await expect(
      create([
        sharePlan(shared, null, 0),
        sharePlan(outside, shared.nodeId, 1),
      ]),
    ).rejects.toMatchObject({ code: "OUTSIDE_SHARE" });
  });
});

describe("owner keys from earlier versions", () => {
  it("still show their link, and are used for sharing once they name the item", async () => {
    const shared = await folderPlan("Shared");
    const link = await shareByLink(shared);
    const earlier = contextFor(link, await earlierOwnerKey(link));
    const rootWrapper = toBase64Url(link.material.wrappers[0]);

    expect((await reveal(earlier)).linkKey).toEqual(link.material.linkKey);
    await expect(shareDirectory(shared, [earlier])).rejects.toMatchObject({
      code: "SHARE_KEY_UNBOUND",
    });

    const bound = await send<VaultShareOwnerKey>({
      type: "bindShareKey",
      input: { ...earlier, rootPlan: shared, rootWrapper },
    });
    expect(bound.ciphertext).toHaveLength(49);
    const context = contextFor(link, bound);
    expect((await reveal(context)).linkKey).toEqual(link.material.linkKey);
    await expect(shareDirectory(shared, [context])).resolves.toBeTruthy();
  });

  it("are never tied to an item the share key does not hold", async () => {
    const link = await shareByLink(await folderPlan("Shared"));
    const target = await folderPlan("Private");
    const earlier = {
      ...contextFor(link, await earlierOwnerKey(link)),
      rootNodeId: target.nodeId,
    };
    const wrapper = decodeWrapper(link.material.wrappers[0]);
    const bind = (rootWrapper: Uint8Array) =>
      send({
        type: "bindShareKey",
        input: {
          ...earlier,
          rootPlan: target,
          rootWrapper: toBase64Url(rootWrapper),
        },
      });

    await expect(bind(link.material.wrappers[0])).rejects.toThrow(
      "does not belong to this share",
    );
    await expect(
      bind(encodeWrapper({ ...wrapper, nodeId: target.nodeId })),
    ).rejects.toThrow();
  });

  it("are not tied to an item that has left the shared folder", async () => {
    const shared = await folderPlan("Shared");
    const created = await encryptNode({
      parentId: shared.nodeId,
      entryType: "folder",
      name: "Drafts",
    });
    const before = await ownerPlan(vault, created.complete, "folder");
    const link = await shareByLink(shared);
    const { wrappers } = await shareDirectory(before, [contextFor(link)]);
    const moved = await send<VaultRenameResult>({
      type: "moveNode",
      input: { plan: before, parentId: null },
    });
    const after = await ownerPlan(
      vault,
      created.complete,
      "folder",
      moved.record,
    );

    await expect(
      send({
        type: "bindShareKey",
        input: {
          ...contextFor(link, await earlierOwnerKey(link)),
          rootNodeId: after.nodeId,
          rootPlan: after,
          rootWrapper: toBase64Url(wrappers[0]),
        },
      }),
    ).rejects.toThrow("does not belong to this share");
  });
});

describe("people a folder is shared with", () => {
  async function shareWith(
    recipient: VaultShareRecipient,
  ): Promise<VaultShareMaterialResult> {
    const root = await folderPlan("Shared");
    const plans = [sharePlan(root, null, 0)];
    return sendForWrappers<VaultShareMaterialResult>({
      type: "createShareMaterial",
      input: {
        shareId: `shr_${toBase64Url(randomBytes(18))}`,
        rootNodeId: root.nodeId,
        senderId: "usr_owner",
        recipient,
        nodes: plans.map((plan) => plan.snapshot),
        plans,
      },
    });
  }

  async function accept(contact: VaultShareRecipient): Promise<string> {
    const { signature } = await request({ type: "acceptContact", contact });
    return signature as string;
  }

  function contactOf(userId: string, owner: TestVault): VaultShareRecipient {
    const { identity } = owner.material;
    return {
      userId,
      username: "Friend",
      keyVersion: identity.keyVersion,
      x25519PublicKey: identity.x25519PublicKey,
      ed25519PublicKey: identity.ed25519PublicKey,
      fingerprintSha256: identity.fingerprintSha256,
      acceptanceSignature: null,
    };
  }

  it("read the fingerprint to compare from their own unlocked keys", async () => {
    await expect(request({ type: "ownKeyFingerprint" })).resolves.toMatchObject(
      { fingerprint: vault.material.identity.fingerprintSha256 },
    );
    await send({ type: "lock" });
    await expect(request({ type: "ownKeyFingerprint" })).rejects.toThrow();
  });

  it("receive a key only when this vault confirmed theirs", async () => {
    const [friend, stranger] = [await createVault(), await createVault()];
    await send({
      type: "unlock",
      password: TEST_PASSWORD,
      material: vault.material,
    });
    const contact = contactOf("usr_friend", friend);

    await expect(shareWith(contact)).rejects.toMatchObject({
      code: "CONTACT_UNCONFIRMED",
      message: expect.stringMatching(/:usr_friend$/u),
    });

    const acceptanceSignature = await accept(contact);
    const accepted = { ...contact, acceptanceSignature };
    await expect(shareWith(accepted)).resolves.toMatchObject({
      envelopes: { length: 1 },
    });

    // Names are the same in upper and lower case.
    await expect(
      shareWith({ ...accepted, username: "friend" }),
    ).resolves.toBeTruthy();

    // Neither other keys nor another person can use the confirmation, and it
    // does not stand in for someone with another name.
    const swapped = contactOf("usr_friend", stranger);
    for (const recipient of [
      { ...swapped, acceptanceSignature },
      { ...accepted, userId: "usr_stranger" },
      { ...accepted, username: "alice" },
    ]) {
      await expect(shareWith(recipient)).rejects.toMatchObject({
        code: "CONTACT_UNCONFIRMED",
      });
    }
    await expect(
      shareWith({ ...accepted, x25519PublicKey: swapped.x25519PublicKey }),
    ).rejects.toThrow();

    // A confirmation made by another vault counts for nothing here.
    await send({
      type: "unlock",
      password: TEST_PASSWORD,
      material: stranger.material,
    });
    const foreign = await accept(contact);
    await send({
      type: "unlock",
      password: TEST_PASSWORD,
      material: vault.material,
    });
    await expect(
      shareWith({ ...contact, acceptanceSignature: foreign }),
    ).rejects.toMatchObject({ code: "CONTACT_UNCONFIRMED" });
  }, 60_000);
});

describe("the account's own items", () => {
  it("open only when this vault signed them", async () => {
    const own = await folderPlan("Mine");
    await expect(send({ type: "openPlan", plan: own })).resolves.toMatchObject({
      manifest: { name: "Mine" },
    });

    const other = await createVault();
    const foreign = await ownerPlan(
      other,
      (
        await encryptNode({
          parentId: null,
          entryType: "folder",
          name: "Planted",
        })
      ).complete,
      "folder",
    );
    await send({
      type: "unlock",
      password: TEST_PASSWORD,
      material: vault.material,
    });
    await expect(
      send({ type: "openPlan", plan: foreign }),
    ).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
      message: "This item was not signed by your vault.",
    });
    // The signature is checked against the vault's key, not the one supplied.
    await expect(
      send({
        type: "openPlan",
        plan: {
          ...foreign,
          signerEd25519PublicKey: vault.material.identity.ed25519PublicKey,
        },
      }),
    ).rejects.toThrow("signature is invalid");
    expect(
      concatBytes(fromBase64Url(foreign.signerEd25519PublicKey)),
    ).not.toEqual(fromBase64Url(vault.material.identity.ed25519PublicKey));
  }, 60_000);
});
