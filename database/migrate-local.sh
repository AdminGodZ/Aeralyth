#!/usr/bin/env bash
set -euo pipefail

# One Compose invocation, still one clean psql session per migration. Use the
# checkout's ordered list so a missing file in the container fails the gate.
database="${1:-aeralyth}"
if (( $# )); then shift; fi
if (( $# == 0 )); then
  set -- database/init/[0-9][0-9][0-9]_*.sql
fi
docker compose exec -T postgres sh -ec '
  database="$1"
  shift
  for migration do
    file="/docker-entrypoint-initdb.d/${migration##*/}"
    echo "Applying ${migration##*/} to $database"
    case "${migration##*/}" in
      004_repositories.sql|005_repository_metadata.sql)
        bash /docker-entrypoint-initdb.d/legacy-repository-migration.bash "$file" \
          psql -Xq -v ON_ERROR_STOP=1 -U aeralyth -d "$database" ;;
      *)
        psql -Xq -v ON_ERROR_STOP=1 -U aeralyth -d "$database" -f "$file" ;;
    esac
  done
' sh "$database" "$@"
