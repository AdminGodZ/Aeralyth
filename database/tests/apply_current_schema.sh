#!/usr/bin/env bash
set -euo pipefail

# Historical migration benchmarks keep their original schemas until measurements
# finish. Current backend query-contract tests then need every current migration.
test_database="${1:?test database is required}"
case "${test_database}" in
  aeralyth_*) ;;
  *) echo 'Current-schema contract setup requires a dedicated test database' >&2; exit 1 ;;
esac
bash database/migrate-local.sh "${test_database}" >/dev/null
