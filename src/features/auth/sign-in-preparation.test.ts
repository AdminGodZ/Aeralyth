import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountAuthInfo } from "@/features/auth/auth-api";
import {
  arrivedWhole,
  PREPARED_ACCOUNT_MAX_AGE_MS,
  SignInPreparation,
  TYPING_PAUSE_MS,
} from "@/features/auth/sign-in-preparation";

const infoOf = (username: string): AccountAuthInfo => ({
  authVersion: 1,
  salt: `salt-${username}`,
  passwordSalt: `password-salt-${username}`,
});
const proofOf = (
  username: string,
  password: string,
  info: AccountAuthInfo,
) => ({
  credential: `${username}/${password}/${info.salt}`,
  passwordCredential: `${password}/${info.passwordSalt}`,
  passwordSalt: info.passwordSalt,
});

function setup() {
  let time = 0;
  const fetchInfo = vi.fn(async (username: string) => infoOf(username));
  const derive = vi.fn(
    async (username: string, password: string, info: AccountAuthInfo) =>
      proofOf(username, password, info),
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
    preparation.prepareProof("tim", "secret");
    preparation.prepareProof("tim", "secret");

    const info = await preparation.accountInfo("tim");
    expect(info).toEqual(infoOf("tim"));
    expect(await preparation.accountProof("tim", "secret", info)).toEqual(
      proofOf("tim", "secret", info),
    );
    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it("does the work on submit when nothing was prepared", async () => {
    const { preparation, fetchInfo, derive } = setup();

    const info = await preparation.accountInfo("tim");
    await preparation.accountProof("tim", "secret", info);

    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it("never uses a proof for another account, password or salt", async () => {
    const { preparation } = setup();
    preparation.prepareProof("tim", "secret");

    expect(await preparation.accountInfo("ada")).toEqual(infoOf("ada"));
    const info = infoOf("tim");
    const attempts: [string, string, AccountAuthInfo][] = [
      ["ada", "secret", infoOf("ada")],
      ["tim", "other", info],
      ["tim", "secret", { ...info, salt: "rotated" }],
      ["tim", "secret", { ...info, passwordSalt: "rotated" }],
      ["tim", "secret", { authVersion: 2, salt: info.salt }],
    ];
    for (const attempt of attempts) {
      expect(await preparation.accountProof(...attempt)).toEqual(
        proofOf(...attempt),
      );
    }
  });

  it("skips deriving for a password replaced while the salt was fetched", async () => {
    const { preparation, derive } = setup();
    preparation.prepareProof("tim", "first");
    preparation.prepareProof("tim", "second");

    const attempt = ["tim", "second", infoOf("tim")] as const;
    expect(await preparation.accountProof(...attempt)).toEqual(
      proofOf(...attempt),
    );
    expect(derive.mock.calls.map(([, password]) => password)).toEqual([
      "second",
    ]);
  });

  it("repeats a failed preparation and reports the submit's own failure", async () => {
    const { preparation, fetchInfo } = setup();
    fetchInfo.mockRejectedValueOnce(new Error("offline"));
    preparation.prepareProof("tim", "secret");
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
  describe("while a password is typed", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    const type = async (
      { preparation }: ReturnType<typeof setup>,
      password: string,
    ) => {
      for (let length = 1; length <= password.length; length++) {
        preparation.prepareAfterPause("tim", password.slice(0, length));
        await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS - 1);
      }
    };

    it("derives once typing stops, and not for a part of it", async () => {
      const started = setup();
      const { preparation, derive } = started;
      await type(started, "long secret");
      expect(derive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(derive).toHaveBeenCalledTimes(1);

      const info = await preparation.accountInfo("tim");
      await preparation.accountProof("tim", "long secret", info);
      expect(derive).toHaveBeenCalledTimes(1);
    });

    it("leaves a submit that comes first to itself", async () => {
      const started = setup();
      const { preparation, derive } = started;
      await type(started, "long secret");
      const info = await preparation.accountInfo("tim");
      await preparation.accountProof("tim", "long secret", info);
      await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
      expect(derive).toHaveBeenCalledTimes(1);
    });

    it("does not prepare too short a password or without end", async () => {
      const { preparation, derive } = setup();
      const pauseAfter = async (password: string) => {
        preparation.prepareAfterPause("tim", password);
        await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
      };
      await pauseAfter("seven c");
      expect(derive).not.toHaveBeenCalled();
      for (let count = 0; count < 5; count++)
        await pauseAfter(`long secret ${count}`);
      expect(derive).toHaveBeenCalledTimes(3);
      preparation.clear();
      await pauseAfter("long secret");
      expect(derive).toHaveBeenCalledTimes(4);
    });
  });

  it("tells a filled or pasted value from typing", () => {
    expect(arrivedWhole("", "correct horse")).toBe(true);
    expect(arrivedWhole("", "c")).toBe(false);
    expect(arrivedWhole("correct", "correct ")).toBe(false);
    expect(arrivedWhole("correct horse", "correct")).toBe(false);
  });
});
