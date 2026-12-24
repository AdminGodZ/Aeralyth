import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { project } from "railway/iac";

import evaluate, { partial } from "../.railway/railway.ts";

const at = (path) => new URL(`../${path}`, import.meta.url);
const dockerfile = await readFile(at("Dockerfile"), "utf8");

// Railway lets one of these win over the settings that were applied.
for (const file of ["railway.json", "railway.toml"]) {
  assert.ok(!existsSync(at(file)), `${file} would replace .railway/railway.ts`);
}

const { name, variables, resources } = await evaluate({}, project);
// Without a partial name an apply would delete what the file leaves out.
assert.equal(partial, "aeralyth");
assert.equal(name, "Aeralyth");
assert.deepEqual(variables, { managed: false });
assert.deepEqual(
  resources.map(({ address }) => address),
  ["service.aeralyth"],
);

const [{ source, build, deploy }] = resources;
assert.equal(source.branch, "master");
assert.equal(source.checkSuites, true, "a deployment must wait for CI");
assert.equal(build.builder, "DOCKERFILE");
assert.equal(build.dockerfilePath, "Dockerfile");
assert.deepEqual(deploy.preDeployCommand, [
  "/app/scripts/migrate-production.sh",
]);
assert.equal(deploy.startCommand, "/app/scripts/start-production.sh");
assert.equal(deploy.healthcheckPath, "/health/ready");
assert.equal(deploy.healthcheckTimeout, 300);
assert.equal(deploy.restartPolicyType, "ON_FAILURE");
assert.equal(deploy.restartPolicyMaxRetries, 5);
assert.equal(deploy.overlapSeconds, 0);
assert.equal(deploy.drainingSeconds, 30);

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
