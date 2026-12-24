#!/usr/bin/env bash
set -euo pipefail

# Checks a running production container: the API, the frontend and the proxy
# each run as a user of their own without capabilities, see only their own
# variables and cannot change any file of the image.
container="${1:?Usage: test-image-isolation.sh <container>}"

docker exec --interactive --user root "${container}" bash -s <<'CHECK'
set -euo pipefail
fail() {
  echo "$1" >&2
  exit 1
}

pid_of() {
  local pid
  for pid in /proc/[0-9]*; do
    # Next names its process after itself.
    if [[ "$(stat --format %U "${pid}" 2>/dev/null)" == "$1" ]] &&
      [[ "$(tr '\0' ' ' <"${pid}/cmdline" 2>/dev/null)" == *"$2"* ]]
    then
      echo "${pid#/proc/}"
      return
    fi
  done
  fail "$2 does not run as $1"
}

check() {
  local user="$1" pid status name variables
  shift 2
  pid="$(pid_of "${user}" "${program}")"
  status="$(cat "/proc/${pid}/status")"
  for name in CapInh CapPrm CapEff CapBnd CapAmb; do
    grep --quiet --extended-regexp "^${name}:\s+0+$" <<<"${status}" ||
      fail "${user} has capabilities"
  done
  grep --quiet --extended-regexp '^NoNewPrivs:\s+1$' <<<"${status}" ||
    fail "${user} may gain privileges"
  grep --quiet --extended-regexp '^Groups:\s*$' <<<"${status}" ||
    fail "${user} is in further groups"
  # Not even root in this container may read it, only the user itself.
  variables="$(setpriv --reuid="${user}" --regid="${user}" --clear-groups --bounding-set=-all \
    cat "/proc/${pid}/environ" | tr '\0' '\n' | cut --delimiter== --fields=1)"
  grep --quiet --line-regexp PATH <<<"${variables}" || fail "no variables of ${user}"
  for name in "$@"; do
    if grep --quiet --extended-regexp "^(${name})$" <<<"${variables}"; then
      fail "${user} can read ${name}"
    fi
  done
}

program=/app/bin/aeralyth-api
check aeralyth-api "${program}" 'PG.*' AERALYTH_EDGE_SECRET AERALYTH_BOOTSTRAP_ADMIN_PASSWORD
program=next-server
check aeralyth-web "${program}" DATABASE_URL 'PG.*' 'AWS_.*' '.*(SECRET|PASSWORD|TOKEN).*'
program=/usr/bin/caddy
check aeralyth-proxy "${program}" DATABASE_URL 'PG.*' 'AWS_.*' AERALYTH_SHARE_LINK_SECRET '.*(PASSWORD|TOKEN).*'

for user in aeralyth aeralyth-api aeralyth-web aeralyth-proxy; do
  writable="$(setpriv --reuid="${user}" --regid="${user}" --clear-groups \
    find / \( -path /proc -o -path /sys -o -path /dev -o -path /tmp \
      -o -path /var/tmp -o -path /run/lock -o -path "/var/lib/aeralyth/${user}" \) -prune \
    -o ! -type l -writable -print 2>/dev/null || true)"
  [[ -z "${writable}" ]] || fail "${user} can write to ${writable}"
done

# No program was started with an address that contains a password.
if grep --quiet --extended-regexp --text 'postgres(ql)?://[^@ ]*:[^@ ]*@' /proc/[0-9]*/cmdline 2>/dev/null; then
  fail "a password is part of an argument list"
fi
echo "Every part runs as its own user, without capabilities and with its own variables."
CHECK
