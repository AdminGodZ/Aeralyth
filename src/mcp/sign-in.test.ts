import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VaultWorkerPort } from "@/features/vault/vault-client";
import { AeralythSession } from "@/mcp/session";
import type { ToolDefinition } from "@/mcp/stdio-server";
import { createTools } from "@/mcp/tools";

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "another long password";
const USER_PASSWORD = "password for a new user";

/** A vault worker that derives credentials without any cryptography. */
function fakeWorker(): VaultWorkerPort {
  let answer: (event: { data?: unknown }) => void = () => undefined;
  const results: Record<string, object> = {
    deriveAuthCredential: { credential: "derived-credential" },
    derivePasswordCredential: { credential: "password-credential" },
    unlock: { result: { vaultVersion: 1, identityFingerprint: "AAAA" } },
    rewrapPassword: { result: { payload: { passwordWrapper: "rewrapped" } } },
  };
  return {
    addEventListener: (type, listener) => {
      if (type === "message") answer = listener;
    },
    postMessage: (message) => {
      const { id, type } = message as { id: number; type: string };
      const result = { type, ...results[type] };
      queueMicrotask(() => answer({ data: { id, ok: true, result } }));
    },
    terminate: () => undefined,
  };
}

describe("signing in", () => {
  const sent: string[] = [];
  let info: unknown;
  let loginStatus: number;
  let session: AeralythSession;
  let tools: Map<string, ToolDefinition>;

  beforeEach(() => {
    sent.length = 0;
    loginStatus = 200;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      sent.push(
        [
          path,
          JSON.stringify([...new Headers(init?.headers)]),
          String(init?.body ?? ""),
        ].join("\n"),
      );
      if (path.startsWith("/api/auth/info")) return Response.json(info);
      if (path === "/api/auth/login-json") {
        if (loginStatus !== 200) {
          return new Response("refused", { status: loginStatus });
        }
        return Response.json({
          csrfToken: "csrf",
          next: "/files",
          user: {
            username: "user",
            vaultConfigured: true,
            onePasswordEnabled: true,
          },
        });
      }
      if (path === "/api/vault/unlock-material") {
        return Response.json({ identity: { fingerprintSha256: "AAAA" } });
      }
      return Response.json({});
    });
    session = new AeralythSession({
      origin: "http://vault.test",
      username: "user",
      password: async () => PASSWORD,
      startWorker: fakeWorker,
      log: () => undefined,
    });
    tools = new Map(createTools(session).map((tool) => [tool.name, tool]));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = (name: string, args: Record<string, unknown>) =>
    tools.get(name)?.handler(args, {
      signal: new AbortController().signal,
      progress: () => undefined,
    });

  const first = { credential: "derived-credential" };
  const second = {
    passwordCredential: "password-credential",
    passwordSalt: "vault",
  };

  it.each([
    [{ authVersion: 1, salt: "salt" }, first],
    [
      { authVersion: 1, salt: "salt", passwordSalt: "vault" },
      { ...first, ...second },
    ],
    [{ authVersion: 2, salt: "vault" }, second],
    [{ authVersion: 0, salt: "salt" }, first],
    [{ authVersion: null, salt: "salt", legacyPassword: true }, first],
    [{ salt: "salt" }, first],
  ])(
    "never sends a password when the server answers %j",
    async (answer, proof) => {
      info = answer;
      await call("admin_create_user", {
        username: "someone",
        password: USER_PASSWORD,
      });
      await call("change_password", { new_password: NEW_PASSWORD });
      // Signs in again, with the new password.
      await session.connect();

      const logins = sent.filter((request) => request.includes("login-json"));
      expect(logins).toHaveLength(2);
      for (const login of logins) {
        expect(JSON.parse(login.split("\n")[2])).toEqual({
          username: "user",
          ...proof,
          remember: false,
        });
      }
      const paths = sent.map((request) => request.split("\n")[0]);
      expect(paths).toContain("/api/admin/users/one-password");
      expect(paths).toContain("/api/vault/change-one-password");
      for (const request of sent) {
        for (const secret of [PASSWORD, NEW_PASSWORD, USER_PASSWORD]) {
          for (const form of [
            secret,
            encodeURIComponent(secret),
            Buffer.from(secret).toString("base64").replace(/=+$/u, ""),
          ]) {
            expect(request).not.toContain(form);
          }
        }
      }
    },
  );

  it("helps with a wrong password and with an older account alike", async () => {
    info = { authVersion: 1, salt: "salt" };
    loginStatus = 401;
    const failure = await session.connect().catch((error: Error) => error);
    expect(String(failure)).toMatch(
      /“user” failed: The username or password was not accepted\. Check .* may still use the older sign-in: sign in once in a browser/u,
    );
    expect(sent.join("\n")).not.toContain(PASSWORD);

    loginStatus = 429;
    await expect(session.connect()).rejects.toThrow("Too many login attempts");
  });
});
