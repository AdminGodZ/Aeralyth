#!/usr/bin/env bash
set -uo pipefail

# Starts as root only to give the API, the frontend and the proxy a user of
# their own each. None of them can change the files of the image or read the
# variables of another; what a part reads has to be listed here.
project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/production-common.sh
source "${project_root}/scripts/production-common.sh"

api_variables="
  DATABASE_URL AWS_* BUCKET ENDPOINT ACCESS_KEY_ID SECRET_ACCESS_KEY REGION
  RAILWAY_ENVIRONMENT_ID RAILWAY_PROJECT_ID
  AERALYTH_API_HOST AERALYTH_API_PORT AERALYTH_COOKIE_SECURE AERALYTH_DB_*
  AERALYTH_E2EE_MODE AERALYTH_ENV AERALYTH_LOGIN_* AERALYTH_METADATA_QUOTA_BYTES
  AERALYTH_METRICS_TOKEN AERALYTH_MULTIPART_* AERALYTH_PASSWORD_*
  AERALYTH_RECURSIVE_* AERALYTH_REQUEST_* AERALYTH_S3_*
  AERALYTH_SHARE_LINK_SECRET AERALYTH_STORAGE_* AERALYTH_STRUCTURED_LOGS
  AERALYTH_UPLOAD_* AERALYTH_VISITOR_*
  RUST_LOG RUST_BACKTRACE MALLOC_* SSL_CERT_FILE SSL_CERT_DIR
  HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy
"
frontend_variables="
  HOSTNAME PORT NODE_* NEXT_* KEEP_ALIVE_TIMEOUT UV_THREADPOOL_SIZE
  AERALYTH_API_ORIGIN AERALYTH_API_TIMEOUT_MS AERALYTH_S3_CSP_ORIGIN
"
proxy_variables="
  PORT GOGC GOMAXPROCS GOMEMLIMIT
  AERALYTH_API_PORT AERALYTH_FRONTEND_PORT AERALYTH_TRUSTED_PROXY_RANGES
  AERALYTH_ALLOWED_EDGE_RANGES AERALYTH_CLOUDFLARE_RANGES AERALYTH_EDGE_SECRET
"

api_pid=""
frontend_pid=""
proxy_pid=""

stop_children() {
  trap - TERM INT
  for child_pid in "${api_pid}" "${frontend_pid}" "${proxy_pid}"; do
    if [[ -n "${child_pid}" ]] && kill -0 "${child_pid}" 2>/dev/null; then
      kill -TERM "${child_pid}" 2>/dev/null || true
    fi
  done
  for child_pid in "${api_pid}" "${frontend_pid}" "${proxy_pid}"; do
    if [[ -n "${child_pid}" ]]; then
      wait "${child_pid}" 2>/dev/null || true
    fi
  done
}

handle_signal() {
  stop_children
  exit 0
}

# Succeeds once a local service answers a request with 200. Bash opens the
# connection itself: starting a Node process for every probe would cost far
# more than the probe.
service_answers() {
  local port="$1"
  local path="$2"
  (
    exec 3<>"/dev/tcp/127.0.0.1/${port}" || exit 1
    printf 'GET %s HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' "${path}" >&3
    IFS= read -r -t 5 status_line <&3
    [[ "${status_line}" == "HTTP/1."?" 200 "* ]]
  ) 2>/dev/null
}

wait_for_service() {
  local service_name="$1"
  local port="$2"
  local path="$3"
  local service_pid="$4"
  local deadline=$((SECONDS + 60))

  while ((SECONDS < deadline)); do
    if ! kill -0 "${service_pid}" 2>/dev/null; then
      echo "${service_name} exited before becoming ready" >&2
      return 1
    fi
    if service_answers "${port}" "${path}"; then
      return 0
    fi
    sleep 0.05
  done

  echo "${service_name} did not become ready within 60 seconds" >&2
  return 1
}

trap handle_signal TERM INT

public_port="${PORT:-8080}"
frontend_port="${AERALYTH_FRONTEND_PORT:-3000}"
if [[ "${frontend_port}" == "${public_port}" ]]; then
  for candidate in 3000 3001 3002; do
    if [[ "${candidate}" != "${public_port}" ]]; then
      frontend_port="${candidate}"
      break
    fi
  done
fi

api_port=""
for candidate in "${AERALYTH_API_PORT:-8081}" 8081 18080 18081; do
  if [[ "${candidate}" != "${public_port}" && "${candidate}" != "${frontend_port}" ]]; then
    api_port="${candidate}"
    break
  fi
done
if [[ -z "${api_port}" ]]; then
  echo "No collision-free internal API port is available" >&2
  exit 1
fi

export AERALYTH_API_HOST=127.0.0.1
export AERALYTH_API_PORT="${api_port}"
export AERALYTH_API_ORIGIN="http://127.0.0.1:${api_port}"
export AERALYTH_FRONTEND_PORT="${frontend_port}"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required in production" >&2
  exit 1
fi
if [[ -n "${AERALYTH_EDGE_SECRET:-}" && "${#AERALYTH_EDGE_SECRET}" -lt 32 ]]; then
  echo "AERALYTH_EDGE_SECRET must contain at least 32 characters" >&2
  exit 1
fi
for name in AERALYTH_STORAGE_BACKEND AERALYTH_SHARE_LINK_SECRET AERALYTH_S3_CSP_ORIGIN; do
  [[ -n "${!name:-}" ]] || echo "${name} is not set" >&2
done
read -r -d '' -a known_variables <<<"${owner_variables} ${api_variables} ${frontend_variables} ${proxy_variables}"
for name in $(compgen -e AERALYTH_); do
  is_listed "${name}" "${known_variables[@]}" || echo "No part of the server reads ${name}" >&2
done

# The frontend takes longest and needs no database, so it starts first.
(
  export HOSTNAME=127.0.0.1 PORT="${frontend_port}"
  exec_as aeralyth-web "${frontend_variables}" node /app/frontend/server.js
) &
frontend_pid=$!

# shellcheck disable=SC2154 # sets the api_* variables read below
if ! load_database_connection; then
  stop_children
  exit 1
fi
export PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c client_min_messages=warning"

# Uses the API's own database role if the migration step could create it. An
# address given for the API counts without a check. The other default for the
# link secret is DATABASE_URL itself, which then has to stay the same.
api_url="${DATABASE_URL}"
role_check_pid=""
role_error="$(mktemp)"
if [[ -n "${AERALYTH_API_DATABASE_URL:-}" ]]; then
  api_url="${api_database_url}"
elif [[ -n "${api_role:-}" && -n "${AERALYTH_SHARE_LINK_SECRET:-}" ]]; then
  (
    export PGUSER="${api_role}" PGPASSWORD="${api_role_password}"
    exec_as aeralyth-api "PG*" psql -X -q -v ON_ERROR_STOP=1 \
      -f /app/database/production/api_role_check.sql
  ) 2>"${role_error}" &
  role_check_pid=$!
fi

if ! (
  exec_as aeralyth "PG*" psql -X -q -v ON_ERROR_STOP=1 \
    -f /app/database/production/preflight.sql
)
then
  echo "Production data preflight failed; refusing to start" >&2
  stop_children
  exit 1
fi
if [[ -n "${role_check_pid}" ]]; then
  if wait "${role_check_pid}"; then
    api_url="${api_database_url}"
  else
    echo "The API's database role cannot be used; the API uses DATABASE_URL: $(head -n 1 "${role_error}")" >&2
  fi
fi
rm -f -- "${role_error}"

(
  export DATABASE_URL="${api_url}"
  exec_as aeralyth-api "${api_variables}" /app/bin/aeralyth-api
) &
api_pid=$!

if ! wait_for_service "API" "${api_port}" /health/ready "${api_pid}"; then
  stop_children
  exit 1
fi
if ! wait_for_service "frontend" "${frontend_port}" /login "${frontend_pid}"; then
  stop_children
  exit 1
fi

(
  # Binding a port below 1024 is the one thing that takes a capability.
  ((public_port < 1024)) && kept_capability=",+net_bind_service"
  exec_as aeralyth-proxy "${proxy_variables}" \
    /usr/bin/caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
) &
proxy_pid=$!

wait -n "${api_pid}" "${frontend_pid}" "${proxy_pid}"
exit_code=$?
if [[ "${exit_code}" -eq 0 ]]; then
  exit_code=1
fi
stop_children
exit "${exit_code}"
