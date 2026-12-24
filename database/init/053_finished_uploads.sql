\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:053-finished-uploads', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '053-finished-uploads'
) AS apply_migration \gset
\if :apply_migration

-- An upload that was published or canceled, and a generation that a newer
-- version of the file replaced, keep a row that counts toward no quota. A
-- maintenance worker deletes them once nothing asks for them any more, and
-- finds them here. A publication writes the two tables in this order.
CREATE INDEX vault_object_generations_retired_idx
  ON vault_object_generations (retired_at) WHERE status = 'retired';
CREATE INDEX vault_uploads_finished_idx
  ON vault_uploads (status, expires_at) WHERE status IN ('published', 'aborted');

INSERT INTO schema_migrations (version) VALUES ('053-finished-uploads');
\else
\echo 'Skipping already-applied migration 053-finished-uploads'
\endif
COMMIT;
