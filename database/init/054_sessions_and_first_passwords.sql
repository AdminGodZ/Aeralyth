\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:054-sessions-and-first-passwords', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '054-sessions-and-first-passwords'
) AS apply_migration \gset
\if :apply_migration

-- What the list of sessions in the settings shows. Both stay empty for sessions
-- from before this change and for those the previous release still opens while
-- this is applied: the list then shows when they were created and no device.
ALTER TABLE sessions
  ADD COLUMN last_used_at TIMESTAMPTZ,
  ADD COLUMN device TEXT
  CONSTRAINT sessions_device_length CHECK (octet_length(device) <= 160);

-- An update of a session is a CSRF token for an older session or, from now on,
-- its last use, about once an hour. Neither changes anything an open tab shows,
-- so tabs are only told about sessions that begin or end.
DROP TRIGGER realtime_update ON sessions;

-- Somebody else chose the password of these accounts. It has to be replaced
-- before the account gets a vault, which then only its owner can open.
ALTER TABLE users
  ADD COLUMN password_change_required BOOLEAN NOT NULL DEFAULT FALSE;

-- Accounts nobody has set up yet. An accepted invitation does not tell who chose
-- the password: creating the account directly settles an invitation as well.
UPDATE users
SET password_change_required = TRUE
WHERE auth_version = 1
  AND NOT EXISTS (SELECT 1 FROM user_vaults WHERE user_vaults.user_id = users.id);

INSERT INTO schema_migrations (version) VALUES ('054-sessions-and-first-passwords');
\else
\echo 'Skipping already-applied migration 054-sessions-and-first-passwords'
\endif
COMMIT;
