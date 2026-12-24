import sodium from "libsodium-wrappers-sumo";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  toBase64Url,
  type VaultUnlockMaterial,
} from "@/features/vault/protocol";
import type {
  VaultPasswordRewrapResult,
  VaultSetupResult,
  VaultUnlockResult,
} from "@/features/vault/vault-messages";
import {
  request,
  send,
  startVaultWorker,
  TEST_PASSWORD,
} from "@/features/vault/worker-test-harness";

const SALT = toBase64Url(new Uint8Array(16).fill(7));
const OTHER_SALT = toBase64Url(new Uint8Array(16).fill(8));
const NEW_PASSWORD = "another horse battery staple";

let calculations: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  await sodium.ready;
  calculations = vi.spyOn(sodium, "crypto_pwhash");
  await startVaultWorker();
});

beforeEach(async () => {
  await request({ type: "lock" });
  calculations.mockClear();
});

async function credential(
  password: string,
  salt: string,
  keep = false,
): Promise<string> {
  const result = await request({
    type: "derivePasswordCredential",
    password,
    salt,
    keep,
  });
  return result.credential as string;
}

async function vaultWithSalt(salt: string): Promise<VaultUnlockMaterial> {
  return (await newVault(salt)).material;
}

async function newVault(
  salt: string,
): Promise<{ material: VaultUnlockMaterial; recoveryCode: string }> {
  const { payload, recoveryCode } = await send<VaultSetupResult>({
    type: "setup",
    password: TEST_PASSWORD,
    salt,
  });
  await request({ type: "lock" });
  calculations.mockClear();
  return {
    material: {
      formatVersion: payload.formatVersion,
      vaultVersion: 1,
      kdf: payload.kdf,
      passwordWrapper: payload.passwordWrapper,
      recoveryWrapper: payload.recoveryWrapper,
      identity: payload.identity,
      accountState: null,
    },
    recoveryCode,
  };
}

describe("the credential that comes with the vault key", () => {
  it("depends on the password and the salt alone", async () => {
    const first = await credential(TEST_PASSWORD, SALT);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    await expect(credential(TEST_PASSWORD, SALT)).resolves.toBe(first);
    await expect(credential(TEST_PASSWORD, OTHER_SALT)).resolves.not.toBe(
      first,
    );
    await expect(credential(NEW_PASSWORD, SALT)).resolves.not.toBe(first);
  });

  it("costs as much as opening the vault", async () => {
    await credential(TEST_PASSWORD, SALT);
    const [bytes, , , operations, memory] = calculations.mock.calls[0];
    expect([bytes, operations, memory]).toEqual([32, 3, 256 * 1024 * 1024]);
  });

  it("refuses a salt of another length", async () => {
    await expect(
      credential(TEST_PASSWORD, toBase64Url(new Uint8Array(8))),
    ).rejects.toThrow("parameters are invalid");
    expect(calculations).not.toHaveBeenCalled();
  });
});

describe("one calculation for signing in and opening the vault", () => {
  it("opens a vault that has the account's salt without a second one", async () => {
    const material = await vaultWithSalt(SALT);
    expect(material.kdf.salt).toBe(SALT);

    await credential(TEST_PASSWORD, SALT, true);
    await send<VaultUnlockResult>({
      type: "unlock",
      password: TEST_PASSWORD,
      material,
    });
    expect(calculations).toHaveBeenCalledTimes(1);

    // It served its purpose; nothing of the password stays behind.
    await send<VaultUnlockResult>({
      type: "unlock",
      password: TEST_PASSWORD,
      material,
    });
    expect(calculations).toHaveBeenCalledTimes(2);
  });

  it("calculates again for a vault with a salt of its own", async () => {
    const material = await vaultWithSalt(OTHER_SALT);
    await credential(TEST_PASSWORD, SALT, true);
    await send<VaultUnlockResult>({
      type: "unlock",
      password: TEST_PASSWORD,
      material,
    });
    expect(calculations).toHaveBeenCalledTimes(2);
  });

  it("never opens a vault with a calculation for another password", async () => {
    const material = await vaultWithSalt(SALT);
    await credential(TEST_PASSWORD, SALT, true);
    await expect(
      send({ type: "unlock", password: NEW_PASSWORD, material }),
    ).rejects.toMatchObject({ code: "INVALID_PASSWORD" });
  });

  it("changes a password with one calculation for each of the two", async () => {
    const material = await vaultWithSalt(SALT);
    await credential(TEST_PASSWORD, SALT, true);
    const next = await credential(NEW_PASSWORD, OTHER_SALT, true);
    const { payload } = await send<VaultPasswordRewrapResult>({
      type: "rewrapPassword",
      currentPassword: TEST_PASSWORD,
      newPassword: NEW_PASSWORD,
      material,
      newSalt: OTHER_SALT,
    });
    expect(calculations).toHaveBeenCalledTimes(2);
    expect(payload.kdf.salt).toBe(OTHER_SALT);

    const changed = {
      ...material,
      kdf: payload.kdf,
      passwordWrapper: payload.passwordWrapper,
    };
    await expect(credential(NEW_PASSWORD, OTHER_SALT, true)).resolves.toBe(
      next,
    );
    await send<VaultUnlockResult>({
      type: "unlock",
      password: NEW_PASSWORD,
      material: changed,
    });
  });

  it("forgets what it kept when the vault is locked", async () => {
    const material = await vaultWithSalt(SALT);
    await credential(TEST_PASSWORD, SALT, true);
    await request({ type: "lock" });
    await send<VaultUnlockResult>({
      type: "unlock",
      password: TEST_PASSWORD,
      material,
    });
    expect(calculations).toHaveBeenCalledTimes(2);
  });
});

describe("a vault that moves to the password of an older account", () => {
  // Accounts could have eight bytes once, and still sign in with them.
  const SHORT_PASSWORD = "8 bytes!";

  it.each(["rewrapPassword", "recover"] as const)(
    "accepts one from before the present minimum: %s",
    async (type) => {
      const { material, recoveryCode } = await newVault(SALT);
      const { payload } = await send<VaultPasswordRewrapResult>({
        ...(type === "recover"
          ? { type, recoveryCode }
          : { type, currentPassword: TEST_PASSWORD }),
        newPassword: SHORT_PASSWORD,
        material,
      });
      await request({ type: "lock" });
      await send<VaultUnlockResult>({
        type: "unlock",
        password: SHORT_PASSWORD,
        material: {
          ...material,
          // Recovery replaces both ways into the vault, which counts.
          vaultVersion: type === "recover" ? 2 : 1,
          kdf: payload.kdf,
          passwordWrapper: payload.passwordWrapper,
        },
      });
    },
  );
});
