import { createHash } from "node:crypto";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VaultWorkerPort } from "@/features/vault/vault-client";
import { LocalAccess } from "@/mcp/local-access";
import { type PasswordSource, PasswordStore } from "@/mcp/password-store";
import { AeralythSession } from "@/mcp/session";
import type { ToolDefinition } from "@/mcp/stdio-server";
import { createTools } from "@/mcp/tools";

const PASSWORD = "correct horse battery staple";
const HOUR = 60 * 60 * 1000;

function credentialOf(password: string): string {
  return createHash("sha256").update(password).digest("base64url");
}

/** A vault worker whose credentials depend on the password alone. */
function fakeWorker(): VaultWorkerPort {
  let answer: (event: { data?: unknown }) => void = () => undefined;
  return {
    addEventListener: (type, listener) => {
      if (type === "message") answer = listener;
    },
    postMessage: (message) => {
      const { id, type, password } = message as {
        id: number;
        type: string;
        password?: string;
      };
      const results: Record<string, object> = {
        deriveAuthCredential: { credential: credentialOf(password ?? "") },
        derivePasswordCredential: { credential: credentialOf(password ?? "") },
        unlock: { result: { vaultVersion: 1, identityFingerprint: "AAAA" } },
        rewrapPassword: { result: { payload: { passwordWrapper: "new" } } },
      };
      const result = { type, ...results[type] };
      queueMicrotask(() => answer({ data: { id, ok: true, result } }));
    },
    terminate: () => undefined,
  };
}

/** Accounts and sessions as the API keeps them. */
class FakeApi {
  authVersion = 1;
  credential = credentialOf(PASSWORD);
  readonly requests: Array<{ path: string; body: string }> = [];
  readonly sessions = new Set<string>();
  readonly users: string[] = [];
  vaultConfigured = true;
  /** Stands in for the answer to a request, after or instead of doing it. */
  answer: (path: string, act: () => Response) => Response | Promise<Response> =
    (_path, act) => act();
  private count = 0;

  readonly fetch = async (path: string, init?: RequestInit) => {
    const body =
      init?.body instanceof FormData
        ? JSON.stringify([...init.body])
        : String(init?.body ?? "");
    this.requests.push({ path, body });
    init?.signal?.throwIfAborted();
    return this.answer(path, () => this.act(path, body));
  };

  sent(path: string) {
    return this.requests.filter((request) => request.path === path);
  }

  private act(path: string, body: string): Response {
    if (path.startsWith("/api/auth/info")) {
      return Response.json({ authVersion: this.authVersion, salt: "salt" });
    }
    if (path === "/api/auth/login-json") {
      const proof = JSON.parse(body);
      const credential =
        this.authVersion === 1 ? proof.credential : proof.passwordCredential;
      if (credential !== this.credential) {
        return new Response("refused", { status: 401 });
      }
      this.count += 1;
      const csrfToken = `csrf-${this.count}`;
      this.sessions.add(csrfToken);
      return Response.json({
        csrfToken,
        next: "/files",
        user: {
          username: "user",
          vaultConfigured: this.vaultConfigured,
          onePasswordEnabled: true,
        },
      });
    }
    if (path === "/api/auth/logout") {
      this.sessions.delete(new URLSearchParams(body).get("csrf_token") ?? "");
      return new Response(null, { status: 303, headers: { Location: "/" } });
    }
    if (path === "/api/vault/unlock-material") {
      return Response.json({ identity: { fingerprintSha256: "AAAA" } });
    }
    if (path === "/api/vault/change-one-password") {
      const change = JSON.parse(body);
      const current =
        this.authVersion === 1
          ? change.currentCredential
          : change.currentPasswordCredential;
      if (current !== this.credential) {
        return new Response("Wrong password", { status: 403 });
      }
      this.credential = change.newCredential;
      this.authVersion = change.newAuthVersion;
      this.sessions.clear();
      return Response.json({});
    }
    if (path === "/api/admin/users/one-password") {
      this.users.push(JSON.parse(body).credential);
      return Response.json({});
    }
    if (path === "/api/profile") {
      return new Response(null, {
        status: 303,
        headers: { Location: "/settings?profile=updated" },
      });
    }
    return Response.json({});
  }
}

let api: FakeApi;
let folder: string;
let saved: string;
let source: PasswordSource;
let logged: string[];

beforeEach(async () => {
  api = new FakeApi();
  folder = await mkdtemp(path.join(tmpdir(), "aeralyth-test-"));
  saved = PASSWORD;
  source = {
    read: async () => saved,
    save: async (password) => {
      saved = password;
    },
  };
  logged = [];
  vi.stubGlobal("fetch", api.fetch);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await rm(folder, { recursive: true, force: true });
});

/** A server process of the user, as far as the account is concerned. */
function startServer() {
  const passwordStore = new PasswordStore(source, folder, "vault\nuser");
  const session = new AeralythSession({
    origin: "http://vault.test",
    username: "user",
    password: () => passwordStore.read(),
    passwordStore,
    startWorker: fakeWorker,
    log: (message) => logged.push(message),
  });
  const newPasswordsFolder = path.join(folder, "passwords");
  const tools = new Map<string, ToolDefinition>(
    createTools(session, {
      passwordStore,
      newPasswordsFolder,
      localAccess: new LocalAccess({ home: folder }),
      lostAnswerWaitMs: 1,
    }).map((tool) => [tool.name, tool]),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`There is no tool ${name}.`);
    try {
      const { content } = await tool.handler(args, {
        signal: new AbortController().signal,
        progress: () => undefined,
      });
      return (content[0] as { text: string }).text;
    } catch (failure) {
      return `Error: ${(failure as Error).message}`;
    }
  };
  return { session, call, newPasswordsFolder };
}

const accountHas = (password: string) =>
  api.credential === credentialOf(password);
const keptFiles = async () =>
  (await readdir(folder)).filter((name) => name.startsWith("previous-"));

describe("change_password without a password", () => {
  it("saves a new one before the change and never shows it", async () => {
    const server = startServer();
    let savedBefore = "";
    api.answer = (route, act) => {
      if (route === "/api/vault/change-one-password") savedBefore = saved;
      return act();
    };
    const output = await server.call("change_password");
    expect(output).toMatch(/^Changed the password and saved the new one/u);
    expect(saved).toMatch(/^(?:\w{5}-){4}\w{5}$/u);
    expect(savedBefore).toBe(saved);
    expect(accountHas(saved)).toBe(true);
    expect(await keptFiles()).toEqual([]);
    for (const text of [output, ...logged, JSON.stringify(api.requests)]) {
      expect(text).not.toContain(saved);
      expect(text).not.toContain(PASSWORD);
    }
    // This server and one started later both go on.
    await server.session.connect();
    await startServer().session.connect();
  });

  it("changes nothing without a place to save it", async () => {
    source = { read: source.read };
    expect(await startServer().call("change_password")).toMatch(
      /^Error: This server has no place to save a new password, so nothing was changed/u,
    );
    source = {
      read: async () => saved,
      save: () => Promise.reject(new Error("The keychain is locked.")),
    };
    expect(await startServer().call("change_password")).toContain(
      "nothing was changed: The keychain is locked.",
    );
    expect(api.sent("/api/vault/change-one-password")).toEqual([]);
    expect(accountHas(PASSWORD)).toBe(true);
    expect(saved).toBe(PASSWORD);
  });

  it("puts the password before back when Aeralyth refuses", async () => {
    api.answer = (route, act) =>
      route === "/api/vault/change-one-password"
        ? new Response("The vault changed meanwhile.", { status: 409 })
        : act();
    const server = startServer();
    expect(await server.call("change_password")).toBe(
      "Error: The vault changed meanwhile.",
    );
    expect(saved).toBe(PASSWORD);
    expect(accountHas(PASSWORD)).toBe(true);
    expect(await keptFiles()).toEqual([]);
  });

  it("notices a change whose answer was lost", async () => {
    api.answer = (route, act) => {
      const response = act();
      if (route !== "/api/vault/change-one-password") return response;
      throw new TypeError("The connection was closed.");
    };
    const server = startServer();
    expect(await server.call("change_password")).toMatch(/^Changed/u);
    expect(accountHas(saved)).toBe(true);
    expect(await keptFiles()).toEqual([]);
    await server.session.connect();
  });

  it("keeps both passwords while nobody knows which one is right", async () => {
    let late: (() => Response) | null = null;
    api.answer = (route, act) => {
      if (route !== "/api/vault/change-one-password") return act();
      late = act;
      return new Response("Bad gateway", { status: 502 });
    };
    const server = startServer();
    const output = await server.call("change_password");
    expect(output).toMatch(/^Error: Aeralyth did not say whether/u);
    expect(output).not.toContain(saved);
    expect(saved).not.toBe(PASSWORD);
    expect(accountHas(PASSWORD)).toBe(true);

    // The account still has the one before: the tools work, also elsewhere.
    await server.session.connect();
    await startServer().session.connect();
    expect(await server.call("change_password")).toContain(
      "An earlier password change is not finished yet",
    );
    // Then the change arrives after all.
    (late as unknown as () => Response)();
    expect(accountHas(saved)).toBe(true);
    server.session.signInAgain();
    await server.session.connect();
    expect(await keptFiles()).toEqual([]);
    await startServer().session.connect();
  });

  it("finds the right password after it was interrupted", async () => {
    // Stopped after saving, before the change was sent.
    await new PasswordStore(source, folder, "vault\nuser").replace(
      PASSWORD,
      "saved, but never sent",
    );
    expect(saved).toBe("saved, but never sent");
    await startServer().session.connect();
    const [name] = await keptFiles();
    const file = path.join(folder, name);
    const kept = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
      file,
      JSON.stringify({ ...kept, startedAt: kept.startedAt - HOUR }),
    );
    await startServer().session.connect();
    expect(saved).toBe(PASSWORD);
    expect(await keptFiles()).toEqual([]);
  });

  it("still takes a given password, and says where it is not saved", async () => {
    const given = "a password somebody chose";
    const server = startServer();
    const output = await server.call("change_password", {
      new_password: given,
    });
    expect(output).toMatch(/^Changed the password and saved it/u);
    expect(saved).toBe(given);
    source.save = undefined;
    const other = startServer();
    expect(
      await other.call("change_password", { new_password: `${given} 2` }),
    ).toMatch(/keeps working with it until it restarts, but it was not saved/u);
    await other.session.connect();
  });
});

describe("admin_create_user without a password", () => {
  it("saves a new one in a private file and names only the file", async () => {
    const server = startServer();
    const output = await server.call("admin_create_user", {
      username: "friend",
    });
    const file = path.join(server.newPasswordsFolder, "friend.txt");
    expect(output).toContain(`Its password is in ${file}.`);
    const password = (await readFile(file, "utf8")).trim();
    expect(api.users).toEqual([credentialOf(password)]);
    expect(output + JSON.stringify(api.requests)).not.toContain(password);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("leaves no file for an account that was not created", async () => {
    const server = startServer();
    api.answer = (route, act) =>
      route.startsWith("/api/admin")
        ? new Response("That name is taken.", { status: 409 })
        : act();
    expect(await server.call("admin_create_user", { username: "friend" })).toBe(
      "Error: That name is taken.",
    );
    expect(
      await server.call("admin_create_user", { username: "../../x" }),
    ).toMatch(/^Error: Usernames are/u);
    expect(await readdir(server.newPasswordsFolder)).toEqual([]);

    // Without an answer the account may exist, so its password is kept.
    api.answer = (route, act) =>
      route.startsWith("/api/admin")
        ? new Response("Bad gateway", { status: 502 })
        : act();
    expect(
      await server.call("admin_create_user", { username: "friend" }),
    ).toMatch(/did not say whether.*its password is in .*friend\.txt/u);
    expect(await readdir(server.newPasswordsFolder)).toEqual(["friend.txt"]);
  });
});

describe("update_profile", () => {
  it("sends no file that is not a picture", async () => {
    const server = startServer();
    const file = path.join(folder, "avatar.png");
    await writeFile(file, "secret notes");
    expect(
      await server.call("update_profile", { profile_image: file }),
    ).toMatch(/^Error: The profile picture must be a PNG/u);
    expect(api.sent("/api/profile")).toEqual([]);
  });
});

describe("the session", () => {
  it("ends when the server stops, and only its own", async () => {
    const [first, second] = [startServer(), startServer()];
    await Promise.all([first.session.connect(), second.session.connect()]);
    expect(api.sessions.size).toBe(2);
    for (const { body } of api.sent("/api/auth/login-json")) {
      expect(JSON.parse(body).remember).toBe(false);
    }
    await first.session.close();
    expect(api.sessions.size).toBe(1);
    await second.session.run(async () => undefined, { repeatable: false });
    await second.session.close();
    expect(api.sessions.size).toBe(0);
    await expect(second.session.connect()).rejects.toThrow(/stopping/u);
  });

  it("ends when the server stops while it signs in", async () => {
    const { session } = startServer();
    const gate = Promise.withResolvers<void>();
    api.answer = async (route, act) => {
      if (route === "/api/auth/login-json") await gate.promise;
      return act();
    };
    const connecting = session.connect().catch(() => undefined);
    await vi.waitFor(() =>
      expect(api.sent("/api/auth/login-json")).toHaveLength(1),
    );
    const closing = session.close();
    gate.resolve();
    await Promise.all([connecting, closing]);
    expect(api.sent("/api/auth/login-json")).toHaveLength(1);
    expect(api.sessions.size).toBe(0);
  });

  it("ends without waiting for a vault that is still being unlocked", async () => {
    const { session } = startServer();
    api.answer = (route, act) =>
      route === "/api/vault/unlock-material"
        ? new Promise(() => undefined)
        : act();
    void session.connect().catch(() => undefined);
    await vi.waitFor(() =>
      expect(api.sent("/api/vault/unlock-material")).toHaveLength(1),
    );
    const startedAt = performance.now();
    await session.close();
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(api.sessions.size).toBe(0);
  });

  it("does not wait for a server that does not answer", async () => {
    const { session } = startServer();
    await session.connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((milliseconds) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), milliseconds);
        return controller.signal;
      });
    api.answer = () => new Promise(() => undefined);
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(1_500);
    await closing;
    timeout.mockRestore();
  });

  it("leaves none behind for an account without a vault", async () => {
    api.vaultConfigured = false;
    const { session } = startServer();
    await expect(session.connect()).rejects.toThrow(/has no vault yet/u);
    expect(api.sessions.size).toBe(0);
  });

  it("is renewed before it ends, without asking for the password", async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(source, "read");
    const { session } = startServer();
    const first = await session.connect();
    expect(read).toHaveBeenCalledTimes(1);
    // Longer than a day in all, with the network gone for a while.
    api.answer = () => {
      throw new TypeError("Offline.");
    };
    await vi.advanceTimersByTimeAsync(22 * HOUR + HOUR / 2);
    expect(await session.connect()).toBe(first);
    api.answer = (_route, act) => act();
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    const second = await session.connect();
    expect(second.csrfToken).not.toBe(first.csrfToken);
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    const third = await session.connect();
    expect(third.csrfToken).not.toBe(second.csrfToken);
    expect(read).toHaveBeenCalledTimes(1);
    expect(api.sent("/api/vault/unlock-material")).toHaveLength(1);
    await session.close();
  });

  it("reads the password again when it was changed elsewhere", async () => {
    vi.useFakeTimers();
    const { session } = startServer();
    await session.connect();
    saved = "changed in a browser";
    api.credential = credentialOf(saved);
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    await session.connect();
    expect(api.sessions.size).toBe(2);
    await session.close();
  });
});
