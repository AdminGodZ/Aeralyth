import type { NextConfig } from "next";

import { nextApiRewrites } from "./deployment/api-routing";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  devIndicators: false,
  poweredByHeader: false,
  output: "standalone",
  // Every picture is served as it is. This also turns off the resizing address.
  images: { unoptimized: true },
  experimental: {
    // Run PostCSS without the socket-based child-process pool.
    turbopackPluginRuntimeStrategy: "workerThreads",
    // Every dashboard page is rendered per request, which by default means a
    // server round trip for every click, including back into a folder left a
    // moment ago. Keep visited pages for a minute and pages prefetched on
    // intent for two. A kept page cannot stay stale: each one carries the
    // realtime cursor it was read at, and the snapshot fence replays every
    // change after that cursor when the page is shown again.
    staleTimes: {
      dynamic: 60,
      static: 120,
    },
  },
  async headers() {
    return [
      {
        // The download service worker keeps a stable URL, so caches must
        // revalidate it or a fix reaches browsers (and the CDN) hours late.
        source: "/download-sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
      {
        // Next revalidates files in public/ on every use, which is a request
        // per navigation. The names carry no hash, so a new logo may take a day.
        source: "/aeralyth_logo_:theme(light|dark).svg",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      {
        // Not /workers itself, which is a page.
        source: "/workers/:asset+",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        // Invitations sent before the token moved behind the `#`.
        source: "/invite/:token([A-Za-z0-9_-]+)",
        destination: "/invite#:token",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return {
      // The bare domain shows the files view directly. A redirect to /files
      // would cost every visit that starts there a second document request.
      // Without a session that ends at the sign-in page, so render it in place:
      // the redirect there costs a server render and a round trip. A cookie of
      // either name the API uses, valid or not, takes the usual path. This is
      // not done in proxy.ts: behind a TLS proxy, Next takes a rewrite there
      // for another server and calls itself over HTTPS.
      beforeFiles: [
        {
          source: "/",
          missing: [
            { type: "cookie", key: "__Host-aeralyth_session" },
            { type: "cookie", key: "aeralyth_session" },
          ],
          destination: "/login",
        },
        { source: "/", destination: "/files" },
      ],
      afterFiles: nextApiRewrites(process.env),
      fallback: [],
    };
  },
};

export default nextConfig;
