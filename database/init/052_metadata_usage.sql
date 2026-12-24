\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:052-metadata-usage', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '052-metadata-usage'
) AS apply_migration \gset
\if :apply_migration

-- The storage quota counts objects. Folders, record versions and shares live
-- in the database only, so each account also has an allowance for those. The
-- triggers keep its use current whichever release, worker or cascade writes.
-- No writer may slip in between the first count and its trigger, and the locks
-- follow the order in which uploads and share publications take them.
-- The first lock also keeps out every publication, since all of them read the
-- shares over their node first. A lock that let them in would deadlock with
-- one that is about to write its record.
LOCK TABLE vault_shares IN ACCESS EXCLUSIVE MODE;
LOCK TABLE user_storage_usage IN ACCESS EXCLUSIVE MODE;
LOCK TABLE vault_node_records, vault_share_wrappers, vault_share_epochs
  IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE user_storage_usage
  ADD COLUMN metadata_bytes BIGINT NOT NULL DEFAULT 0
  CONSTRAINT user_storage_usage_metadata_bytes_check CHECK (metadata_bytes >= 0);

-- One node costs its signed record and encrypted manifest, plus about 1 KiB
-- for the other rows and the index entries every node has.
CREATE FUNCTION apply_vault_record_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE user_storage_usage AS usage
  SET metadata_bytes = GREATEST(
    0,
    usage.metadata_bytes
      + CASE TG_OP WHEN 'INSERT' THEN delta.bytes ELSE -delta.bytes END
  )
  FROM (
    SELECT owner_id,
           sum(1024 + octet_length(bootstrap_cbor) + octet_length(encrypted_manifest))::bigint
             AS bytes
    FROM changed_records
    GROUP BY owner_id
  ) AS delta
  WHERE usage.owner_id = delta.owner_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER apply_vault_record_usage_insert
AFTER INSERT ON vault_node_records
REFERENCING NEW TABLE AS changed_records
FOR EACH STATEMENT EXECUTE FUNCTION apply_vault_record_usage();
CREATE TRIGGER apply_vault_record_usage_delete
AFTER DELETE ON vault_node_records
REFERENCING OLD TABLE AS changed_records
FOR EACH STATEMENT EXECUTE FUNCTION apply_vault_record_usage();

UPDATE user_storage_usage AS usage
SET metadata_bytes = records.bytes
FROM (
  SELECT owner_id,
         sum(1024 + octet_length(bootstrap_cbor) + octet_length(encrypted_manifest))::bigint
           AS bytes
  FROM vault_node_records
  GROUP BY owner_id
) AS records
WHERE usage.owner_id = records.owner_id;

-- Shares are counted in rows of their own. They are created and rotated in
-- repeatable-read transactions, which would fail whenever an upload changed
-- the account's one usage row at the same time.
CREATE TABLE vault_share_usage (
  share_id TEXT NOT NULL,
  epoch BIGINT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  metadata_bytes BIGINT NOT NULL CHECK (metadata_bytes >= 0),
  PRIMARY KEY (share_id, epoch),
  FOREIGN KEY (share_id, epoch)
    REFERENCES vault_share_epochs(share_id, epoch) ON DELETE CASCADE
);
CREATE INDEX vault_share_usage_owner_idx ON vault_share_usage (owner_id);

-- An epoch costs its wrappers and their proofs, plus 2 KiB for the share,
-- recipient and envelope rows.
CREATE FUNCTION apply_vault_share_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO vault_share_usage AS usage (share_id, epoch, owner_id, metadata_bytes)
    SELECT changed.share_id, changed.epoch, shares.owner_id,
           2048 + sum(128 + octet_length(changed.canonical_cbor)
                      + COALESCE(octet_length(changed.merkle_proof), 0))::bigint
    FROM changed_wrappers AS changed
    INNER JOIN vault_shares AS shares ON shares.id = changed.share_id
    GROUP BY changed.share_id, changed.epoch, shares.owner_id
    ORDER BY changed.share_id, changed.epoch
    ON CONFLICT (share_id, epoch) DO UPDATE
      SET metadata_bytes = usage.metadata_bytes + EXCLUDED.metadata_bytes - 2048;
  ELSE
    UPDATE vault_share_usage AS usage
    SET metadata_bytes = GREATEST(2048, usage.metadata_bytes - delta.bytes)
    FROM (
      SELECT share_id, epoch,
             sum(128 + octet_length(canonical_cbor)
                 + COALESCE(octet_length(merkle_proof), 0))::bigint AS bytes
      FROM changed_wrappers
      GROUP BY share_id, epoch
    ) AS delta
    WHERE usage.share_id = delta.share_id AND usage.epoch = delta.epoch;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER apply_vault_share_usage_insert
AFTER INSERT ON vault_share_wrappers
REFERENCING NEW TABLE AS changed_wrappers
FOR EACH STATEMENT EXECUTE FUNCTION apply_vault_share_usage();
CREATE TRIGGER apply_vault_share_usage_delete
AFTER DELETE ON vault_share_wrappers
REFERENCING OLD TABLE AS changed_wrappers
FOR EACH STATEMENT EXECUTE FUNCTION apply_vault_share_usage();

INSERT INTO vault_share_usage (share_id, epoch, owner_id, metadata_bytes)
SELECT epochs.share_id, epochs.epoch, shares.owner_id,
       2048 + COALESCE(wrappers.bytes, 0)
FROM vault_share_epochs AS epochs
INNER JOIN vault_shares AS shares ON shares.id = epochs.share_id
LEFT JOIN (
  SELECT share_id, epoch,
         sum(128 + octet_length(canonical_cbor)
             + COALESCE(octet_length(merkle_proof), 0))::bigint AS bytes
  FROM vault_share_wrappers
  GROUP BY share_id, epoch
) AS wrappers
  ON wrappers.share_id = epochs.share_id AND wrappers.epoch = epochs.epoch;

-- The wrappers and envelopes of a retired epoch open nothing any more. A
-- maintenance worker deletes them in small batches and marks the epoch.
ALTER TABLE vault_share_epochs ADD COLUMN material_deleted_at TIMESTAMPTZ;
CREATE INDEX vault_share_epochs_retired_material_idx
  ON vault_share_epochs (retired_at, share_id, epoch)
  WHERE status = 'retired' AND material_deleted_at IS NULL;

CREATE FUNCTION notify_retired_share_material() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('aeralyth_maintenance', TG_TABLE_NAME);
  RETURN NULL;
END;
$$;
CREATE TRIGGER notify_retired_share_material
AFTER UPDATE OF status ON vault_share_epochs
FOR EACH ROW
WHEN (NEW.status = 'retired' AND OLD.status IS DISTINCT FROM 'retired')
EXECUTE FUNCTION notify_retired_share_material();

INSERT INTO schema_migrations (version) VALUES ('052-metadata-usage');
\else
\echo 'Skipping already-applied migration 052-metadata-usage'
\endif
COMMIT;
