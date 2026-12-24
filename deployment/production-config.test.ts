import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("Railway production deployment", () => {
  it("builds a non-root standalone image with all three runtime processes", () => {
    const dockerfile = read("Dockerfile");
    expect(read("next.config.ts")).toContain('output: "standalone"');
    expect(dockerfile).toContain("/workspace/.next/standalone");
    expect(dockerfile).toContain("/workspace/.next/static");
    expect(dockerfile).toContain("/workspace/public");
    expect(dockerfile).toContain("postgresql-client");
    expect(dockerfile).toContain("USER aeralyth");

    const cacheMounts = dockerfile.match(/--mount=type=cache,[^\s\\]+/g) ?? [];
    expect(cacheMounts).toHaveLength(2);
    expect(dockerfile).toContain("target=/root/.npm");
    expect(dockerfile).toContain("target=/workspace/.next/cache");
    expect(dockerfile).not.toContain("COPY . .");
    expect(dockerfile).toContain("COPY deployment/worker-assets");
    expect(dockerfile).toContain("COPY deployment/api-routing.ts");
    // The Rust dependency layer must be exportable and never supply a
    // placeholder executable when source timestamps predate the cache.
    const backend = dockerfile
      .split("AS backend-build")[1]
      .split("FROM caddy")[0];
    expect(backend).not.toContain("--mount=type=cache");
    expect(backend).toMatch(
      /cargo build --release --locked.*cargo clean --release --package aeralyth-api.*COPY backend\/src.*cargo build --release --frozen/s,
    );
    const railwayCachePrefix = "s/be1490eb-fe3f-4375-9927-54973fbfdd67-";
    const cacheIds = cacheMounts.map((mount) => {
      const options = Object.fromEntries(
        mount.split(",").map((option) => option.split("=", 2)),
      );
      expect(options.id).toBe(`${railwayCachePrefix}${options.target}`);
      return options.id;
    });
    expect(new Set(cacheIds).size).toBe(cacheIds.length);

    const startup = read("scripts/start-production.sh");
    expect(startup).toContain("/app/bin/aeralyth-api");
    expect(startup).toContain("node /app/frontend/server.js");
    expect(startup).toContain("caddy run");
    expect(startup).toContain("wait -n");

    const apiStart = startup.indexOf("/app/bin/aeralyth-api &");
    const frontendStart = startup.indexOf("node /app/frontend/server.js &");
    const apiReady = startup.indexOf('wait_for_service "API"');
    const frontendReady = startup.indexOf('wait_for_service "frontend"');
    const proxyStart = startup.indexOf("/usr/bin/caddy run");
    expect(frontendStart).toBeGreaterThan(apiStart);
    expect(apiReady).toBeGreaterThan(frontendStart);
    expect(frontendReady).toBeGreaterThan(apiReady);
    expect(proxyStart).toBeGreaterThan(frontendReady);
  });

  it("routes API traffic directly to Actix and everything else to Next", () => {
    const caddyfile = read("deployment/Caddyfile");
    const apiMatcher = caddyfile.indexOf(
      "@api path /api/* /health /health/* /metrics",
    );
    const apiTarget = caddyfile.indexOf(
      "reverse_proxy 127.0.0.1:{$AERALYTH_API_PORT:8081}",
    );
    const frontendTarget = caddyfile.indexOf(
      "reverse_proxy 127.0.0.1:{$AERALYTH_FRONTEND_PORT:3000}",
    );
    expect(apiMatcher).toBeGreaterThan(-1);
    expect(apiTarget).toBeGreaterThan(apiMatcher);
    expect(frontendTarget).toBeGreaterThan(apiTarget);
    const startup = read("scripts/start-production.sh");
    expect(startup).toContain('public_port="' + "$" + '{PORT:-8080}"');
    expect(startup).toContain(
      '"' + "$" + '{candidate}" != "' + "$" + '{public_port}"',
    );
    expect(startup).toContain(
      'export AERALYTH_API_PORT="' + "$" + '{api_port}"',
    );
    expect(startup).toContain('PORT="' + "$" + '{frontend_port}"');
    expect(read("Dockerfile")).toContain(
      "AERALYTH_API_ORIGIN=http://127.0.0.1:8081",
    );
    expect(caddyfile).toContain(":{$PORT:8080}");
    expect(caddyfile).not.toContain("reverse_proxy 127.0.0.1:8080");
  });

  it("forwards only the client address Caddy resolved through trusted proxies", () => {
    const caddyfile = read("deployment/Caddyfile");
    const globalOptions = caddyfile.split(":{$PORT:8080}")[0];
    expect(globalOptions).toContain(
      "trusted_proxies static {$AERALYTH_TRUSTED_PROXY_RANGES:100.64.0.0/10}",
    );
    expect(globalOptions).toContain("client_ip_headers X-Forwarded-For");
    expect(globalOptions).not.toContain("0.0.0.0/0");
    const apiProxy = caddyfile
      .split("reverse_proxy 127.0.0.1:{$AERALYTH_API_PORT:8081} {")[1]
      ?.split("\n\t\t\t}")[0];
    expect(apiProxy).toContain(
      "header_up X-Forwarded-For {vars.client_address}",
    );
  });

  it("takes the visitor from CF-Connecting-IP only for requests Cloudflare relayed", () => {
    const caddyfile = read("deployment/Caddyfile");
    const cloudflare = caddyfile
      .split("@throughCloudflare {")[1]
      ?.split("\n\t}")[0];
    // Without the address check, anyone reaching the origin could choose the
    // address their login attempts are counted against.
    expect(cloudflare).toContain("client_ip {$AERALYTH_CLOUDFLARE_RANGES:");
    expect(cloudflare).toContain("173.245.48.0/20");
    expect(cloudflare).toContain("2606:4700::/32");
    expect(cloudflare).toContain("header CF-Connecting-IP *");

    // The API counts requests by this address, also those that Next sends while
    // it renders a page. The fallback must be assigned first; `route` keeps
    // this literal order.
    const routes = caddyfile.split("\t\troute {").slice(1);
    expect(routes).toHaveLength(2);
    expect(routes[0]).toContain("{$AERALYTH_API_PORT:8081}");
    expect(routes[1]).toContain("{$AERALYTH_FRONTEND_PORT:3000}");
    for (const route of routes) {
      const fallback = route.indexOf("vars client_address {client_ip}");
      const visitor = route.indexOf(
        "vars @throughCloudflare client_address {http.request.header.CF-Connecting-IP}",
      );
      const proxy = route.indexOf("reverse_proxy");
      expect(fallback).toBeGreaterThanOrEqual(0);
      expect(visitor).toBeGreaterThan(fallback);
      expect(proxy).toBeGreaterThan(visitor);
      expect(
        route.indexOf("header_up X-Forwarded-For {vars.client_address}"),
      ).toBeGreaterThan(proxy);
    }
  });

  it("bounds public HTTP lifetimes without imposing a short large-body deadline", () => {
    const caddyfile = read("deployment/Caddyfile");
    expect(caddyfile).toContain("read_header 10s");
    expect(caddyfile).toContain("read_body 10m");
    expect(caddyfile).toContain("write 30m");
    expect(caddyfile).toContain("idle 2m");
    expect(caddyfile).toContain("max_header_size 64KB");
    expect(caddyfile).toContain("grace_period 30s");
  });

  it("pins browsers to HTTPS on every response", () => {
    const site = read("deployment/Caddyfile").split(":{$PORT:8080} {")[1];
    const siteDirectives = site?.split("encode zstd gzip {")[0];
    expect(siteDirectives).toContain(
      'header Strict-Transport-Security "max-age=31536000; includeSubDomains"',
    );
  });

  it("compresses text responses but excludes encrypted and object bodies", () => {
    const caddyfile = read("deployment/Caddyfile");
    const encode = caddyfile
      .split("encode zstd gzip {")[1]
      ?.split("handle /workers/*")[0];
    expect(encode).toBeTruthy();
    expect(encode).toContain("minimum_length 1024");
    expect(encode).toContain("application/json*");
    expect(encode).toContain("text/html*");
    expect(encode).toContain("text/css*");
    expect(encode).toContain("text/plain*");
    expect(encode).not.toContain("text/*");
    expect(encode).not.toContain("text/event-stream");
    expect(encode).not.toContain("application/octet-stream");
    expect(encode).not.toContain("application/vnd.aeralyth");
  });

  it("can refuse callers that skipped the edge network", () => {
    const caddyfile = read("deployment/Caddyfile");
    const lock = caddyfile
      .split("@outsideEdge {")[1]
      ?.split("handle /workers/*")[0];
    // Admits everyone unless a deployment lists its edge addresses.
    expect(lock).toContain(
      "not client_ip {$AERALYTH_ALLOWED_EDGE_RANGES:0.0.0.0/0 ::/0}",
    );
    // Railway probes health from inside its own network.
    expect(lock).toContain("not path /health /health/*");
    // `respond` alone would sort after every `handle` and never run.
    expect(lock).toContain("rewrite @outsideEdge /forbidden-origin");
    expect(lock).toContain("handle /forbidden-origin {");
    expect(lock).toContain(" 403");
  });

  it("serves built scripts and styles compressed ahead of time", () => {
    const dockerfile = read("Dockerfile");
    // Compression has to follow the build that names the files.
    expect(dockerfile).toContain(
      "npm run build && node scripts/precompress-static.mjs",
    );
    expect(dockerfile).toContain(
      "ln -s /app/frontend/.next/static /app/static-root/_next/static",
    );

    // Caddy 2.10.1 through 2.11.0 answer a precompressed file with 206
    // Partial Content, which a CDN does not cache.
    const [, major, minor, patch] =
      /FROM caddy:(\d+)\.(\d+)\.(\d+)-alpine/u.exec(dockerfile)?.map(Number) ??
      [];
    expect(major * 1_000_000 + minor * 1_000 + patch).toBeGreaterThanOrEqual(
      2_011_001,
    );

    const caddyfile = read("deployment/Caddyfile");
    const built = caddyfile.slice(
      caddyfile.indexOf("@builtAsset {"),
      caddyfile.indexOf("@api path"),
    );
    expect(built).toContain("@builtAsset {");
    // Only files on disk are taken from Next, which still answers the rest.
    expect(built).toContain("path_regexp ^/_next/static/.+\\.(css|js)$");
    expect(built).toContain("root /app/static-root");
    expect(built).toContain("handle @builtAsset {");
    expect(built).toContain("precompressed br gzip");
    expect(built).toContain(
      'header Cache-Control "public, max-age=31536000, immutable"',
    );
    expect(
      caddyfile.split("handle /workers/*")[1]?.split("@builtAsset {")[0],
    ).toContain("precompressed br gzip");
  });

  it("serves content-named browser workers with immutable caching", () => {
    const caddyfile = read("deployment/Caddyfile");
    expect(caddyfile).toContain("handle /workers/*");
    expect(caddyfile).toContain("@existingWorker file");
    expect(caddyfile).toContain("root * /app/frontend/public");
    expect(caddyfile).toContain("file_server");
    expect(caddyfile).toContain(
      'Cache-Control "public, max-age=31536000, immutable"',
    );
    expect(caddyfile).toContain(
      'CDN-Cache-Control "public, max-age=31536000, immutable"',
    );
    expect(caddyfile).toContain('header Cache-Control "no-store"');
    expect(caddyfile).toContain(
      'respond "Worker asset unavailable. Reload the application and retry." 404',
    );
  });

  it("blocks activation unless migrations and health checks succeed", () => {
    const config = JSON.parse(read("railway.json")) as {
      build: { builder: string; dockerfilePath: string };
      deploy: {
        preDeployCommand: string[];
        healthcheckPath: string;
        restartPolicyType: string;
        overlapSeconds: number;
        drainingSeconds: number;
      };
    };
    expect(config.build).toEqual({
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    });
    expect(config.deploy.preDeployCommand).toEqual([
      "/app/scripts/migrate-production.sh",
    ]);
    expect(config.deploy.healthcheckPath).toBe("/health/ready");
    expect(config.deploy.restartPolicyType).toBe("ON_FAILURE");
    expect(config.deploy.overlapSeconds).toBe(0);
    expect(config.deploy.drainingSeconds).toBe(30);
  });

  it("gates every master deployment on the complete GitHub workflow", () => {
    const workflow = read(".github/workflows/performance.yml");
    expect(workflow).toContain("push:\n    branches:\n      - master");
    expect(workflow).not.toMatch(/^\s+paths(?:-ignore)?:/m);
    expect(workflow).toContain("Frontend quality and production build");
    expect(workflow).toContain("Backend, migrations, and latency regressions");
    expect(workflow).toContain("Railway production image smoke test");
    expect(workflow).toContain("Railway deployment config");
    expect(workflow).toContain("npm run validate:railway");
    expect(workflow).toContain(
      "git diff --exit-code -- src/generated/worker-assets.ts",
    );
    // Page-load, navigation and preview budgets in a real browser against
    // the production image (performance/page-load-budgets.json).
    expect(workflow).toContain("node performance/page-load.mjs");
    expect(workflow).toContain("performance/page-load-budget.node-test.mjs");
    expect(workflow).toContain(
      "python3 database/tests/run_audit_suite.py --shard",
    );
    expect(workflow).toContain("shard: [core, indexes, progress, tree]");
    expect(workflow).toContain("fail-fast: false");
    expect(workflow).toContain("needs: database-audit");
    expect(workflow).toContain('needs.database-audit.result }}" = success');
    expect(workflow.match(/npm run db:migrate\b/g)).toHaveLength(2);
    expect(read("database/tests/run_audit_suite.py")).toContain(
      '"production-preflight-fresh"',
    );
    expect(workflow).toContain("-e AERALYTH_ENV=production");
    expect(workflow).toContain("-e AERALYTH_ENV=Production");
    expect(
      workflow.match(/uses: \.\/\.github\/actions\/ci-services/g),
    ).toHaveLength(2);
    const services = read(".github/actions/ci-services/action.yml");
    expect(services).toContain(
      "hashFiles('.github/fixtures/minio.Dockerfile')",
    );
    expect(services).toContain('docker load --input "$archive"');
    expect(services).toContain(
      "docker build --tag aeralyth-ci-minio --file .github/fixtures/minio.Dockerfile .github/fixtures",
    );
    expect(services).toContain("          aeralyth-ci-minio \\");
    expect(workflow).toContain("-e AERALYTH_STORAGE_BACKEND=s3");
    expect(workflow).toContain("-e AERALYTH_E2EE_MODE=migrate");
    expect(workflow).toContain("-e AERALYTH_COOKIE_SECURE=true");
    expect(workflow).toContain('--publish "18081:' + "$" + '{public_port}"');
    expect(workflow).toContain("smoke_port 8080 8081");
    expect(workflow).toContain("smoke_port 8081 18080");
    expect(workflow).toMatch(/verify_worker "\$\{vault_worker_path\}"/u);
    expect(workflow).toMatch(/verify_worker "\$\{zip_worker_path\}"/u);
    expect(workflow).toMatch(/verify_worker "\$\{checksum_worker_path\}"/u);
    expect(workflow).toContain(
      "cache-control: public, max-age=31536000, immutable",
    );
    expect(workflow).toContain(
      "cdn-cache-control: public, max-age=31536000, immutable",
    );
  });

  it("refuses a fresh production database with the local seed password", () => {
    const migrations = read("scripts/migrate-production.sh");
    const preflight = read("database/production/preflight.sql");
    expect(migrations).toContain("[0-9][0-9][0-9]_*.sql");
    expect(migrations).toContain("database/production/preflight.sql");
    expect(migrations).not.toContain("AERALYTH_ENV");
    expect(migrations).not.toContain("RAILWAY_PROJECT_ID");
    expect(migrations).toContain("database/production/bootstrap_admin.sql");
    expect(read("scripts/start-production.sh")).toContain(
      "/app/database/production/preflight.sql",
    );
    expect(migrations).toContain("client_min_messages=warning");
    // The release that still serves may hold the locks a migration needs.
    expect(migrations).toContain('grep -q "deadlock detected"');
    expect(preflight).toContain(
      "production requires a restored active administrator account",
    );
    expect(preflight).toContain("role = 'admin'");
    expect(preflight).toContain("production refuses to start");
    // The seed credential, and the one databases created before the seed
    // account was renamed may still hold.
    expect(read("database/init/001_auth.sql")).toContain(
      "VALUES ('usr_aeralyth', 'aeralyth', crypt('aeralyth', gen_salt('bf')), 'admin')",
    );
    const bootstrap = read("database/production/bootstrap_admin.sql");
    for (const seedPassword of ["aeralyth", "admingod"]) {
      const seedCheck = `password_hash = crypt('${seedPassword}', password_hash)`;
      expect(preflight).toContain(seedCheck);
      expect(bootstrap).toContain(
        `id = 'usr_${seedPassword}' AND ${seedCheck}`,
      );
    }
    expect(read("database/tests/fresh_production_preflight.sh")).toContain(
      "no active administrator",
    );
  });

  it("allows direct S3 requests only from the production frontend", () => {
    const cors = JSON.parse(
      read("deployment/railway-s3-cors.production.json"),
    ) as {
      CORSRules: Array<{ AllowedOrigins: string[] }>;
    };
    expect(cors.CORSRules).toHaveLength(1);
    expect(cors.CORSRules[0]?.AllowedOrigins).toEqual([
      "https://cloud.admingod.ch",
    ]);
  });
});
