import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import LoginPage from "@/app/login/page";
import { getAuthState } from "@/lib/api";

vi.mock("@/lib/api", () => ({ getAuthState: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
  useRouter: () => ({ prefetch: vi.fn(), replace: vi.fn() }),
}));

const signedIn = (user: object) =>
  vi
    .mocked(getAuthState)
    .mockResolvedValue({ status: "authenticated", user } as never);

const open = async (parameters: Record<string, string | string[]>) =>
  renderToStaticMarkup(
    await LoginPage({ searchParams: Promise.resolve(parameters) }),
  );

beforeEach(() => {
  vi.mocked(getAuthState).mockResolvedValue({ status: "anonymous" });
});

describe("the sign-in page", () => {
  it("takes the first of a parameter that is there more than once", async () => {
    const markup = await open({
      next: ["/s/first", "/s/second"],
      username: ["ada", "grace"],
      error: ["invalid", "backend"],
      password: ["changed", "changed"],
    });
    expect(markup).toContain('value="ada"');
    expect(markup).toContain("Invalid username or password.");

    signedIn({ vaultConfigured: true });
    await expect(open({ next: ["/s/first", "/s/second"] })).rejects.toThrow(
      "redirect:/s/first",
    );
  });

  it("follows only a share link that stays one", async () => {
    signedIn({ vaultConfigured: true });
    await expect(open({ next: "/s/abc?folder=fil_1" })).rejects.toThrow(
      "redirect:/s/abc?folder=fil_1",
    );
    for (const next of ["/s/../settings", "/s/..\\files", "//example.com"]) {
      await expect(open({ next })).rejects.toThrow(/^redirect:\/files$/);
    }
  });

  it("stays open for someone who still has a temporary password", async () => {
    signedIn({
      username: "ada",
      passwordChangeRequired: true,
      vaultConfigured: false,
    });
    expect(await open({})).toContain('value="ada"');
  });
});
