import assert from "node:assert/strict";
import { request } from "node:http";

// Checks what the proxy itself decides: which addresses it passes on, which
// headers every answer carries and, if a secret or the ranges of an edge
// network are set, who gets through.
// With --proxy-only nothing runs behind the proxy, so 502 means "passed on".
const [origin, option] = process.argv.slice(2);
if (!origin) {
  throw new Error(
    "Usage: node scripts/test-edge-http.mjs http://localhost:8080 [--proxy-only]",
  );
}
const secret = process.env.AERALYTH_EDGE_SECRET;
const locked = Boolean(process.env.AERALYTH_ALLOWED_EDGE_RANGES);
// What Railway sends on: its caller, then a hop of its own.
const throughEdge = "173.245.48.10, 198.51.100.7";
const passed = {
  ...(secret ? { "x-aeralyth-edge-secret": secret } : {}),
  ...(locked ? { "x-forwarded-for": throughEdge } : {}),
};
const proxyOnly = option === "--proxy-only";

// fetch() tidies an address before it sends it, so these go out as written.
function send(method, path, headers = {}, body = undefined) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const sent = request(
      { hostname, port, method, path, headers, agent: false, timeout: 10_000 },
      (response) => {
        response.resume();
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headersDistinct,
          }),
        );
      },
    );
    sent
      .on("timeout", () => sent.destroy(new Error(`No answer to ${path}`)))
      .on("error", reject);
    // Without the end of a body, an answer shows that nobody waited for it.
    if (body === unfinished) sent.write("x");
    else sent.end(body);
  });
}
const get = (path, headers) => send("GET", path, headers);
const unfinished = Symbol("a body that never ends");

for (const path of [
  "/api%2fhealth",
  "/api%2Fhealth",
  "/api%5chealth",
  "/api/../health",
  "/api/%2e%2E/health",
  "/api/.",
  "/health/..",
  "/./login?next=/",
  "/%ff",
  "/s/%C3%28",
  "/login?".padEnd(80, "a&"),
  `/api/health?${"&".repeat(32)}`,
]) {
  assert.equal((await get(path, passed)).status, 400, path);
}

const single = (answer, name) => {
  assert.equal(answer.headers[name]?.length, 1, `one ${name}`);
  return answer.headers[name][0];
};
for (const path of ["/health", "/login", "/api/health", "/workers/none.js"]) {
  const answer = await get(path, passed);
  assert.notEqual(answer.status, 403, path);
  if (proxyOnly) continue;
  assert.equal(single(answer, "x-content-type-options"), "nosniff", path);
  assert.match(
    single(answer, "cross-origin-resource-policy"),
    /^same-(?:origin|site)$/u,
    path,
  );
  assert.ok(answer.headers["strict-transport-security"], path);
  assert.match(single(answer, "x-robots-tag"), /noindex/u, path);
}
// A real address may hold encoded brackets, percent signs and dots.
for (const path of [
  "/_next/static/%5Btoken%5D.js",
  "/a%252fb",
  "/a..b/.c",
  "/%C3%A4%E2%82%AC%F0%9F%94%A5",
  `/login?${"a&".repeat(31)}`,
]) {
  const { status } = await get(path, passed);
  assert.ok(proxyOnly ? status === 502 : status < 400 || status === 404, path);
}

// Pages are only read. The answer must not wait for what is being sent.
for (const [method, path] of [
  ["POST", "/login"],
  ["PUT", "/"],
  ["POST", "/download-sw.js"],
  ["DELETE", "/files"],
]) {
  const headers = { ...passed, "content-length": "1000000" };
  const { status } = await send(method, path, headers, unfinished);
  assert.equal(status, 405, `${method} ${path}`);
}
assert.notEqual((await send("HEAD", "/login", passed)).status, 405);
// The API reads bodies, but unpacks none.
for (const encoding of ["br", "gzip", "zstd", "deflate"]) {
  const headers = {
    ...passed,
    "content-type": "application/json",
    "content-encoding": encoding,
  };
  const { status } = await send("POST", "/api/auth/login-json", headers, "{}");
  assert.equal(status, 415, encoding);
}
const plain = { ...passed, "content-type": "application/json" };
const { status: read } = await send(
  "POST",
  "/api/auth/login-json",
  plain,
  "{}",
);
assert.equal(read, proxyOnly ? 502 : 400);
// Another site can link to a page and to what a share link offers, but cannot
// open a window on the rest of the API.
const elsewhere = { ...passed, "sec-fetch-site": "cross-site" };
for (const [mode, path, expected] of [
  ["navigate", "/api/vault/account-state", 403],
  ["navigate", "/api/auth/me", 403],
  ["navigate", "/api/share-links/access/none", undefined],
  ["navigate", "/login", undefined],
  ["cors", "/api/auth/me", undefined],
]) {
  const { status, headers } = await get(path, {
    ...elsewhere,
    "sec-fetch-mode": mode,
    "sec-fetch-dest": mode === "navigate" ? "document" : "empty",
  });
  if (expected) assert.equal(status, expected, path);
  else assert.notEqual(status, 403, path);
  if (!proxyOnly && path.startsWith("/api/"))
    assert.match(single({ headers }, "cache-control"), /no-store/u, path);
}
// Nothing here changes to another protocol, and asking gets an answer.
for (const path of ["/_next/webpack-hmr", "/login", "/api/health"]) {
  const { status } = await get(path, {
    ...passed,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    "sec-websocket-version": "13",
  });
  assert.ok(proxyOnly ? status === 502 : status >= 200, path);
}

if (!proxyOnly) {
  // Conditions that a file cannot meet do not matter where nothing is resumed.
  for (const [name, value] of [
    ["range", "bytes=99999999-"],
    ["if-match", '"x"'],
    ["if-unmodified-since", "Mon, 01 Jan 2024 00:00:00 GMT"],
  ]) {
    for (const path of ["/aeralyth_logo_light.svg", "/download-sw.js"]) {
      const { status } = await get(path, { ...passed, [name]: value });
      assert.equal(status, 200, `${path} with ${name}`);
    }
  }
  // Cookies of other sites cost a page nothing, however many there are.
  const cookie = Array.from({ length: 2_000 }, (_, name) => `${name}=`);
  const started = performance.now();
  const redirected = await get("/files", {
    ...passed,
    cookie: cookie.join(";"),
  });
  assert.equal(redirected.status, 307);
  const milliseconds = performance.now() - started;
  assert.ok(milliseconds < 1_000, `2,000 cookies took ${milliseconds} ms`);

  // No page has the name of a file, and none is rendered to say so.
  const missing = await get("/favicon.ico", passed);
  assert.equal(missing.status, 404);
  assert.match(single(missing, "content-type"), /^text\/plain/u);
  assert.match(single(missing, "content-security-policy"), /default-src/u);
  // A page that is fetched ahead is a page like any other.
  const prefetch = await get("/login", {
    ...passed,
    rsc: "1",
    purpose: "prefetch",
    "next-router-prefetch": "1",
  });
  assert.match(single(prefetch, "content-security-policy"), /default-src/u);
}

if (locked) {
  for (const address of [
    undefined,
    "203.0.113.5",
    "203.0.113.5, 198.51.100.7",
    "203.0.113.5, 173.245.48.10",
  ]) {
    const headers = { ...passed, "x-forwarded-for": address };
    if (!address) delete headers["x-forwarded-for"];
    for (const path of ["/login", "/api/health", "/health/other"]) {
      assert.equal((await get(path, headers)).status, 403, address ?? "none");
    }
    assert.notEqual((await get("/health", headers)).status, 403);
  }
}

if (secret) {
  for (const path of ["/health", "/health/live", "/health/ready"]) {
    assert.notEqual((await get(path)).status, 403, `${path} stays open`);
  }
  for (const headers of [
    {},
    { "x-aeralyth-edge-secret": "" },
    { "x-aeralyth-edge-secret": `${secret}x` },
  ]) {
    for (const path of [
      "/login",
      "/api/health",
      "/metrics",
      "/health/",
      "/health/other",
      "/Health",
      "/%68ealth",
      "/health?x=1",
      "//health",
    ]) {
      assert.equal((await get(path, headers)).status, 403, path);
    }
  }
}
console.log(
  `Verified the addresses${secret ? ", the edge secret" : ""}${locked ? ", the edge ranges" : ""} and the headers the proxy answers with.`,
);
