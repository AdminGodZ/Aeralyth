import { describe, expect, it, vi } from "vitest";

import {
  arrivedWhole,
  PREPARED_ACCOUNT_MAX_AGE_MS,
  SignInPreparation,
} from "@/features/auth/sign-in-preparation";

function setup() {
  let time = 0;
  const fetchInfo = vi.fn(async (username: string) => ({
    authVersion: 1,
    salt: `salt-${username}`,
  }));
  const derive = vi.fn(
    async (username: string, password: string, salt: string) =>
      `${username}/${password}/${salt}`,
  );
  return {
    preparation: new SignInPreparation(fetchInfo, derive, () => time),
    fetchInfo,
    derive,
    advance(ms: number) {
      time += ms;
    },
  };
}

describe("SignInPreparation", () => {
  it("answers a submit from what was prepared", async () => {
    const { preparation, fetchInfo, derive } = setup();
    preparation.prepareAccount("tim");
    preparation.prepareCredential("tim", "secret");
    preparation.prepareCredential("tim", "secret");

    expect(await preparation.accountInfo("tim")).toEqual({
      authVersion: 1,
      salt: "salt-tim",
    });
    expect(
      await preparation.accountCredential("tim", "secret", "salt-tim"),
    ).toBe("tim/secret/salt-tim");
    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it("does the work on submit when nothing was prepared", async () => {
    const { preparation, fetchInfo, derive } = setup();

    await preparation.accountInfo("tim");
    await preparation.accountCredential("tim", "secret", "salt-tim");

    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it("never uses a credential for another account, password or salt", async () => {
    const { preparation } = setup();
    preparation.prepareCredential("tim", "secret");

    expect(await preparation.accountInfo("ada")).toMatchObject({
      salt: "salt-ada",
    });
    expect(
      await preparation.accountCredential("ada", "secret", "salt-ada"),
    ).toBe("ada/secret/salt-ada");
    expect(
      await preparation.accountCredential("tim", "other", "salt-tim"),
    ).toBe("tim/other/salt-tim");
    expect(
      await preparation.accountCredential("tim", "secret", "rotated"),
    ).toBe("tim/secret/rotated");
  });

  it("skips deriving for a password replaced while the salt was fetched", async () => {
    const { preparation, derive } = setup();
    preparation.prepareCredential("tim", "first");
    preparation.prepareCredential("tim", "second");

    expect(
      await preparation.accountCredential("tim", "second", "salt-tim"),
    ).toBe("tim/second/salt-tim");
    expect(derive.mock.calls.map(([, password]) => password)).toEqual([
      "second",
    ]);
  });

  it("repeats a failed preparation and reports the submit's own failure", async () => {
    const { preparation, fetchInfo } = setup();
    fetchInfo.mockRejectedValueOnce(new Error("offline"));
    preparation.prepareCredential("tim", "secret");
    expect(await preparation.accountInfo("tim")).toMatchObject({
      salt: "salt-tim",
    });

    preparation.clear();
    fetchInfo.mockRejectedValue(new Error("offline"));
    await expect(preparation.accountInfo("tim")).rejects.toThrow("offline");
  });

  it("asks again once prepared parameters are old or forgotten", async () => {
    const { preparation, fetchInfo, advance } = setup();
    preparation.prepareAccount("tim");
    advance(PREPARED_ACCOUNT_MAX_AGE_MS + 1);
    await preparation.accountInfo("tim");
    expect(fetchInfo).toHaveBeenCalledTimes(2);

    preparation.prepareAccount("tim");
    preparation.clear();
    await preparation.accountInfo("tim");
    expect(fetchInfo).toHaveBeenCalledTimes(4);
  });
});

describe("arrivedWhole", () => {
  it("tells a filled or pasted value from typing", () => {
    expect(arrivedWhole("", "correct horse")).toBe(true);
    expect(arrivedWhole("", "c")).toBe(false);
    expect(arrivedWhole("correct", "correct ")).toBe(false);
    expect(arrivedWhole("correct horse", "correct")).toBe(false);
  });
});
