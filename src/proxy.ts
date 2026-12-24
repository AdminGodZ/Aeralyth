import { Buffer } from "node:buffer";

import { type NextRequest, NextResponse } from "next/server";

import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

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

  const response = NextResponse.next({ request: { headers: requestHeaders } });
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
