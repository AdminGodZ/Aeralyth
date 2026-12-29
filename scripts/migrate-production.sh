#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/production-common.sh
source "${project_root}/scripts/production-common.sh"

if [[ "$(id -u)" -eq 0 ]]; then
  exec_as aeralyth "${owner_variables}" bash "${BASH_SOURCE[0]}" "$@"
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required for database migrations" >&2
  exit 1
fi
load_database_connection

shopt -s nullglob
migrations=("${project_root}"/database/init/[0-9][0-9][0-9]_*.sql)

if [[ "${#migrations[@]}" -eq 0 ]]; then
  echo "No database migrations were found" >&2
  exit 1
fi

export PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c client_min_messages=warning"

# The release that still answers requests locks the same tables. When that ends
# in a deadlock, PostgreSQL cancels one side. A migration is one transaction, so
# it left nothing behind and can run again.
error_log="$(mktemp)"
trap 'rm -f -- "${error_log}"' EXIT
apply_migration() {
  local attempt status
  for attempt in 1 2 3 4 5; do
    status=0
    "$@" 2>"${error_log}" || status=$?
    cat -- "${error_log}" >&2
    if [[ "${status}" -eq 0 ]] || ! grep -q "deadlock detected" "${error_log}"; then
      return "${status}"
    fi
    echo "The running release was in the way (attempt ${attempt} of 5)" >&2
    sleep "${attempt}"
  done
  return "${status}"
}

for migration in "${migrations[@]}"; do
  echo "Applying $(basename -- "${migration}")"
  case "${migration##*/}" in
    004_repositories.sql|005_repository_metadata.sql)
      apply_migration bash "${project_root}/database/init/legacy-repository-migration.bash" "${migration}" \
        psql -X -v ON_ERROR_STOP=1 ;;
    *)
      apply_migration psql -X -v ON_ERROR_STOP=1 -f "${migration}" ;;
  esac
done

if [[ -n "${AERALYTH_BOOTSTRAP_ADMIN_PASSWORD:-}" ]]; then
  if [[ "${#AERALYTH_BOOTSTRAP_ADMIN_PASSWORD}" -lt 32 ]]; then
    echo "AERALYTH_BOOTSTRAP_ADMIN_PASSWORD must contain at least 32 characters" >&2
    exit 1
  fi
  echo "Replacing the local seed administrator password"
  psql -X -q -v ON_ERROR_STOP=1 \
    -f "${project_root}/database/production/bootstrap_admin.sql"
fi

psql -X -q -v ON_ERROR_STOP=1 \
  -f "${project_root}/database/production/inactive_seed_accounts.sql"

# The image is a production artifact, so the seed credential check never
# depends on deployment-specific environment labels.
echo "Running production data preflight"
psql -X -v ON_ERROR_STOP=1 \
  -f "${project_root}/database/production/preflight.sql"

# A browser that signed in to a seed account left only a hash of what it derives
# from the password, which takes the API's own code to compare.
api_binary="${project_root}/bin/aeralyth-api"
if [[ -x "${api_binary}" ]]; then
  psql -X -q -At -F $'\t' -v ON_ERROR_STOP=1 \
    -f "${project_root}/database/production/moved_seed_accounts.sql" |
    "${api_binary}" check-seed-passwords
fi

# The API works with rows and never changes the schema, so it gets a role that
# can do no more. Where that is not possible it keeps using DATABASE_URL.
if [[ -z "${api_role:-}" ]]; then
  echo "DATABASE_URL holds no password to derive the API's database role from; the API uses DATABASE_URL"
elif [[ "${api_role}" != "${PGUSER:-}" ]]; then
  echo "Preparing the database role of the API"
  if ! psql -X -q -v ON_ERROR_STOP=1 \
    -f "${project_root}/database/production/api_role.sql" 2>"${error_log}"
  then
    echo "The API's database role is not available; the API uses DATABASE_URL: $(grep -m 1 'ERROR' "${error_log}" || head -n 1 "${error_log}")" >&2
  fi
fi
