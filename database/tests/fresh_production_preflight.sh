#!/usr/bin/env bash
set -euo pipefail

test_database="aeralyth_production_preflight_${$}"
api_role="${test_database}_api"
other_role="${test_database}_other"

cleanup() {
  docker compose exec -T postgres dropdb -U aeralyth --if-exists "${test_database}" >/dev/null
  docker compose exec -T postgres dropuser -U aeralyth --if-exists "${api_role}" >/dev/null
  docker compose exec -T postgres dropuser -U aeralyth --if-exists "${other_role}" >/dev/null
}

trap cleanup EXIT

docker compose exec -T postgres createdb -U aeralyth "${test_database}"
docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  -f /docker-entrypoint-initdb.d/001_auth.sql >/dev/null

if docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/preflight.sql >/dev/null 2>&1
then
  echo "production preflight accepted the local seed password" >&2
  exit 1
fi

bootstrap_password="production-test-bootstrap-password-0000"
docker compose exec -T \
  -e AERALYTH_BOOTSTRAP_ADMIN_PASSWORD="${bootstrap_password}" \
  postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/bootstrap_admin.sql >/dev/null

docker compose exec -T \
  -e AERALYTH_BOOTSTRAP_ADMIN_PASSWORD="replacement-bootstrap-password-000000" \
  postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/bootstrap_admin.sql >/dev/null

bootstrap_kept="$(docker compose exec -T postgres psql \
  -tA \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  -c "SELECT password_hash = crypt('${bootstrap_password}', password_hash) FROM users WHERE id = 'usr_aeralyth';")"
if [[ "${bootstrap_kept}" != "t" ]]; then
  echo "production bootstrap overwrote a password that was no longer the local seed" >&2
  exit 1
fi

docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  -c "ALTER TABLE users DISABLE TRIGGER USER; UPDATE users SET role = 'user' WHERE id = 'usr_aeralyth'; ALTER TABLE users ENABLE TRIGGER USER;" >/dev/null

if docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/preflight.sql >/dev/null 2>&1
then
  echo "production preflight accepted a database with no active administrator" >&2
  exit 1
fi

docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  -c "ALTER TABLE users DISABLE TRIGGER USER; UPDATE users SET role = 'admin' WHERE id = 'usr_aeralyth'; ALTER TABLE users ENABLE TRIGGER USER;" >/dev/null

docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/preflight.sql >/dev/null

# A database created before the seed account was renamed still carries the old
# seed credential. It must be refused and bootstrapped the same way.
docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  -c "INSERT INTO users (id, username, password_hash, role) VALUES ('usr_admingod', 'admingod', crypt('admingod', gen_salt('bf')), 'admin');" >/dev/null

if docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/preflight.sql >/dev/null 2>&1
then
  echo "production preflight accepted the previous seed password" >&2
  exit 1
fi

docker compose exec -T \
  -e AERALYTH_BOOTSTRAP_ADMIN_PASSWORD="${bootstrap_password}" \
  postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/bootstrap_admin.sql >/dev/null

docker compose exec -T postgres psql \
  -q \
  -v ON_ERROR_STOP=1 \
  -U aeralyth \
  -d "${test_database}" \
  < database/production/preflight.sql >/dev/null

# A disabled account cannot sign in, so its seed password is replaced instead
# of stopping the deployment. Other passwords stay as they are.
run_sql() {
  docker compose exec -T postgres psql -X -q -tA -v ON_ERROR_STOP=1 \
    -U aeralyth -d "${test_database}" "$@"
}
run_sql -c "INSERT INTO users (id, username, password_hash, role, status) VALUES
  ('usr_off', 'off', crypt('admingod', gen_salt('bf', 4)), 'user', 'disabled'),
  ('usr_kept', 'kept', crypt('own password', gen_salt('bf', 4)), 'user', 'disabled');"
warning="$(run_sql <database/production/inactive_seed_accounts.sql 2>&1)"
if [[ "${warning}" != *"account off is disabled"* || "${warning}" == *kept* ]]; then
  echo "the disabled account with the seed password was not reported: ${warning}" >&2
  exit 1
fi
if [[ -n "$(run_sql <database/production/inactive_seed_accounts.sql 2>&1)" ]]; then
  echo "the seed password of a disabled account was not replaced" >&2
  exit 1
fi
passwords="$(run_sql -c "SELECT string_agg((password_hash = crypt(CASE id
  WHEN 'usr_off' THEN 'admingod' WHEN 'usr_kept' THEN 'own password' ELSE '${bootstrap_password}'
END, password_hash))::text, ',' ORDER BY id) FROM users WHERE id IN ('usr_off', 'usr_kept', 'usr_aeralyth');")"
if [[ "${passwords}" != "true,true,false" ]]; then
  echo "the wrong passwords were replaced: ${passwords}" >&2
  exit 1
fi
run_sql <database/production/preflight.sql

# The API's role works with rows, also in tables that come later, and with
# nothing else. Preparing it again changes nothing.
prepare_role() {
  docker compose exec -T -e api_role="$1" -e api_role_verifier="$2" postgres \
    psql -X -q -v ON_ERROR_STOP=1 -U aeralyth -d "${test_database}" \
    <database/production/api_role.sql
}
as_role() {
  docker compose exec -T postgres psql -X -q -tA -v ON_ERROR_STOP=1 \
    -U "${api_role}" -d "${test_database}" "$@"
}
# Any valid verifier; connections inside the container need no password.
verifier='SCRAM-SHA-256$4096:c2FsdHNhbHRzYWx0c2FsdA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
prepare_role "${api_role}" "${verifier}"
rights() {
  run_sql -c "SELECT relname, relacl FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY relname;"
}
rights_before="$(rights)"
prepare_role "${api_role}" "${verifier}"
if [[ "$(rights)" != "${rights_before}" ]]; then
  echo "preparing the API's role again changed rights" >&2
  exit 1
fi
run_sql -c "CREATE TABLE later_table (id BIGINT GENERATED BY DEFAULT AS IDENTITY, label TEXT);"
as_role <database/production/api_role_check.sql
as_role -c "INSERT INTO later_table (label) VALUES ('a'); UPDATE later_table SET label = 'b'; DELETE FROM later_table; UPDATE users SET updated_at = now(); SELECT count(*) FROM schema_migrations;" >/dev/null
for refused in \
  "CREATE TABLE own_table (id INT)" \
  "ALTER TABLE users ADD COLUMN extra TEXT" \
  "ALTER TABLE users DISABLE TRIGGER USER" \
  "TRUNCATE users CASCADE" \
  "INSERT INTO schema_migrations VALUES ('x')" \
  "CREATE ROLE another" \
  "SELECT rolpassword FROM pg_authid" \
  "COPY users TO PROGRAM 'cat'"
do
  if as_role -c "${refused}" >/dev/null 2>&1; then
    echo "the API's role may run: ${refused}" >&2
    exit 1
  fi
done
run_sql -c "REVOKE INSERT ON later_table FROM ${api_role};"
if as_role <database/production/api_role_check.sql >/dev/null 2>&1; then
  echo "the check of the API's role missed a table without rights" >&2
  exit 1
fi
# A role that somebody else made is never taken over.
run_sql -c "CREATE ROLE ${other_role};"
if prepare_role "${other_role}" "${verifier}" >/dev/null 2>&1; then
  echo "an existing role was taken over" >&2
  exit 1
fi

echo "production preflight requires an active admin, rejects the current and previous seed passwords, accepts a one-time bootstrap password, closes disabled accounts that still have a seed password, and gives the API a role that can only work with rows"
