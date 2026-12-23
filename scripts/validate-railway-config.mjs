import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const config = JSON.parse(
  await readFile(new URL("../railway.json", import.meta.url), "utf8"),
);
const dockerfile = await readFile(
  new URL("../Dockerfile", import.meta.url),
  "utf8",
);

assert.equal(
  config.$schema,
  "https://railway.com/railway.schema.json",
  "railway.json must use Railway's current schema",
);
assert.equal(config.build?.builder, "DOCKERFILE");
assert.equal(config.build?.dockerfilePath, "Dockerfile");
assert.deepEqual(config.deploy?.preDeployCommand, [
  "/app/scripts/migrate-production.sh",
]);
assert.equal(config.deploy?.startCommand, "/app/scripts/start-production.sh");
assert.equal(config.deploy?.healthcheckPath, "/health/ready");
assert.equal(config.deploy?.healthcheckTimeout, 300);
assert.equal(config.deploy?.restartPolicyType, "ON_FAILURE");
assert.equal(config.deploy?.restartPolicyMaxRetries, 5);
assert.equal(config.deploy?.overlapSeconds, 0);
assert.equal(config.deploy?.drainingSeconds, 30);

for (const [name, value] of [
  ["healthcheckTimeout", config.deploy.healthcheckTimeout],
  ["restartPolicyMaxRetries", config.deploy.restartPolicyMaxRetries],
  ["overlapSeconds", config.deploy.overlapSeconds],
  ["drainingSeconds", config.deploy.drainingSeconds],
]) {
  assert.ok(
    Number.isInteger(value) && value >= 0,
    `deploy.${name} must be a non-negative integer`,
  );
}

// Railway parses the Dockerfile itself and fails the deployment on RUN flags
// that a local or CI BuildKit accepts. Only cache mounts are known to work.
const runFlags = [...dockerfile.matchAll(/^RUN((?:\s+--\S+)+)/gm)].flatMap(
  ([, flags]) => flags.trim().split(/\s+/),
);
for (const flag of runFlags) {
  assert.ok(
    flag.startsWith("--mount=type=cache,"),
    `Railway's builder does not support this RUN flag: ${flag}`,
  );
}

const cacheMounts = dockerfile.match(/--mount=type=cache,[^\s\\]+/g) ?? [];
assert.ok(cacheMounts.length > 0, "Dockerfile must retain its build caches");
const railwayCachePrefix = "s/be1490eb-fe3f-4375-9927-54973fbfdd67-";

const cacheIds = cacheMounts.map((mount) => {
  const options = Object.fromEntries(
    mount.split(",").map((option) => option.split("=", 2)),
  );
  const { id, target } = options;
  assert.ok(id, `Railway requires an explicit id for cache mount: ${mount}`);
  assert.ok(target, `Cache mount requires an explicit target: ${mount}`);
  assert.equal(
    id,
    `${railwayCachePrefix}${target}`,
    "Railway cache ids must use s/<service-id>-<target-path>",
  );
  return id;
});

assert.equal(
  new Set(cacheIds).size,
  cacheIds.length,
  "Dockerfile cache mounts must use unique ids",
);

console.log("Railway deployment config contract is valid.");
