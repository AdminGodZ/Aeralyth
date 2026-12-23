# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS frontend-build
WORKDIR /workspace
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=s/be1490eb-fe3f-4375-9927-54973fbfdd67-/root/.npm,target=/root/.npm \
    npm ci --no-audit --no-fund
COPY next.config.ts tsconfig.json postcss.config.mjs components.json ./
COPY deployment/api-routing.ts ./deployment/
COPY deployment/worker-assets ./deployment/worker-assets
COPY scripts/worker-asset-store.mjs scripts/write-zip-assets.mjs scripts/write-worker-assets.mjs scripts/precompress-static.mjs ./scripts/
COPY public ./public
COPY src ./src
RUN --mount=type=cache,id=s/be1490eb-fe3f-4375-9927-54973fbfdd67-/workspace/.next/cache,target=/workspace/.next/cache \
    npm run build && node scripts/precompress-static.mjs

FROM rust:1.98-bookworm AS backend-build
WORKDIR /workspace/backend
COPY backend/Cargo.toml backend/Cargo.lock ./
# BuildKit exports ordinary layers to the remote cache, but not cache mounts.
# Keep the registry and compiled dependencies together. Remove the placeholder
# and its fingerprints even if the checked-out sources have older timestamps.
RUN mkdir src && echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked && \
    cargo clean --release --package aeralyth-api && \
    rm src/main.rs && test ! -e target/release/aeralyth-api
COPY backend/src ./src
# --frozen keeps this step offline. Railway's builder rejects RUN --network.
RUN cargo build --release --frozen && \
    cp target/release/aeralyth-api /tmp/aeralyth-api

FROM caddy:2.11.9-alpine AS caddy-binary

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    AERALYTH_API_HOST=127.0.0.1 \
    AERALYTH_API_PORT=8081 \
    AERALYTH_API_ORIGIN=http://127.0.0.1:8081 \
    AERALYTH_FRONTEND_PORT=3000 \
    HOSTNAME=127.0.0.1 \
    NEXT_TELEMETRY_DISABLED=1

RUN apt-get update && \
    apt-get install --yes --no-install-recommends ca-certificates postgresql-client && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --system --gid 1001 aeralyth && \
    useradd --system --uid 1001 --gid aeralyth --create-home aeralyth

WORKDIR /app
COPY --from=caddy-binary /usr/bin/caddy /usr/bin/caddy
COPY --from=backend-build /tmp/aeralyth-api /app/bin/aeralyth-api
COPY --from=frontend-build --chown=aeralyth:aeralyth /workspace/.next/standalone /app/frontend
COPY --from=frontend-build --chown=aeralyth:aeralyth /workspace/.next/static /app/frontend/.next/static
COPY --from=frontend-build --chown=aeralyth:aeralyth /workspace/public /app/frontend/public
COPY --chown=aeralyth:aeralyth deployment/Caddyfile /etc/caddy/Caddyfile
COPY --chown=aeralyth:aeralyth database/init /app/database/init
COPY --chown=aeralyth:aeralyth database/production /app/database/production
COPY --chown=aeralyth:aeralyth scripts /app/scripts
# Caddy serves built scripts and styles itself. It needs them under their
# public path, which the standalone server keeps one directory deeper.
RUN chmod 0755 /app/bin/aeralyth-api /app/scripts/*.sh && \
    mkdir -p /app/static-root/_next && \
    ln -s /app/frontend/.next/static /app/static-root/_next/static

USER aeralyth
EXPOSE 8080
CMD ["/app/scripts/start-production.sh"]
