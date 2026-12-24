import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acceptInvitation,
  getInvitationState,
  invitationPath,
  invitationTokenFromAddress,
} from "@/features/auth/invitation";
import { InvitationCard } from "@/features/auth/invitation-setup";
import nextConfig from "../../../next.config";

const TOKEN = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4_Zm9v-YmFyYmF6";
const INVITATION = {
  username: "ada",
  role: "user" as const,
  expiresAt: "2026-12-31T10:00:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(response: Response) {
  const request = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal("fetch", request);
  return request;
}

describe("invitation addresses", () => {
  it("carry the token where no server sees it", () => {
    const address = new URL(invitationPath(TOKEN), "https://drive.example");
    expect(address.pathname).toBe("/invite");
    expect(address.search).toBe("");
    expect(invitationTokenFromAddress(address.hash)).toBe(TOKEN);
  });

  it("without a usable token give none", () => {
    for (const fragment of ["", "#", "#short", `#${TOKEN}/x`, `#a=${TOKEN}`])
      expect(invitationTokenFromAddress(fragment)).toBeNull();
  });

  it("from before lead to the new page", async () => {
    expect(await nextConfig.redirects?.()).toEqual([
      {
        source: "/invite/:token([A-Za-z0-9_-]+)",
        destination: "/invite#:token",
        permanent: false,
      },
    ]);
  });
});

describe("invitation requests", () => {
  it("send the token in the body", async () => {
    const lookUp = answer(Response.json({ invitation: INVITATION }));
    expect(await getInvitationState(TOKEN)).toEqual({
      status: "ready",
      invitation: INVITATION,
    });
    const accept = answer(Response.json({ username: "ada" }, { status: 201 }));
    const input = {
      token: TOKEN,
      authVersion: 1,
      credential: "credential",
      salt: "salt",
    } as const;
    expect(await acceptInvitation(input)).toBe("ada");

    for (const [request, body] of [
      [lookUp, { token: TOKEN }],
      [accept, input],
    ] as const) {
      const [url, init] = request.mock.calls[0];
      expect(url).not.toContain(TOKEN);
      expect(JSON.parse(String(init.body))).toEqual(body);
    }
  });

  it("tell a used invitation from an API that is away", async () => {
    for (const [status, expected] of [
      [404, "invalid"],
      [410, "invalid"],
      [429, "unavailable"],
      [503, "unavailable"],
    ] as const) {
      answer(new Response(null, { status }));
      expect(await getInvitationState(TOKEN)).toEqual({ status: expected });
    }
    answer(new Response("invitation is unavailable", { status: 409 }));
    await expect(
      acceptInvitation({
        token: TOKEN,
        authVersion: 1,
        credential: "",
        salt: "",
      }),
    ).rejects.toThrow("This invitation can no longer be accepted.");
  });
});

describe("the invitation page", () => {
  const render = (opened: Parameters<typeof InvitationCard>[0]["opened"]) =>
    renderToStaticMarkup(<InvitationCard opened={opened} />);

  it("waits, then offers the account or says why not", () => {
    expect(render(null)).toContain("Opening your invitation");
    const ready = render({
      token: TOKEN,
      state: { status: "ready", invitation: INVITATION },
    });
    expect(ready).toContain("Set up your account");
    expect(ready).toContain("Expires Dec 31, 2026");
    expect(ready).toContain('autoComplete="new-password"');
    expect(render({ token: "", state: { status: "invalid" } })).toContain(
      "Invitation unavailable",
    );
    expect(
      render({ token: TOKEN, state: { status: "unavailable" } }),
    ).toContain("Service unavailable");
  });
});
