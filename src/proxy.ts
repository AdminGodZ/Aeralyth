import { Buffer } from "node:buffer";

import { type NextRequest, NextResponse } from "next/server";

import { ownCookies } from "@/lib/own-cookies";
import { PageBudget, visitorNetworks } from "@/lib/page-budget";
import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

// How many pages one address may have rendered, prefetched ones included. A
// household or an office stays far below either; the larger budget is for
// people who are signed in, who open and prefetch a page with every click.
// Nothing here checks the session, so that budget is limited as well.
const visitorPages = new PageBudget({ burst: 300, perSecond: 5 });
const sessionPages = new PageBudget({ burst: 1_200, perSecond: 20 });
const sessionCookies = ["__Host-aeralyth_session", "aeralyth_session"];
// What pages read themselves or pass on to the API.
const pageCookies = [...sessionCookies, "aeralyth_sidebar_collapsed"];

// A worker runs under the policy of its own script. It loads its WebAssembly
// and its helpers from this site and nothing from elsewhere. In production
// Caddy serves most of these scripts, with the same policy.
export const WORKER_SECURITY_POLICY =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Seconds this visitor has to wait for another page, or 0. */
function pageDelay(
  request: NextRequest,
  cookies: ReadonlyMap<string, string>,
): number {
  // Caddy sets this to exactly the address it resolved. Without it, nobody
  // knows whose request this is, and no budget applies.
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1);
  if (!address || process.env.NODE_ENV === "development") return 0;
  const budget = sessionCookies.some((name) => cookies.has(name))
    ? sessionPages
    : visitorPages;
  return budget.take(visitorNetworks(address.trim()));
}

/** Why a request gets no page, if there is a reason. */
function refusal(
  request: NextRequest,
  cookies: ReadonlyMap<string, string>,
): NextResponse | null {
  const refuse = (
    status: number,
    text: string,
    headers?: Record<string, string>,
  ) =>
    new NextResponse(text, {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        ...headers,
      },
    });
  // Browsers and scanners ask for files that sites tend to have, such as
  // /favicon.ico. No page has a name like that, so none is rendered to say so.
  const { pathname } = request.nextUrl;
  if (/^\/(?:[^/]+\.[^/]*|_next\/.*)$/u.test(pathname)) {
    return refuse(404, "This file does not exist.");
  }
  // Another site can link to a page but has no use for one in a picture or a
  // script. Those would only use up the budget of whoever looks at that site,
  // and so would a download address, whose answer leaves that site open.
  const { headers } = request;
  if (
    headers.get("sec-fetch-site") === "cross-site" &&
    (headers.get("sec-fetch-dest") !== "document" ||
      pathname.startsWith("/download-stream/"))
  ) {
    return refuse(403, "Other sites can only link to this page.");
  }
  const delay = pageDelay(request, cookies);
  return delay
    ? refuse(
        429,
        "Too many pages were requested from your network. Try again in a moment.",
        { "Retry-After": String(delay) },
      )
    : null;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/download-sw.js" || pathname.startsWith("/workers/")) {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy", WORKER_SECURITY_POLICY);
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  }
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
  // Any site of the same domain can add cookies, and for every one Next writes
  // all of them again when a page redirects. So it gets only those with a use.
  const cookies = ownCookies(request.headers.get("cookie"), pageCookies);
  requestHeaders.delete("cookie");
  if (cookies.size) {
    requestHeaders.set(
      "cookie",
      [...cookies].map((cookie) => cookie.join("=")).join("; "),
    );
  }

  const response =
    refusal(request, cookies) ??
    NextResponse.next({ request: { headers: requestHeaders } });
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
    // images. Next answers whatever else is skipped with a page, and that one
    // would have none of these headers. So this names no files that do not
    // exist, no suffixes (/s/x.png is a page) and no request headers, and
    // every folder ends with its slash.
    "/((?!api/|_next/static/|aeralyth_logo_(?:light|dark)\\.svg$).*)",
  ],
};
