# syntax=docker/dockerfile:1.7.1@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

# Images are pinned by digest; the tag in front says what it was. The README
# describes how to refresh them.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS frontend-build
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

FROM rust:1.98.0-bookworm@sha256:82150a52ec202c1b14d7817e14516c392bb7f5cfebd88f1ed531cb37ebd39922 AS backend-build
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

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS caddy-binary

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
ENV NODE_ENV=production \
    AERALYTH_API_HOST=127.0.0.1 \
    AERALYTH_API_PORT=8081 \
    AERALYTH_API_ORIGIN=http://127.0.0.1:8081 \
    AERALYTH_FRONTEND_PORT=3000 \
    HOSTNAME=127.0.0.1 \
    NEXT_TELEMETRY_DISABLED=1

# One user each for the database scripts, the API, the frontend and the proxy.
# The only directory each can write to is its own home.
RUN apt-get update && \
    apt-get install --yes --no-install-recommends ca-certificates postgresql-client && \
    rm -rf /var/lib/apt/lists/* && \
    for user in aeralyth aeralyth-api aeralyth-web aeralyth-proxy; do \
      useradd --system --user-group --home-dir "/var/lib/aeralyth/${user}" "${user}" && \
      install --directory --mode 0700 --owner "${user}" --group "${user}" \
        "/var/lib/aeralyth/${user}" "/var/lib/aeralyth/${user}/tmp" || exit 1; \
    done

WORKDIR /app
COPY --from=caddy-binary /usr/bin/caddy /usr/bin/caddy
COPY --from=backend-build /tmp/aeralyth-api /app/bin/aeralyth-api
COPY --from=frontend-build /workspace/.next/standalone /app/frontend
COPY --from=frontend-build /workspace/.next/static /app/frontend/.next/static
COPY --from=frontend-build /workspace/public /app/frontend/public
COPY deployment/Caddyfile /etc/caddy/Caddyfile
COPY database/init /app/database/init
COPY database/production /app/database/production
COPY scripts/database-connection.mjs scripts/production-common.sh scripts/migrate-production.sh scripts/start-production.sh /app/scripts/
# Caddy serves built scripts and styles itself. It needs them under their
# public path, which the standalone server keeps one directory deeper. The
# server's own cache is the only thing it writes.
RUN chmod 0755 /app/bin/aeralyth-api /app/scripts/*.sh && \
    mkdir -p /app/static-root/_next && \
    ln -s /app/frontend/.next/static /app/static-root/_next/static && \
    rm -rf /app/frontend/.next/cache && \
    ln -s /var/lib/aeralyth/aeralyth-web/cache /app/frontend/.next/cache && \
    install --directory --mode 0700 --owner aeralyth-web --group aeralyth-web \
      /var/lib/aeralyth/aeralyth-web/cache

# The start script hands each part its own user and gives up root for all of
# them. The migration script gives it up for itself.
EXPOSE 8080
CMD ["/app/scripts/start-production.sh"]
