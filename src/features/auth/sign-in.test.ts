import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const derive = vi.fn(
  async (username: string, _password: string, salt: string) =>
    `credential/${username}/${salt}`,
);

function bodyOf(url: string): Record<string, unknown> {
  const request = requests.find((entry) => entry.url === url);
  return JSON.parse(String(request?.init?.body));
}

beforeEach(() => {
  requests.length = 0;
  derive.mockClear();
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
  it.each([
    { authVersion: 1, salt: "salt" },
    { authVersion: 0, salt: "salt" },
    { authVersion: 2, salt: "salt" },
    { authVersion: null, salt: "salt", legacyPassword: true },
    { salt: "salt" },
  ])(
    "sends only the derived credential when the API answers %j",
    async (answer) => {
      info = answer;
      for (const status of [200, 401]) {
        requests.length = 0;
        loginStatus = status;
        const signingIn = signIn(
          ATTEMPT,
          new SignInPreparation(getAccountAuthInfo, derive),
        );
        if (status === 200) {
          expect(await signingIn).toEqual({
            login: LOGIN,
            credential: "credential/tim/salt",
          });
        } else {
          await expect(signingIn).rejects.toThrow(INVALID_CREDENTIALS_MESSAGE);
        }

        expect(requests.map(({ url }) => url)).toEqual([
          "/api/auth/info?username=tim",
          "/api/auth/login-json",
        ]);
        expect(bodyOf("/api/auth/login-json")).toEqual({
          username: "tim",
          credential: "credential/tim/salt",
          remember: true,
          next: "/s/token",
        });
        expect(JSON.stringify(requests)).not.toContain(PASSWORD);
      }
    },
  );

  it("adds one request and no derivation to a prepared sign-in", async () => {
    const preparation = new SignInPreparation(getAccountAuthInfo, derive);
    preparation.prepareCredential("tim", PASSWORD);
    await vi.waitFor(() => expect(derive).toHaveBeenCalledTimes(1));
    expect(requests).toHaveLength(1);

    await signIn(ATTEMPT, preparation);

    expect(derive).toHaveBeenCalledTimes(1);
    expect(requests.map(({ url }) => url)).toEqual([
      "/api/auth/info?username=tim",
      "/api/auth/login-json",
    ]);
  });
});

describe("signInWithOlderAccount", () => {
  it("enrolls the account right after the sign-in", async () => {
    const { login, credential } = await signInWithOlderAccount(ATTEMPT, derive);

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
      credential,
      salt: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
    });
    expect(credential).toBe(`credential/tim/${enrollment.salt}`);
    expect(derive).toHaveBeenCalledTimes(1);
  });

  it("makes a new salt for every account it moves over", async () => {
    const first = await signInWithOlderAccount(ATTEMPT, derive);
    const second = await signInWithOlderAccount(ATTEMPT, derive);
    expect(first.credential).not.toBe(second.credential);
  });

  it("stops at a refused sign-in", async () => {
    loginStatus = 401;
    await expect(signInWithOlderAccount(ATTEMPT, derive)).rejects.toThrow(
      INVALID_CREDENTIALS_MESSAGE,
    );
    expect(requests.map(({ url }) => url)).toEqual(["/api/auth/login-json"]);
  });
});
