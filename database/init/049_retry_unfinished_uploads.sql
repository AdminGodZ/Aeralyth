\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:049-retry-unfinished-uploads', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '049-retry-unfinished-uploads'
) AS apply_migration \gset
\if :apply_migration

-- Replacing a file uploads the generation after its current one, so every
-- attempt at the same replacement has the same number. An upload that was
-- canceled or expired kept its row and with it that number, and no later
-- attempt could replace the file. Only uploads that can still be published,
-- or were, hold their number now. Generation ids stay unique in every state:
-- each attempt encrypts under its own.
--
-- The constraint goes first. Dropping it takes the table's strongest lock, and
-- a writer that slipped in between two weaker ones could deadlock with it.
-- The backend tells a taken generation by the prefix both names share, and
-- that holds for the release that still runs while this is applied.
ALTER TABLE vault_uploads
  DROP CONSTRAINT vault_uploads_owner_id_node_id_generation_number_key;
CREATE UNIQUE INDEX vault_uploads_owner_id_node_id_generation_live_key
  ON vault_uploads (owner_id, node_id, generation_number)
  WHERE status NOT IN ('aborting', 'aborted');

INSERT INTO schema_migrations (version) VALUES ('049-retry-unfinished-uploads');
\else
\echo 'Skipping already-applied migration 049-retry-unfinished-uploads'
\endif
COMMIT;
