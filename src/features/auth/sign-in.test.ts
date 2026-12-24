import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { provePassword } from "@/features/auth/account-credentials";
import {
  getAccountAuthInfo,
  INVALID_CREDENTIALS_MESSAGE,
} from "@/features/auth/auth-api";
import {
  type SignInAttempt,
  signIn,
  signInWithOlderAccount,
} from "@/features/auth/sign-in";
import { SignInPreparation } from "@/features/auth/sign-in-preparation";

const PASSWORD = "correct horse battery staple";
const ATTEMPT: SignInAttempt = {
  username: "tim",
  password: PASSWORD,
  remember: true,
  next: "/s/token",
};
const LOGIN = { user: { username: "tim" }, csrfToken: "csrf", next: "/files" };

const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
let info: unknown;
let loginStatus: number;

const client = {
  deriveAuthCredential: vi.fn(
    async (username: string, _password: string, salt: string) =>
      `credential/${username}/${salt}`,
  ),
  derivePasswordCredential: vi.fn(
    async (_password: string, salt: string) => `password-credential/${salt}`,
  ),
};
const newPreparation = () =>
  new SignInPreparation(getAccountAuthInfo, (username, password, answer) =>
    provePassword(client, username, password, answer),
  );

function bodyOf(url: string): Record<string, unknown> {
  const request = requests.find((entry) => entry.url === url);
  return JSON.parse(String(request?.init?.body));
}

beforeEach(() => {
  requests.length = 0;
  vi.clearAllMocks();
  info = { authVersion: 1, salt: "salt" };
  loginStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.startsWith("/api/auth/info")) return Response.json(info);
      if (url === "/api/auth/login-json") {
        return loginStatus === 200
          ? Response.json(LOGIN)
          : new Response("invalid username or password", {
              status: loginStatus,
            });
      }
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("signIn", () => {
  const first = { credential: "credential/tim/salt" };
  const second = (salt: string) => ({
    passwordCredential: `password-credential/${salt}`,
    passwordSalt: salt,
  });
  it.each([
    [{ authVersion: 1, salt: "salt" }, first],
    [
      { authVersion: 1, salt: "salt", passwordSalt: "other" },
      { ...first, ...second("other") },
    ],
    [{ authVersion: 2, salt: "salt" }, second("salt")],
    [{ authVersion: 0, salt: "salt" }, first],
    [{ authVersion: null, salt: "salt", legacyPassword: true }, first],
    [{ salt: "salt" }, first],
  ])(
    "sends only derived credentials when the API answers %j",
    async (answer, proof) => {
      info = answer;
      for (const status of [200, 401]) {
        requests.length = 0;
        loginStatus = status;
        const signingIn = signIn(ATTEMPT, newPreparation());
        if (status === 200) {
          expect(await signingIn).toEqual({ login: LOGIN, proof });
        } else {
          await expect(signingIn).rejects.toThrow(INVALID_CREDENTIALS_MESSAGE);
        }

        expect(requests.map(({ url }) => url)).toEqual([
          "/api/auth/info?username=tim",
          "/api/auth/login-json",
        ]);
        expect(bodyOf("/api/auth/login-json")).toEqual({
          ...proof,
          username: "tim",
          remember: true,
          next: "/s/token",
        });
        expect(JSON.stringify(requests)).not.toContain(PASSWORD);
      }
    },
  );

  it("adds one request and no derivation to a prepared sign-in", async () => {
    const preparation = newPreparation();
    preparation.prepareProof("tim", PASSWORD);
    await vi.waitFor(() =>
      expect(client.deriveAuthCredential).toHaveBeenCalledTimes(1),
    );
    expect(requests).toHaveLength(1);

    await signIn(ATTEMPT, preparation);

    expect(client.deriveAuthCredential).toHaveBeenCalledTimes(1);
    expect(requests.map(({ url }) => url)).toEqual([
      "/api/auth/info?username=tim",
      "/api/auth/login-json",
    ]);
  });
});

describe("signInWithOlderAccount", () => {
  it("enrolls the account right after the sign-in", async () => {
    const { login, proof } = await signInWithOlderAccount(ATTEMPT, client);

    expect(login).toEqual(LOGIN);
    expect(requests.map(({ url }) => url)).toEqual([
      "/api/auth/login-json",
      "/api/auth/enroll-one-password",
    ]);
    expect(bodyOf("/api/auth/login-json")).toEqual({
      username: "tim",
      legacyPassword: PASSWORD,
      remember: true,
      next: "/s/token",
    });
    const enrollment = bodyOf("/api/auth/enroll-one-password");
    expect(enrollment).toEqual({
      currentPassword: PASSWORD,
      authVersion: 2,
      credential: proof.passwordCredential,
      salt: proof.passwordSalt,
    });
    expect(proof.passwordSalt).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(proof.passwordCredential).toBe(
      `password-credential/${enrollment.salt}`,
    );
    expect(client.derivePasswordCredential).toHaveBeenCalledTimes(1);
  });

  it("makes a new salt for every account it moves over", async () => {
    const first = await signInWithOlderAccount(ATTEMPT, client);
    const second = await signInWithOlderAccount(ATTEMPT, client);
    expect(first.proof).not.toEqual(second.proof);
  });

  it("stops at a refused sign-in", async () => {
    loginStatus = 401;
    await expect(signInWithOlderAccount(ATTEMPT, client)).rejects.toThrow(
      INVALID_CREDENTIALS_MESSAGE,
    );
    expect(requests.map(({ url }) => url)).toEqual(["/api/auth/login-json"]);
  });
});
