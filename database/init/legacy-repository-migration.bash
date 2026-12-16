#!/usr/bin/env bash
set -euo pipefail

# These pre-ledger migrations are needed on a fresh install. Replaying them
# after 044 recreates an obsolete table, since 044 itself is ledger-guarded.
# Serialize the check and DDL against concurrent removal by that migration.
case "${1##*/}" in
  004_repositories.sql|005_repository_metadata.sql) ;;
  *) echo "Expected a legacy repository migration" >&2; exit 1 ;;
esac
migration="$1"
shift
{
  cat <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:044-remove-repositories', 0));
SELECT NOT EXISTS (
  SELECT FROM schema_migrations WHERE version = '044-remove-repositories'
) AS needs_repositories \gset
\if :needs_repositories
SQL
  cat "$migration"
  printf '\n\\endif\nCOMMIT;\n'
} | "$@"
