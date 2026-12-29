import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { config, proxy, WORKER_SECURITY_POLICY } from "./proxy";

// Next.js anchors a matcher source to the whole pathname.
const source = new RegExp(`^${config.matcher[0]}$`);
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
      "/workers",
      "/workers/vault.worker.js",
      "/favicon.ico",
      "/_next/image",
      "/_next/staticfoo",
    ]) {
      expect(runsProxy(pathname), pathname).toBe(true);
    }
  });

  it("skips the API, build output and public images", () => {
    for (const pathname of [
      "/api/auth/me",
      "/_next/static/chunks/app.js",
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

describe("prefetched pages", () => {
  it("carry the same headers as any other page", () => {
    // A condition on request headers would let callers opt out of them.
    expect(config.matcher).toEqual([expect.any(String)]);
    const response = proxy(
      new NextRequest("https://cloud.example/files", {
        headers: { purpose: "prefetch", "next-router-prefetch": "1" },
      }),
    );
    for (const name of [
      "Content-Security-Policy",
      "Referrer-Policy",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Permissions-Policy",
      "Cross-Origin-Opener-Policy",
    ]) {
      expect(response.headers.has(name), name).toBe(true);
    }
  });
});

describe("requests no page answers", () => {
  const ask = (path: string, headers: Record<string, string> = {}) =>
    proxy(new NextRequest(`https://cloud.example${path}`, { headers }));

  it("says that a file does not exist without rendering a page", async () => {
    for (const path of ["/favicon.ico", "/robots.txt?a=b", "/_next/image"]) {
      const response = ask(path);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("x-middleware-next")).toBeNull();
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(await response.text()).toContain("does not exist");
    }
    for (const path of ["/s/x.png", "/files?a=b.c", "/"]) {
      expect(ask(path).headers.get("x-middleware-next"), path).toBe("1");
    }
  });

  it("lets other sites link to a page and nothing else", () => {
    const from = (site: string, destination: string) =>
      ask("/login", {
        "sec-fetch-site": site,
        "sec-fetch-dest": destination,
      }).status;
    for (const destination of ["image", "script", "iframe", "empty"]) {
      expect(from("cross-site", destination), destination).toBe(403);
      expect(from("same-origin", destination), destination).toBe(200);
    }
    expect(from("cross-site", "document")).toBe(200);
    // This one answers without a page, so the other site would stay open.
    const headers = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "document",
    };
    expect(ask("/download-stream/x", headers).status).toBe(403);
    expect(ask("/download-stream/x").status).toBe(200);
    expect(ask("/login").status).toBe(200);
  });
});

describe("cookies", () => {
  it("reach a page only if it has a use for them", () => {
    const passedOn = (cookie: string) =>
      proxy(
        new NextRequest("https://cloud.example/files", { headers: { cookie } }),
      ).headers.get("x-middleware-request-cookie");
    expect(
      passedOn(
        `${"a=;".repeat(3_000)}__Host-aeralyth_session=x; aeralyth_sidebar_collapsed=1; __Host-aeralyth_device=y`,
      ),
    ).toBe("__Host-aeralyth_session=x; aeralyth_sidebar_collapsed=1");
    expect(passedOn("a=1; b=2")).toBeNull();
  });
});

describe("worker scripts", () => {
  it("get a policy of their own, the same one Caddy sends", () => {
    for (const path of ["/download-sw.js", "/workers/vault.worker.js"]) {
      const response = proxy(new NextRequest(`https://cloud.example${path}`));
      expect(response.headers.get("Content-Security-Policy")).toBe(
        WORKER_SECURITY_POLICY,
      );
    }
    expect(
      readFileSync(
        resolve(import.meta.dirname, "../deployment/Caddyfile"),
        "utf8",
      ),
    ).toContain(`Content-Security-Policy "${WORKER_SECURITY_POLICY}"`);
  });
});

describe("page budget", () => {
  // Budgets refill by the clock, so on a slow machine a refused address could
  // have a page again by the next line.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["performance"] });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  const open = (address: string, path = "/login", cookie?: string) =>
    proxy(
      new NextRequest(`https://cloud.example${path}`, {
        headers: {
          "x-forwarded-for": address,
          ...(cookie ? { cookie } : {}),
        },
      }),
    );
  /** Opens pages at once until one is refused. */
  const allowance = (address: string, cookie?: string) => {
    for (let pages = 0; pages < 5_000; pages += 1) {
      if (open(address, "/login", cookie).status === 429) return pages;
    }
    throw new Error("No page was refused");
  };

  it("refuses an address that asks for too many pages before rendering", async () => {
    const pages = allowance("203.0.113.1");
    expect(pages).toBe(300);

    const refused = open("203.0.113.1", "/s/token");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(refused.headers.get("x-middleware-next")).toBeNull();
    expect(refused.headers.get("Content-Security-Policy")).toBeTruthy();
    expect(await refused.text()).toContain("Try again in a moment");

    // Others, and what is not a page, are unaffected.
    expect(open("203.0.113.2").status).toBe(200);
    expect(open("203.0.113.1", "/download-sw.js").status).toBe(200);
  });

  it("does not count requests that other sites cause", () => {
    for (let image = 0; image < 1_000; image += 1) {
      proxy(
        new NextRequest("https://cloud.example/login", {
          headers: {
            "x-forwarded-for": "203.0.113.20",
            "sec-fetch-site": "cross-site",
            "sec-fetch-dest": "image",
          },
        }),
      );
      open("203.0.113.20", "/favicon.ico");
    }
    expect(allowance("203.0.113.20")).toBe(300);
  });

  it("gives signed-in visitors a budget of their own", () => {
    const visitor = allowance("203.0.113.10");
    const session = allowance("203.0.113.10", "__Host-aeralyth_session=x");
    expect(session).toBe(visitor * 4);
    expect(open("203.0.113.10", "/files", "aeralyth_session=x").status).toBe(
      429,
    );
    expect(open("203.0.113.10", "/files", "theme=dark").status).toBe(429);
  });

  it("counts the addresses of one IPv6 network together", () => {
    allowance("2001:db8:1:2::1");
    expect(open("2001:db8:1:2:ffff::9").status).toBe(429);
    expect(allowance("2001:db8:1:3::1")).toBe(300);
    // Both are in one /56, which has had its two shares by now.
    expect(open("2001:db8:1:4::1").status).toBe(429);
    expect(allowance("2001:db8:1:100::1")).toBe(300);
    expect(allowance("2001:db8:1:200::1")).toBe(300);
    expect(open("2001:db8:1:300::1").status).toBe(429);
    expect(open("2001:db8:2::1").status).toBe(200);
  });
});
