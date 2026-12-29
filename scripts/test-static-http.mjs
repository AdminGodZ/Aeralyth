import assert from "node:assert/strict";
import { request } from "node:http";

// Checks, against a running production image, that built scripts and styles
// are served from disk in their build-time compressed form and that a missing
// one still reaches Next.

const origin = process.argv[2];
if (!origin)
  throw new Error(
    "Usage: node scripts/test-static-http.mjs http://localhost:8080",
  );

/** Reads a response without decoding it, which `fetch` would do silently. */
function read(path, encoding, headers = {}) {
  return new Promise((resolve, reject) => {
    request(
      new URL(path, origin),
      { headers: { "Accept-Encoding": encoding, ...headers } },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            bytes: Buffer.concat(chunks),
          }),
        );
        response.on("error", reject);
      },
    )
      .on("error", reject)
      .end();
  });
}

const page = await read("/login", "identity");
assert.equal(page.status, 200);
const html = page.bytes.toString("utf8");
const assets = [
  ...new Set(html.match(/\/_next\/static\/[^"'\\ ]+\.(?:css|js)/gu) ?? []),
];
const script = assets.find((path) => path.endsWith(".js"));
const style = assets.find((path) => path.endsWith(".css"));
assert.ok(script, "The login page references no built script");
assert.ok(style, "The login page references no built stylesheet");

let checked = 0;
for (const path of assets) {
  const plain = await read(path, "identity");
  assert.equal(plain.status, 200, `Missing built asset ${path}`);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(
    plain.headers["cache-control"],
    "public, max-age=31536000, immutable",
  );
  assert.match(
    plain.headers["content-type"] ?? "",
    path.endsWith(".css") ? /^text\/css/u : /javascript/u,
  );
  if (plain.bytes.length < 1024) continue;
  for (const encoding of ["br", "gzip"]) {
    const packed = await read(path, encoding);
    assert.equal(packed.status, 200);
    assert.equal(packed.headers["content-encoding"], encoding, path);
    assert.match(packed.headers.vary ?? "", /accept-encoding/iu);
    assert.equal(
      packed.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.ok(packed.bytes.length < plain.bytes.length, path);
    // A file compressed ahead of time is sent whole, with its exact length;
    // one compressed per request would be streamed without it.
    assert.equal(
      Number(packed.headers["content-length"]),
      packed.bytes.length,
      `${path} was compressed per request for ${encoding}`,
    );
  }
  checked += 1;
}
assert.ok(checked > 0, "No built asset was large enough to compress");

// A refusal of what one visitor asked for must not be kept for the others.
for (const [headers, status] of [
  [{ "If-Match": '"other"' }, 412],
  [{ "If-Unmodified-Since": "Mon, 01 Jan 1990 00:00:00 GMT" }, 412],
  [{ Range: "bytes=999999999-" }, 416],
]) {
  const refused = await read(script, "identity", headers);
  assert.equal(refused.status, status);
  assert.equal(refused.headers["cache-control"], undefined);
}

const missing = await read("/_next/static/chunks/missing-0000.js", "br");
assert.equal(missing.status, 404);

console.log(
  `Verified ${checked} built assets over HTTP: brotli and gzip copies from disk, immutable caching, and a missing asset left to Next.`,
);
