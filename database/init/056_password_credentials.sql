\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:056-password-credentials', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '056-password-credentials'
) AS apply_migration \gset
\if :apply_migration

-- Sign-in version 2 takes its credential from the calculation that also opens
-- the vault. Its salt has a column of its own, so the salt an account had
-- before stays what the sign-in page is told about it.
ALTER TABLE users
  ADD COLUMN password_salt BYTEA;

ALTER TABLE users
  DROP CONSTRAINT users_one_password_auth_check,
  ADD CONSTRAINT users_one_password_auth_check CHECK (
    (auth_version = 0 AND auth_kdf_salt IS NULL AND password_salt IS NULL)
    OR
    (auth_version = 1 AND octet_length(auth_kdf_salt) = 16 AND password_salt IS NULL)
    OR
    (auth_version = 2 AND password_salt IS NOT NULL AND octet_length(password_salt) = 16)
  );

-- Answers whether anybody is still waiting for their first sign-in with the
-- new version. It empties itself as people sign in.
CREATE INDEX users_first_sign_in_version_idx
  ON users (id)
  WHERE auth_version = 1 AND status = 'active';

INSERT INTO schema_migrations (version) VALUES ('056-password-credentials');
\else
\echo 'Skipping already-applied migration 056-password-credentials'
\endif
COMMIT;
