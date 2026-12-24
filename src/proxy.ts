import { Buffer } from "node:buffer";

import { type NextRequest, NextResponse } from "next/server";

import { PageBudget, visitorNetwork } from "@/lib/page-budget";
import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

// How many pages one address may have rendered, prefetched ones included. A
// household or an office stays far below either; the larger budget is for
// people who are signed in, who open and prefetch a page with every click.
// Nothing here checks the session, so that budget is limited as well.
const visitorPages = new PageBudget({ burst: 300, perSecond: 5 });
const sessionPages = new PageBudget({ burst: 1_200, perSecond: 20 });
const sessionCookies = ["__Host-aeralyth_session", "aeralyth_session"];

// A worker runs under the policy of its own script. It loads its WebAssembly
// and its helpers from this site and nothing from elsewhere. In production
// Caddy serves most of these scripts, with the same policy.
export const WORKER_SECURITY_POLICY =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Seconds this visitor has to wait for another page, or 0. */
function pageDelay(request: NextRequest): number {
  // Caddy sets this to exactly the address it resolved. Without an ingress in
  // front, Next adds the address of the connection itself.
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1);
  if (!address || process.env.NODE_ENV === "development") return 0;
  const budget = sessionCookies.some((name) => request.cookies.has(name))
    ? sessionPages
    : visitorPages;
  return budget.take(visitorNetwork(address.trim()));
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/download-sw.js" || pathname.startsWith("/workers/")) {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy", WORKER_SECURITY_POLICY);
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  }
  const delay = pageDelay(request);
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDevelopment = process.env.NODE_ENV === "development";
  const storageOrigin = getConfiguredStorageOrigin();
  const connectSources = [
    "'self'",
    ...(storageOrigin ? [storageOrigin] : []),
    ...(isDevelopment ? ["ws:", "wss:", "http:", "https:"] : []),
  ].join(" ");
  const styleSources = isDevelopment
    ? "'self' 'unsafe-inline'"
    : `'self' 'nonce-${nonce}'`;
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    `style-src ${styleSources}`,
    "style-src-attr 'unsafe-inline'",
    // Decrypted pictures are blob URLs; SVG previews and icons are data URLs.
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    `connect-src ${connectSources}`,
    "worker-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Decrypted PDFs open in the browser's viewer from a blob URL. No other
    // preview is a document: blobs are typed from the fixed lists in
    // file-preview.ts, which leave out SVG and HTML. The video and audio
    // player sits in an empty same-origin document that the download worker
    // serves with its own policy; every page of the app refuses to be framed.
    "frame-src 'self' blob:",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
    ...(!isDevelopment ? ["upgrade-insecure-requests"] : []),
  ];
  const contentSecurityPolicy = directives.join("; ");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicy);

  const response = delay
    ? new NextResponse(
        "Too many pages were requested from your network. Try again in a moment.",
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "text/plain; charset=utf-8",
            "Retry-After": String(delay),
          },
        },
      )
    : NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", contentSecurityPolicy);
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  );
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  if (pathname.startsWith("/s/") || pathname.startsWith("/l/")) {
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  return response;
}

export const config = {
  matcher: [
    // Skip only what is not a page: the API, build output and the public
    // images. Excluding by file suffix would also skip pages such as
    // /s/x.png, and excluding prefetches would skip any page asked for with
    // such a header; both would then render without any of these headers.
    "/((?!api/|_next/static|_next/image|favicon\\.ico$|aeralyth_logo_(?:light|dark)\\.svg$).*)",
  ],
};
