\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:045-vault-share-links', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '045-vault-share-links'
) AS apply_migration \gset
\if :apply_migration

-- Link shares are encrypted vault shares without named recipients. Their
-- epoch key lives only in the URL fragment; the server stores the SHA-256 of
-- the access token a browser derives from that key, never the key itself.
-- They reuse epochs, owner keys and share wrappers, and have no recipients,
-- envelopes or file_shares rows.
ALTER TABLE vault_shares
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'recipient',
  ADD COLUMN IF NOT EXISTS link_access_hash BYTEA,
  ADD COLUMN IF NOT EXISTS link_access_scope TEXT,
  ADD COLUMN IF NOT EXISTS link_expires_at TIMESTAMPTZ;

ALTER TABLE vault_shares
  DROP CONSTRAINT IF EXISTS vault_shares_kind_check;
ALTER TABLE vault_shares
  ADD CONSTRAINT vault_shares_kind_check CHECK (kind IN ('recipient', 'link'));

ALTER TABLE vault_shares
  DROP CONSTRAINT IF EXISTS vault_shares_link_columns_check;
ALTER TABLE vault_shares
  ADD CONSTRAINT vault_shares_link_columns_check CHECK (
    (
      kind = 'recipient'
      AND link_access_hash IS NULL
      AND link_access_scope IS NULL
      AND link_expires_at IS NULL
    )
    OR (
      kind = 'link'
      AND link_access_hash IS NOT NULL
      AND octet_length(link_access_hash) = 32
      AND link_access_scope IN ('public', 'account')
    )
  );

-- Owners list the live links of one item, newest first.
CREATE INDEX IF NOT EXISTS vault_shares_owner_links_idx
  ON vault_shares (owner_id, root_node_id, created_at DESC)
  WHERE kind = 'link' AND status <> 'revoked';

INSERT INTO schema_migrations (version) VALUES ('045-vault-share-links');
\else
\echo 'Skipping already-applied migration 045-vault-share-links'
\endif
COMMIT;
