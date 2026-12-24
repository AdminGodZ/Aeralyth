import { beforeEach, describe, expect, it, vi } from "vitest";

import { VaultWorkerError } from "@/features/vault/vault-client";

const api = vi.hoisted(() => ({
  abortVaultEpochRotation: vi.fn(),
  beginVaultEpochRotation: vi.fn(),
  createVaultShare: vi.fn(),
  getOwnedVaultShares: vi.fn(),
  getVaultIdentity: vi.fn(),
  getVaultSharePlan: vi.fn(),
  getVaultSharePreparationPlans: vi.fn(),
  publishVaultEpochRotation: vi.fn(),
  trustVaultIdentity: vi.fn(),
}));

vi.mock("@/features/vault/vault-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/vault/vault-api")>()),
  ...api,
}));

import type { VaultOperations } from "@/mcp/operations";
import type { AeralythSession, Connection } from "@/mcp/session";
import { VaultSharing } from "@/mcp/sharing";

const FINGERPRINT = "abcdEFGHijklMNOPqrstUVWXyz0123456789-_abcdE";
const identity = {
  userId: "usr_friend",
  username: "friend",
  keyVersion: 1,
  x25519PublicKey: "x25519",
  ed25519PublicKey: "ed25519",
  fingerprintSha256: FINGERPRINT,
  trustStatus: "pending",
  acceptanceSignature: null as string | null,
};
const share = {
  shareId: "shr_one",
  status: "active",
  pendingEpoch: null,
  pendingRevokedRecipientId: null,
  recipients: [
    { userId: "usr_friend", username: "friend" },
    { userId: "usr_other", username: "other" },
  ],
};
const unconfirmed = (userId: string) =>
  new VaultWorkerError(
    `Confirm this key first:${userId}`,
    "CONTACT_UNCONFIRMED",
  );

const client = {
  acceptContact: vi.fn(async () => "signature"),
  createShareMaterial: vi.fn(async (_input: { recipient: unknown }) => ({})),
  rotateShareMaterial: vi.fn(),
};
const connection = {
  client,
  csrfToken: "csrf",
  username: "owner",
  user: { id: "usr_owner" },
} as unknown as Connection;
const sharing = new VaultSharing(
  {} as AeralythSession,
  {
    resolve: async () => ({ id: "dir_docs", name: "Docs", path: "/Docs" }),
  } as unknown as VaultOperations,
);

function shareWith(fingerprint?: string) {
  return sharing.shareWithUser(
    connection,
    { path: "/Docs" },
    { username: "friend", fingerprint, progress: () => undefined },
  );
}

async function messageOf(work: Promise<unknown>): Promise<string> {
  const failure = await work.then(
    () => null,
    (cause: Error) => cause,
  );
  expect(failure).toBeInstanceOf(Error);
  const message = (failure as Error).message;
  // The caller has to get it from the person, not from here.
  expect(message.replace(/\s/gu, "")).not.toContain(FINGERPRINT);
  return message;
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getOwnedVaultShares.mockResolvedValue({ shares: [], hasMore: false });
  api.getVaultIdentity.mockResolvedValue(identity);
  api.getVaultSharePlan.mockResolvedValue({ nodes: [] });
  api.getVaultSharePreparationPlans.mockResolvedValue([]);
  api.abortVaultEpochRotation.mockResolvedValue(undefined);
  client.createShareMaterial.mockResolvedValue({});
});

describe("sharing with a person", () => {
  it("asks for the fingerprint without saying what it is", async () => {
    expect(await messageOf(shareWith())).toMatch(
      /not confirmed by this vault yet.*Ask them/u,
    );
    // An acceptance this vault did not sign is as good as none.
    api.getVaultIdentity.mockResolvedValue({
      ...identity,
      trustStatus: "accepted",
      acceptanceSignature: "forged",
    });
    client.createShareMaterial.mockRejectedValue(unconfirmed("usr_friend"));
    expect(await messageOf(shareWith())).toContain("Ask them");
    expect(api.createVaultShare).not.toHaveBeenCalled();
  });

  it("shares only with the person who was named", async () => {
    // The answer carries someone's confirmed keys, but not the ones asked for.
    api.getVaultIdentity.mockResolvedValue({
      ...identity,
      username: "mallory",
      acceptanceSignature: "signature",
    });
    expect(await messageOf(shareWith())).toContain("Nothing was shared");
    expect(await messageOf(shareWith(FINGERPRINT))).toContain(
      "Nothing was shared",
    );
    expect(client.createShareMaterial).not.toHaveBeenCalled();
    expect(api.trustVaultIdentity).not.toHaveBeenCalled();
  });

  it("refuses a fingerprint that does not match", async () => {
    expect(await messageOf(shareWith("something else"))).toContain(
      "does not match friend's key",
    );
    expect(client.acceptContact).not.toHaveBeenCalled();
    expect(api.trustVaultIdentity).not.toHaveBeenCalled();
  });

  it("signs a confirmed key and shares with it", async () => {
    const spaced = FINGERPRINT.match(/.{1,4}/gu)?.join(" ");
    await expect(shareWith(spaced)).resolves.toMatchObject({
      trusted: true,
      alreadyShared: false,
    });
    expect(api.trustVaultIdentity.mock.calls[0]?.slice(0, 3)).toEqual([
      "csrf",
      identity,
      "signature",
    ]);
    expect(
      client.createShareMaterial.mock.calls[0]?.[0].recipient,
    ).toMatchObject({ acceptanceSignature: "signature" });
    expect(api.createVaultShare).toHaveBeenCalledOnce();
  });

  it("confirms the key of someone who already has access", async () => {
    api.getOwnedVaultShares.mockResolvedValue({
      shares: [share],
      hasMore: false,
    });
    expect(await messageOf(shareWith())).toContain("already shared");
    await expect(shareWith(FINGERPRINT)).resolves.toMatchObject({
      trusted: true,
      alreadyShared: true,
    });
    expect(api.trustVaultIdentity).toHaveBeenCalledOnce();
    expect(api.createVaultShare).not.toHaveBeenCalled();
  });
});

describe("removing a person", () => {
  const { username: _name, trustStatus: _status, ...keys } = identity;
  const other = { ...keys, userId: "usr_other" };

  function removeFriend(retainedRecipients: unknown[]) {
    api.getOwnedVaultShares.mockResolvedValue({
      shares: [share],
      hasMore: false,
    });
    api.beginVaultEpochRotation.mockResolvedValue({
      pendingEpoch: 2,
      nodes: [],
      retainedRecipients,
    });
    return sharing.unshare(
      connection,
      { path: "/Docs" },
      { username: "friend", progress: () => undefined },
    );
  }

  it("gives the new key to everyone else who had access", async () => {
    client.rotateShareMaterial.mockResolvedValue({});
    await expect(removeFriend([other])).resolves.toMatchObject({
      recipient: "friend",
    });
    // The name is the one that was listed, for the confirmation to match.
    expect(client.rotateShareMaterial.mock.calls[0]?.[0].recipients).toEqual([
      { ...other, username: "other" },
    ]);
    expect(api.publishVaultEpochRotation).toHaveBeenCalledOnce();
  });

  it("ends every share of the item that has the person", async () => {
    client.rotateShareMaterial.mockResolvedValue({});
    const second = { ...share, shareId: "shr_two" };
    const without = {
      ...share,
      shareId: "shr_three",
      recipients: [{ userId: "usr_other", username: "other" }],
    };
    api.getOwnedVaultShares.mockResolvedValue({
      shares: [share, without, second],
      hasMore: false,
    });
    api.beginVaultEpochRotation.mockResolvedValue({
      pendingEpoch: 2,
      nodes: [],
      retainedRecipients: [other],
    });
    const remove = () =>
      sharing.unshare(
        connection,
        { path: "/Docs" },
        { username: "friend", progress: () => undefined },
      );
    await expect(remove()).resolves.toMatchObject({ recipient: "friend" });
    expect(
      api.publishVaultEpochRotation.mock.calls.map((call) => call[1]),
    ).toEqual(["shr_one", "shr_two"]);

    // One that fails is never passed over in silence.
    api.beginVaultEpochRotation
      .mockResolvedValueOnce({
        pendingEpoch: 2,
        nodes: [],
        retainedRecipients: [other],
      })
      .mockRejectedValueOnce(new Error("The server is busy."));
    expect(await messageOf(remove())).toContain("The server is busy.");
  });

  it("gives the new key to no one the server adds", async () => {
    for (const added of [
      { ...other, userId: "usr_friend" },
      { ...other, userId: "usr_stranger" },
      other,
    ]) {
      expect(await messageOf(removeFriend([other, added]))).toContain(
        "someone who should not have access",
      );
    }
    expect(client.rotateShareMaterial).not.toHaveBeenCalled();
    expect(api.publishVaultEpochRotation).not.toHaveBeenCalled();
    expect(api.abortVaultEpochRotation).toHaveBeenCalledTimes(3);
  });

  it("says whose key has to be confirmed first, and changes nothing", async () => {
    client.rotateShareMaterial.mockRejectedValue(unconfirmed("usr_other"));

    const message = await messageOf(removeFriend([other]));

    expect(message).toMatch(/^Nothing was changed\. Removing friend/u);
    expect(message).toContain("other's encryption key is not confirmed");
    expect(api.abortVaultEpochRotation).toHaveBeenCalledWith(
      "csrf",
      "shr_one",
      2,
    );
    expect(api.publishVaultEpochRotation).not.toHaveBeenCalled();
  });
});
