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
  it("lets previews load pictures from blob and data addresses", () => {
    const response = proxy(new NextRequest("https://cloud.example/files"));
    const policy = response.headers.get("Content-Security-Policy");
    expect(policy).toContain("img-src 'self' blob: data:;");
    expect(policy).toContain("media-src 'self' blob:;");
  });

  it("frames only this site and decrypted blobs, and lets no site frame a page", () => {
    const response = proxy(new NextRequest("https://cloud.example/files"));
    const policy = response.headers.get("Content-Security-Policy");
    // The media player's document comes from the download worker.
    expect(policy).toContain("frame-src 'self' blob:;");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });
});
