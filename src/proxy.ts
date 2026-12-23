import { Buffer } from "node:buffer";

import { type NextRequest, NextResponse } from "next/server";

import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

/** Both names the API gives its session cookie; see backend/src/auth.rs. */
const SESSION_COOKIES = ["__Host-aeralyth_session", "aeralyth_session"];

export function proxy(request: NextRequest) {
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
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    `connect-src ${connectSources}`,
    "worker-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Decrypted PDFs open in the browser's viewer from a blob URL. Blob
    // documents inherit this policy, so they still cannot run scripts. The
    // video and audio player sits in an empty same-origin document that the
    // download worker serves with its own policy; every page of the app
    // refuses to be framed.
    "frame-src 'self' blob:",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
    ...(!isDevelopment ? ["upgrade-insecure-requests"] : []),
  ];
  const contentSecurityPolicy = directives.join("; ");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicy);

  // Without a session the bare domain can only end at the sign-in page. Render
  // it in place: the redirect there costs a server render and a round trip. A
  // cookie of either name, valid or not, takes the usual path.
  const signedOutHome =
    request.nextUrl.pathname === "/" &&
    !SESSION_COOKIES.some((name) => request.cookies.has(name));
  const response = signedOutHome
    ? NextResponse.rewrite(new URL("/login", request.url), {
        request: { headers: requestHeaders },
      })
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
  if (
    request.nextUrl.pathname.startsWith("/s/") ||
    request.nextUrl.pathname.startsWith("/l/")
  ) {
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  }
  return response;
}

export const config = {
  matcher: [
    {
      // Skip only what is not a page: the API, build output and the public
      // images. Excluding by file suffix would also skip pages such
      // as /s/x.png, which then render without any of these headers.
      source:
        "/((?!api/|_next/static|_next/image|favicon\\.ico$|aeralyth_logo_(?:light|dark)\\.svg$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
