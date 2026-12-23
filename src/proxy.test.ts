import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { config, proxy } from "./proxy";

// Next.js anchors a matcher source to the whole pathname.
const source = new RegExp(`^${config.matcher[0].source}$`);
const runsProxy = (pathname: string) => source.test(pathname);

describe("security header proxy matcher", () => {
  it("covers every page, whatever its path ends with", () => {
    for (const pathname of [
      "/",
      "/login",
      "/files",
      "/s/token",
      "/s/x.png",
      "/invite/x.svg",
      "/missing.ico",
      "/api",
      "/apifoo",
      "/workers/vault.worker.js",
    ]) {
      expect(runsProxy(pathname), pathname).toBe(true);
    }
  });

  it("skips the API, build output and public images", () => {
    for (const pathname of [
      "/api/auth/me",
      "/_next/static/chunks/app.js",
      "/_next/image",
      "/favicon.ico",
      "/aeralyth_logo_light.svg",
      "/aeralyth_logo_dark.svg",
    ]) {
      expect(runsProxy(pathname), pathname).toBe(false);
    }
  });
});

describe("content security policy", () => {
  it("frames only this site and decrypted blobs, and lets no site frame a page", () => {
    const response = proxy(new NextRequest("https://cloud.example/files"));
    const policy = response.headers.get("Content-Security-Policy");
    // The media player's document comes from the download worker.
    expect(policy).toContain("frame-src 'self' blob:;");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });
});

describe("the bare domain", () => {
  const visit = (pathname: string, cookie?: string) =>
    proxy(
      new NextRequest(`https://files.example.com${pathname}`, {
        headers: cookie ? { cookie } : {},
      }),
    );

  it("renders the sign-in page in place without a session cookie", () => {
    const response = visit("/", "theme=dark");

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "https://files.example.com/login",
    );
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'",
    );
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("leaves any session cookie, and every other page, to the page itself", () => {
    for (const [pathname, cookie] of [
      ["/", "__Host-aeralyth_session=anything"],
      ["/", "aeralyth_session=anything"],
      ["/files", undefined],
      ["/login", undefined],
    ] as const) {
      expect(
        visit(pathname, cookie).headers.get("x-middleware-rewrite"),
        `${pathname} ${cookie}`,
      ).toBeNull();
    }
  });
});
