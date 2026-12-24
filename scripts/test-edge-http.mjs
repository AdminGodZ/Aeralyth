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
function get(path, headers = {}) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    request({ hostname, port, path, headers, agent: false }, (response) => {
      response.resume();
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headersDistinct,
        }),
      );
    })
      .on("error", reject)
      .end();
  });
}

for (const path of [
  "/api%2fhealth",
  "/api%2Fhealth",
  "/api%5chealth",
  "/api/../health",
  "/api/%2e%2E/health",
  "/api/.",
  "/health/..",
  "/./login?next=/",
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
}
// A real address may hold encoded brackets, percent signs and dots.
for (const path of ["/_next/static/%5Btoken%5D.js", "/a%252fb", "/a..b/.c"]) {
  const { status } = await get(path, passed);
  assert.ok(proxyOnly ? status === 502 : status < 400 || status === 404, path);
}

if (!proxyOnly) {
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
