#!/usr/bin/env bash
set -uo pipefail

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
if ! PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c client_min_messages=warning" \
  psql "${DATABASE_URL}" -X -q -v ON_ERROR_STOP=1 \
  -f /app/database/production/preflight.sql
then
  echo "Production data preflight failed; refusing to start" >&2
  exit 1
fi

/app/bin/aeralyth-api &
api_pid=$!

HOSTNAME=127.0.0.1 PORT="${frontend_port}" node /app/frontend/server.js &
frontend_pid=$!

if ! wait_for_service "API" "${api_port}" /health/ready "${api_pid}"; then
  stop_children
  exit 1
fi
if ! wait_for_service "frontend" "${frontend_port}" /login "${frontend_pid}"; then
  stop_children
  exit 1
fi

/usr/bin/caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
proxy_pid=$!

wait -n "${api_pid}" "${frontend_pid}" "${proxy_pid}"
exit_code=$?
if [[ "${exit_code}" -eq 0 ]]; then
  exit_code=1
fi
stop_children
exit "${exit_code}"
