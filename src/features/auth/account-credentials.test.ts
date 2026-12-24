import { describe, expect, it, vi } from "vitest";

import {
  createCredential,
  preparePasswordChange,
  proofOf,
  provePassword,
  vaultPasswordSalt,
} from "@/features/auth/account-credentials";
import type {
  VaultPasswordRewrapPayload,
  VaultUnlockMaterial,
} from "@/features/vault/protocol";

function source() {
  return {
    deriveAuthCredential: vi.fn(
      async (username: string, password: string, salt: string) =>
        `first:${username}:${password}:${salt}`,
    ),
    derivePasswordCredential: vi.fn(
      async (password: string, salt: string) => `second:${password}:${salt}`,
    ),
  };
}

describe("provePassword", () => {
  it("proves the password for both versions while both exist", async () => {
    const client = source();
    await expect(
      provePassword(client, "casey", "secret", {
        authVersion: 1,
        salt: "old",
        passwordSalt: "vault",
      }),
    ).resolves.toEqual({
      credential: "first:casey:secret:old",
      passwordCredential: "second:secret:vault",
      passwordSalt: "vault",
    });
    expect(client.derivePasswordCredential).toHaveBeenCalledWith(
      "secret",
      "vault",
      { keep: true },
    );
  });

  it("leaves the first version out once no account uses it", async () => {
    const client = source();
    await expect(
      provePassword(client, "casey", "secret", {
        authVersion: 2,
        salt: "vault",
      }),
    ).resolves.toEqual({
      passwordCredential: "second:secret:vault",
      passwordSalt: "vault",
    });
    expect(client.deriveAuthCredential).not.toHaveBeenCalled();
  });

  it("signs in to a server that only knows the first version", async () => {
    const client = source();
    await expect(
      provePassword(client, "casey", "secret", { authVersion: 1, salt: "old" }),
    ).resolves.toEqual({ credential: "first:casey:secret:old" });
    expect(client.derivePasswordCredential).not.toHaveBeenCalled();
  });
});

describe("vaultPasswordSalt", () => {
  it("is the salt the server names for the second version", () => {
    expect(vaultPasswordSalt({ authVersion: 2, salt: "a" })).toBe("a");
    expect(
      vaultPasswordSalt({ authVersion: 1, salt: "a", passwordSalt: "b" }),
    ).toBe("b");
    expect(vaultPasswordSalt({ salt: "a" })).toBeUndefined();
  });
});

describe("createCredential", () => {
  it("makes a new salt for every password", async () => {
    const client = source();
    const first = await createCredential(client, "casey", "secret", {
      version: 1,
    });
    const second = await createCredential(client, "casey", "secret", {
      version: 1,
    });
    expect(first.salt).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    expect(second.salt).not.toBe(first.salt);
    expect(first.credential).toBe(`first:casey:secret:${first.salt}`);
  });

  it("does not involve the name in the second version", async () => {
    const client = source();
    const created = await createCredential(client, "casey", "secret", {
      version: 2,
      keep: true,
    });
    expect(created).toEqual({
      authVersion: 2,
      credential: `second:secret:${created.salt}`,
      salt: created.salt,
    });
    expect(client.derivePasswordCredential).toHaveBeenCalledWith(
      "secret",
      created.salt,
      { keep: true },
    );
  });
});

describe("preparePasswordChange", () => {
  const change = {
    username: "casey",
    currentPassword: "old secret",
    newPassword: "new secret",
    info: { authVersion: 1, salt: "old", passwordSalt: "vault" },
  };
  const material = { vaultVersion: 1 } as unknown as VaultUnlockMaterial;

  it("proves the current password for both versions and re-wraps the vault", async () => {
    const rewrapped = { expectedVaultVersion: 1 } as VaultPasswordRewrapPayload;
    const client = {
      ...source(),
      rewrapPassword: vi.fn(async () => rewrapped),
    };
    const { change: body, created } = await preparePasswordChange(client, {
      ...change,
      vault: material,
    });
    expect(body).toMatchObject({
      currentCredential: "first:casey:old secret:old",
      currentPasswordCredential: "second:old secret:vault",
      newAuthVersion: created.authVersion,
      newCredential: created.credential,
      newSalt: created.salt,
      vault: rewrapped,
    });
    expect(client.rewrapPassword).toHaveBeenCalledWith(
      "old secret",
      "new secret",
      material,
      created.authVersion === 2 ? created.salt : undefined,
    );
  });

  it("keeps nothing in the worker for an account without a vault", async () => {
    const client = { ...source(), rewrapPassword: vi.fn() };
    await preparePasswordChange(client, { ...change, vault: null });
    expect(client.rewrapPassword).not.toHaveBeenCalled();
    for (const call of client.derivePasswordCredential.mock.calls) {
      expect(call[2 as never]).toEqual({ keep: false });
    }
  });
});

describe("proofOf", () => {
  it("signs in with the version the password was stored with", () => {
    expect(proofOf({ authVersion: 1, credential: "a", salt: "s" })).toEqual({
      credential: "a",
    });
    expect(proofOf({ authVersion: 2, credential: "a", salt: "s" })).toEqual({
      passwordCredential: "a",
      passwordSalt: "s",
    });
  });
});
