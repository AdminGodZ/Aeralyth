import type { NextConfig } from "next";

import { nextApiRewrites } from "./deployment/api-routing";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  devIndicators: false,
  poweredByHeader: false,
  output: "standalone",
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
        source: "/workers/:asset*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
  async rewrites() {
    return {
      // The bare domain shows the files view directly. A redirect to /files
      // would cost every visit that starts there a second document request.
      beforeFiles: [{ source: "/", destination: "/files" }],
      afterFiles: nextApiRewrites(process.env),
      fallback: [],
    };
  },
};

export default nextConfig;
