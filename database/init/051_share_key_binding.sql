\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:051-share-key-binding', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '051-share-key-binding'
) AS apply_migration \gset
\if :apply_migration

-- Creating and rotating a share both start at its vault_shares row and take
-- the tables below in different orders. Waiting for them here, before holding
-- anything, keeps either from deadlocking with this.
LOCK TABLE vault_shares IN EXCLUSIVE MODE;

-- The owner's copy of a share key is sealed together with the item the share
-- was made for. That form starts with its format number and is one byte longer.
-- Copies from before it stay valid until their owner's client binds them.
ALTER TABLE vault_share_owner_keys
  DROP CONSTRAINT vault_share_owner_keys_root_ciphertext_check;
ALTER TABLE vault_share_owner_keys
  ADD CONSTRAINT vault_share_owner_keys_root_ciphertext_check CHECK (
    octet_length(root_ciphertext) = 48
    OR (octet_length(root_ciphertext) = 49 AND get_byte(root_ciphertext, 0) = 2)
  );
CREATE INDEX vault_share_owner_keys_unbound_idx
  ON vault_share_owner_keys (share_id)
  WHERE octet_length(root_ciphertext) = 48;

-- Nobody needs the owner's copy once an epoch is retired, and a revoked share
-- has no epoch in use. The guards of a tree deletion in progress have nothing
-- to protect here: that deletion removes the same rows.
ALTER TABLE vault_share_epochs DISABLE TRIGGER tree_operation_write_guard;
ALTER TABLE vault_share_owner_keys DISABLE TRIGGER tree_operation_write_guard;
UPDATE vault_share_epochs AS epochs
SET status = 'retired', retired_at = COALESCE(shares.revoked_at, now())
FROM vault_shares AS shares
WHERE shares.id = epochs.share_id
  AND shares.status = 'revoked'
  AND epochs.status <> 'retired';
DELETE FROM vault_share_owner_keys AS owner_keys
USING vault_share_epochs AS epochs
WHERE epochs.share_id = owner_keys.share_id
  AND epochs.epoch = owner_keys.epoch
  AND epochs.status = 'retired';
ALTER TABLE vault_share_epochs ENABLE TRIGGER tree_operation_write_guard;
ALTER TABLE vault_share_owner_keys ENABLE TRIGGER tree_operation_write_guard;

CREATE FUNCTION retire_revoked_share_epochs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE vault_share_epochs
  SET status = 'retired', retired_at = now()
  WHERE share_id = NEW.id AND status <> 'retired';
  RETURN NULL;
END;
$$;
CREATE TRIGGER retire_revoked_share_epochs
AFTER UPDATE OF status ON vault_shares
FOR EACH ROW
WHEN (NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM 'revoked')
EXECUTE FUNCTION retire_revoked_share_epochs();

CREATE FUNCTION discard_retired_share_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM vault_share_owner_keys
  WHERE share_id = NEW.share_id AND epoch = NEW.epoch;
  RETURN NULL;
END;
$$;
CREATE TRIGGER discard_retired_share_key
AFTER UPDATE OF status ON vault_share_epochs
FOR EACH ROW
WHEN (NEW.status = 'retired' AND OLD.status IS DISTINCT FROM 'retired')
EXECUTE FUNCTION discard_retired_share_key();

-- The person who confirmed a contact's key signs that decision, so their
-- clients can tell it from one they never made. Contacts confirmed earlier
-- have no signature and are confirmed once more.
ALTER TABLE vault_identity_trust
  ADD COLUMN acceptance_signature BYTEA
  CONSTRAINT vault_identity_trust_acceptance_signature_length
  CHECK (octet_length(acceptance_signature) = 64);

INSERT INTO schema_migrations (version) VALUES ('051-share-key-binding');
\else
\echo 'Skipping already-applied migration 051-share-key-binding'
\endif
COMMIT;
