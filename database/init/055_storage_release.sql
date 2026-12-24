\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:055-storage-release', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '055-storage-release'
) AS apply_migration \gset
\if :apply_migration

-- An object that waits for its deletion still takes space in the bucket. Its
-- job says whose quota that counts toward and how much it is, until the object
-- is gone. recheck_at asks for a second deletion after the first one.
ALTER TABLE storage_deletion_jobs
  ADD COLUMN owner_id TEXT,
  ADD COLUMN held_bytes BIGINT
    CONSTRAINT storage_deletion_jobs_held_bytes_check CHECK (held_bytes >= 0),
  ADD COLUMN recheck_at TIMESTAMPTZ;

-- Uploads, tree operations, the trash and account deletion all queue objects,
-- and so does the previous release while this one starts. Every job is
-- completed here instead of in each of them.
CREATE FUNCTION complete_storage_deletion_job() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  upload RECORD;
BEGIN
  SELECT owner_id, ciphertext_length, upload_mode, status, write_expires_at
    INTO upload
    FROM vault_uploads WHERE object_key = NEW.object_key;
  IF NOT FOUND THEN
    IF NEW.held_bytes IS NULL THEN
      SELECT owner_id, ciphertext_length INTO NEW.owner_id, NEW.held_bytes
        FROM vault_object_generations WHERE object_key = NEW.object_key;
    END IF;
    NEW.held_bytes := COALESCE(NEW.held_bytes, 0);
    RETURN NEW;
  END IF;

  NEW.owner_id := upload.owner_id;
  IF upload.upload_mode = 'single' AND upload.write_expires_at IS NOT NULL THEN
    -- The signed address stores the object again for as long as it is valid. A
    -- request that started before the end can still finish after it, which the
    -- second deletion a day later covers.
    NEW.available_at := GREATEST(NEW.available_at, upload.write_expires_at);
    IF upload.write_expires_at + interval '1 day' > NEW.available_at THEN
      NEW.recheck_at := upload.write_expires_at + interval '1 day';
    END IF;
  END IF;
  -- A single object without a write lease was never sent, unless it was stored
  -- by the API and published.
  NEW.held_bytes := COALESCE(NEW.held_bytes, CASE
    WHEN upload.upload_mode = 'single' AND upload.write_expires_at IS NULL
      AND upload.status <> 'published' THEN 0
    ELSE upload.ciphertext_length
  END);
  RETURN NEW;
END;
$$;
CREATE TRIGGER complete_storage_deletion_job
BEFORE INSERT ON storage_deletion_jobs
FOR EACH ROW EXECUTE FUNCTION complete_storage_deletion_job();

UPDATE storage_deletion_jobs AS jobs
SET owner_id = uploads.owner_id, held_bytes = uploads.ciphertext_length
FROM vault_uploads AS uploads
WHERE uploads.object_key = jobs.object_key
  AND (uploads.upload_mode = 'multipart' OR uploads.write_expires_at IS NOT NULL);
UPDATE storage_deletion_jobs AS jobs
SET owner_id = generations.owner_id, held_bytes = generations.ciphertext_length
FROM vault_object_generations AS generations
WHERE generations.object_key = jobs.object_key AND jobs.held_bytes IS NULL;
UPDATE storage_deletion_jobs SET held_bytes = 0 WHERE held_bytes IS NULL;

-- Every upload that starts asks how much its owner's deleted objects take.
CREATE INDEX storage_deletion_jobs_held_idx
  ON storage_deletion_jobs (owner_id) INCLUDE (held_bytes, available_at)
  WHERE held_bytes > 0 AND dead_lettered_at IS NULL;

INSERT INTO schema_migrations (version) VALUES ('055-storage-release');
\else
\echo 'Skipping already-applied migration 055-storage-release'
\endif
COMMIT;
