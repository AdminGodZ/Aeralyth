\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:050-login-sources', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '050-login-sources'
) AS apply_migration \gset
\if :apply_migration

-- A session remembers where it was opened as a keyed hash of the account and
-- the network, never the address. A source that signed in to an account before
-- keeps its own sign-in attempts when others have used up the shared ones.
-- Sessions from before this change, and those the previous release still opens
-- while this is applied, have none.
ALTER TABLE sessions
  ADD COLUMN source_hash BYTEA
  CONSTRAINT sessions_source_hash_length CHECK (octet_length(source_hash) = 32);
CREATE INDEX sessions_source_hash_idx
  ON sessions (source_hash)
  WHERE source_hash IS NOT NULL;

-- An invitation is only valid while its sender is an active admin. From now on
-- removing an admin revokes what they have pending. This does the same for
-- admins who were removed before.
UPDATE invitations
SET status = 'revoked'
WHERE status = 'pending'
  AND NOT EXISTS (
    SELECT 1
    FROM users AS creators
    WHERE creators.id = invitations.created_by
      AND creators.role = 'admin'
      AND creators.status = 'active'
  );

INSERT INTO schema_migrations (version) VALUES ('050-login-sources');
\else
\echo 'Skipping already-applied migration 050-login-sources'
\endif
COMMIT;
