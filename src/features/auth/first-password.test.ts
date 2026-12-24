import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  chooseFirstPassword,
  FirstPasswordSavedError,
  firstPasswordProblem,
  needsFirstPassword,
} from "@/features/auth/first-password";
import type { SignedIn } from "@/features/auth/sign-in";

const ATTEMPT = {
  username: "ada",
  password: "typed by an admin",
  remember: true,
  next: "/s/token",
};
const SIGNED_IN = {
  login: { csrfToken: "first-csrf" },
  proof: {
    credential: "temporary-credential",
    passwordCredential: "temporary-password-credential",
    passwordSalt: "temporary-salt",
  },
} as SignedIn;
const RENEWED = { csrfToken: "second-csrf", next: "/s/token" };

const requests: Array<{ url: string; init: RequestInit }> = [];
let changeAnswer: () => Response;
let loginAnswer: () => Response;
const client = {
  deriveAuthCredential: vi.fn(
    async (_username: string, password: string, salt: string) =>
      `${password}/${salt}`,
  ),
  derivePasswordCredential: vi.fn(
    async (password: string, salt: string) => `${password}/${salt}`,
  ),
};

beforeEach(() => {
  requests.length = 0;
  vi.clearAllMocks();
  changeAnswer = () => new Response(null, { status: 204 });
  loginAnswer = () => Response.json(RENEWED);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return url === "/api/vault/change-one-password"
        ? changeAnswer()
        : loginAnswer();
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("needsFirstPassword", () => {
  it("holds for a password someone else typed until there is a vault", () => {
    const user = { passwordChangeRequired: true, vaultConfigured: false };
    expect(needsFirstPassword(user)).toBe(true);
    expect(needsFirstPassword({ ...user, vaultConfigured: true })).toBe(false);
    expect(needsFirstPassword({ ...user, passwordChangeRequired: false })).toBe(
      false,
    );
    expect(needsFirstPassword({ vaultConfigured: false })).toBe(false);
  });
});

describe("firstPasswordProblem", () => {
  it("takes a confirmed new password of the usual length", () => {
    const temporary = "typed by an admin";
    expect(
      firstPasswordProblem("my own password", "my own password", temporary),
    ).toBeNull();
    expect(
      firstPasswordProblem("my own password", "my own passwort", temporary),
    ).toBe("The passwords do not match.");
    for (const password of ["too short", "\u00f6".repeat(65)]) {
      expect(firstPasswordProblem(password, password, temporary)).toBe(
        "Use a password between 12 and 128 bytes.",
      );
    }
    expect(firstPasswordProblem(temporary, temporary, temporary)).toBe(
      "Choose a password different from the temporary one.",
    );
  });
});

describe("chooseFirstPassword", () => {
  it("changes the password and returns a session of the new one", async () => {
    const renewed = await chooseFirstPassword(
      ATTEMPT,
      SIGNED_IN,
      "my own password",
      client,
    );

    const bodies = requests.map(({ init }) => JSON.parse(String(init.body)));
    expect(requests.map(({ url }) => url)).toEqual([
      "/api/vault/change-one-password",
      "/api/auth/login-json",
    ]);
    expect(new Headers(requests[0].init.headers).get("X-CSRF-Token")).toBe(
      "first-csrf",
    );
    const { newSalt, newCredential } = bodies[0];
    expect(bodies[0]).toEqual({
      currentCredential: "temporary-credential",
      currentPasswordCredential: "temporary-password-credential",
      newAuthVersion: 2,
      newCredential,
      newSalt,
    });
    expect(newSalt).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newCredential).toBe(`my own password/${newSalt}`);
    expect(bodies[1]).toEqual({
      username: "ada",
      passwordCredential: newCredential,
      passwordSalt: newSalt,
      remember: true,
      next: "/s/token",
    });
    // What creates the vault afterwards.
    expect(renewed).toEqual({
      login: RENEWED,
      proof: { passwordCredential: newCredential, passwordSalt: newSalt },
    });
  });

  it("does not sign in again when the change was refused", async () => {
    changeAnswer = () =>
      new Response("current password is incorrect", { status: 400 });
    await expect(
      chooseFirstPassword(ATTEMPT, SIGNED_IN, "my own password", client),
    ).rejects.toThrow("current password is incorrect");
    expect(requests).toHaveLength(1);
  });

  it("says that the new password counts when only the sign-in failed", async () => {
    loginAnswer = () => new Response("busy", { status: 503 });
    await expect(
      chooseFirstPassword(ATTEMPT, SIGNED_IN, "my own password", client),
    ).rejects.toBeInstanceOf(FirstPasswordSavedError);
  });
});
