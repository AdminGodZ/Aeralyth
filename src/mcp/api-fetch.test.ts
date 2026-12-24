import { describe, expect, it, vi } from "vitest";

import { createApiFetch, normalizeOrigin } from "@/mcp/api-fetch";

function recordingFetch(responses: Response[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return responses.shift() ?? new Response("{}");
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

describe("normalizeOrigin", () => {
  it("keeps only the origin of an https URL", () => {
    expect(normalizeOrigin("https://vault.example.com/some/page")).toBe(
      "https://vault.example.com",
    );
  });

  it("allows plain http only on this machine", () => {
    expect(normalizeOrigin("http://127.0.0.1:8080")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(() => normalizeOrigin("http://vault.example.com")).toThrow(/https/);
  });

  it("rejects credentials and other schemes", () => {
    expect(() => normalizeOrigin("https://user:pw@vault.example.com")).toThrow(
      /credentials/,
    );
    expect(() => normalizeOrigin("ftp://vault.example.com")).toThrow();
    expect(() => normalizeOrigin("not a url")).toThrow(/valid URL/);
  });
});

describe("createApiFetch", () => {
  it("sends relative API paths to the origin with the session cookie", async () => {
    const { calls, fetch } = recordingFetch([
      new Response("{}", {
        headers: {
          "Set-Cookie": "aeralyth_session=secret; Path=/; HttpOnly",
        },
      }),
      new Response("{}"),
    ]);
    const api = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test-agent",
      fetch,
      storageFetch: fetch,
    });

    await api.fetch("/api/auth/login-json", { method: "POST" });
    await api.fetch("/api/files?view=files", {
      headers: { Accept: "application/json" },
    });

    expect(calls[0].url).toBe("https://vault.example.com/api/auth/login-json");
    expect(new Headers(calls[0].init?.headers).get("cookie")).toBeNull();
    const second = new Headers(calls[1].init?.headers);
    expect(calls[1].url).toBe("https://vault.example.com/api/files?view=files");
    expect(second.get("cookie")).toBe("aeralyth_session=secret");
    expect(second.get("accept")).toBe("application/json");
    expect(second.get("user-agent")).toBe("test-agent");
    expect(calls[1].init?.redirect).toBe("manual");
    expect(api.hasCookie("aeralyth_session")).toBe(true);
  });

  it("never sends the session cookie to absolute URLs", async () => {
    const { calls, fetch } = recordingFetch([
      new Response("{}", {
        headers: { "Set-Cookie": "aeralyth_session=secret; Path=/" },
      }),
      new Response("{}"),
    ]);
    const api = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test-agent",
      fetch,
      storageFetch: fetch,
    });
    await api.fetch("/api/auth/login-json");
    await api.fetch("https://bucket.example.net/object?signature=1", {
      method: "PUT",
    });

    expect(calls[1].url).toBe("https://bucket.example.net/object?signature=1");
    expect(new Headers(calls[1].init?.headers).get("cookie")).toBeNull();
  });

  it("drops cookies the API expires and reports every status", async () => {
    const statuses: Array<[number, string]> = [];
    const { fetch } = recordingFetch([
      new Response("{}", {
        headers: { "Set-Cookie": "aeralyth_session=secret" },
      }),
      new Response("", {
        status: 401,
        headers: { "Set-Cookie": "aeralyth_session=; Max-Age=0" },
      }),
    ]);
    const api = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test-agent",
      fetch,
      storageFetch: fetch,
      onApiResponse: (status, path) => statuses.push([status, path]),
    });
    await api.fetch("/api/auth/login-json");
    await api.fetch("/api/files");

    expect(api.hasCookie("aeralyth_session")).toBe(false);
    expect(statuses).toEqual([
      [200, "/api/auth/login-json"],
      [401, "/api/files"],
    ]);
  });

  it("signs in again without the session that other calls still use", async () => {
    const cookies = (session: string) => {
      const headers = new Headers();
      headers.append("Set-Cookie", `${session}; Path=/; HttpOnly`);
      headers.append("Set-Cookie", "aeralyth_device=known; Path=/; HttpOnly");
      return { headers };
    };
    for (const name of ["aeralyth_session", "__Host-aeralyth_session"]) {
      const { calls, fetch } = recordingFetch([
        Response.json({ csrfToken: "1" }, cookies(`${name}=first`)),
        Response.json({ csrfToken: "2" }, cookies(`${name}=second`)),
      ]);
      const api = createApiFetch({
        origin: "https://vault.example.com",
        userAgent: "test-agent",
        fetch,
        storageFetch: fetch,
      });
      await api.fetch("/api/auth/login-json", { method: "POST" });
      await api.fetch("/api/auth/login-json", { method: "POST" });
      await api.fetch("/api/files");
      expect(
        calls.map(({ init }) => new Headers(init?.headers).get("cookie")),
      ).toEqual([
        null,
        "aeralyth_device=known",
        `${name}=second; aeralyth_device=known`,
      ]);
    }
  });

  it("sends each session's own token with its cookie", async () => {
    const signIn = (name: string) =>
      Response.json(
        { csrfToken: `token-${name}` },
        { headers: { "Set-Cookie": `aeralyth_session=${name}; Path=/` } },
      );
    const { calls, fetch } = recordingFetch([
      signIn("first"),
      new Response("{}"),
      signIn("second"),
    ]);
    const api = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test-agent",
      fetch,
      storageFetch: fetch,
    });
    // A long call goes on with the token it began with.
    const send = (body?: BodyInit) =>
      api.fetch("/api/files/operations", {
        method: "POST",
        headers: { "X-CSRF-Token": "token-first" },
        body,
      });
    const login = await api.fetch("/api/auth/login-json", { method: "POST" });
    expect(await login.json()).toEqual({ csrfToken: "token-first" });
    await send();
    await api.fetch("/api/auth/login-json", { method: "POST" });
    const form = new FormData();
    form.append("csrf_token", "token-first");
    form.append("display_name", "x");
    await send();
    await send(new URLSearchParams({ csrf_token: "token-first", id: "1" }));
    await send(form);
    await api.fetch("/api/files");

    const sent = [1, 3, 4, 5, 6].map((index) => {
      const headers = new Headers(calls[index].init?.headers);
      return [headers.get("cookie"), headers.get("x-csrf-token")];
    });
    expect(sent).toEqual([
      ["aeralyth_session=first", "token-first"],
      ["aeralyth_session=second", "token-second"],
      ["aeralyth_session=second", "token-second"],
      ["aeralyth_session=second", "token-second"],
      ["aeralyth_session=second", null],
    ]);
    expect(String(calls[4].init?.body)).toBe("csrf_token=token-second&id=1");
    // The API reads the token before the other fields.
    const sentForm = calls[5].init?.body;
    expect(sentForm).toBeInstanceOf(FormData);
    expect([...(sentForm as FormData)]).toEqual([
      ["csrf_token", "token-second"],
      ["display_name", "x"],
    ]);
  });

  it("refuses protocol-relative URLs", async () => {
    const { fetch } = recordingFetch([]);
    const api = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test-agent",
      fetch,
      storageFetch: fetch,
    });
    await expect(api.fetch("//evil.example/api")).rejects.toThrow(
      /Protocol-relative/,
    );
  });

  it("announces requests that may change the vault, before and after", async () => {
    const events: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      events.push(pathname);
      if (pathname === "/api/lost") throw new TypeError("fetch failed");
      return new Response("{}");
    }) as typeof globalThis.fetch;
    const send = createApiFetch({
      origin: "https://vault.example.com",
      userAgent: "test",
      onApiChange: () => events.push("change"),
      fetch,
      storageFetch: fetch,
    }).fetch;
    await send("/api/files");
    await send("/api/vault/nodes/download-plans", { method: "POST" });
    await send("https://storage.example.com/part", { method: "PUT" });
    expect(events).toEqual([
      "/api/files",
      "/api/vault/nodes/download-plans",
      "/part",
    ]);
    events.length = 0;
    await send("/api/files/fil_a/trash", { method: "POST" });
    await expect(send("/api/lost", { method: "DELETE" })).rejects.toThrow();
    expect(events).toEqual([
      "change",
      "/api/files/fil_a/trash",
      "change",
      "change",
      "/api/lost",
      "change",
    ]);
  });
});
