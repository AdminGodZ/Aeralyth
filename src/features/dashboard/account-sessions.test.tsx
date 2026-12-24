import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AccountSessionList,
  formatDay,
} from "@/features/dashboard/account-sessions";
import {
  type AccountSession,
  endAccountSession,
  getAccountSessions,
} from "@/features/dashboard/account-sessions-api";

function session(
  id: string,
  overrides: Partial<AccountSession> = {},
): AccountSession {
  return {
    id,
    current: false,
    device: "Firefox on Linux",
    createdAt: "2026-01-02T03:04:05.000Z",
    lastUsedAt: "2026-01-03T03:04:05.000Z",
    ...overrides,
  };
}

function render(
  sessions: AccountSession[] | null,
  error: string | null = null,
) {
  return renderToStaticMarkup(
    <AccountSessionList
      sessions={sessions}
      ending={null}
      error={error}
      onEnd={vi.fn()}
    />,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the list of sessions", () => {
  it("marks this device and offers to end each and all others", () => {
    const markup = render([
      session("one", { current: true, device: "Safari on iPhone" }),
      session("two"),
      session("three", { device: null }),
    ]);
    expect(markup.match(/This device/g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Sign out this device"');
    expect(markup).toContain('aria-label="Sign out Firefox on Linux"');
    expect(markup).toContain('aria-label="Sign out Unknown device"');
    expect(markup).toContain("Sign out everywhere else");
    expect(markup).toContain("Signed in on Jan 2, 2026");
    // It sits inside the settings form, which none of these may submit.
    expect(markup).not.toContain('type="submit"');
  });

  it("offers nothing to end elsewhere when there is only this one", () => {
    expect(render([session("one", { current: true })])).not.toContain(
      "everywhere else",
    );
    expect(render(null)).not.toContain("<li");
    expect(render(null, "Your sign-ins could not be loaded.")).toContain(
      'role="alert"',
    );
  });

  it("starts short when there are many", () => {
    const markup = render(
      Array.from({ length: 12 }, (_, index) => session(`s${index}`)),
    );
    expect(markup.match(/<li/g)).toHaveLength(5);
    expect(markup).toContain("Show all 12");
  });
});

describe("formatDay", () => {
  it("names days the way people do", () => {
    const now = new Date(2026, 0, 10, 12);
    const at = (day: number) => new Date(2026, 0, day, 9).toISOString();
    expect(formatDay(at(10), now)).toBe("today");
    expect(formatDay(at(9), now)).toBe("yesterday");
    expect(formatDay(at(3), now)).toBe("on Jan 3, 2026");
    expect(formatDay("not a date", now)).toBe("at an unknown time");
  });
});

describe("session requests", () => {
  it("list, end one and end the others", async () => {
    const request = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method
        ? new Response(null, { status: 204 })
        : Response.json({ sessions: [session("one")] }),
    );
    vi.stubGlobal("fetch", request);
    expect(await getAccountSessions()).toEqual([session("one")]);
    await endAccountSession("csrf", { id: "a/b" });
    await endAccountSession("csrf", "others");
    expect(
      request.mock.calls.map(([url, init]) => [init?.method ?? "GET", url]),
    ).toEqual([
      ["GET", "/api/auth/sessions"],
      ["DELETE", "/api/auth/sessions/a%2Fb"],
      ["POST", "/api/auth/sessions/end-others"],
    ]);
    for (const [, init] of request.mock.calls.slice(1)) {
      expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("csrf");
    }
  });
});
