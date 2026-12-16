\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:046-vault-write-paths', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '046-vault-write-paths'
) AS apply_migration \gset
\if :apply_migration

-- These tables carry owner_id and node_id directly. Neither insert nor
-- update changes the files hierarchy. Check both images against that tree
-- once per affected owner, without serializing manifests or wrapper bytes.
-- Keep the BEFORE guards for deletes (including cascades), file lifecycle
-- changes and share children whose owner must be resolved indirectly.
CREATE FUNCTION guard_vault_write_set() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owners text[];
  target_owner text;
  fenced_root text;
  worker_job text := current_setting('aeralyth.tree_job_id', true);
  predicate text;
  blocked boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    owners := ARRAY(SELECT DISTINCT owner_id FROM written ORDER BY owner_id);
  ELSE
    owners := ARRAY(SELECT owner_id FROM written UNION SELECT owner_id FROM previous ORDER BY owner_id);
  END IF;
  FOREACH target_owner IN ARRAY owners LOOP
    PERFORM pg_advisory_xact_lock_shared(
      hashtextextended('aeralyth:tree-operation:' || target_owner, 0));
    -- Separate statement after acquisition. The version lock rejects stale
    -- repeatable-read writers even when the job itself isn't visible yet.
    PERFORM version FROM tree_operation_owners WHERE owner_id = target_owner FOR SHARE;
    SELECT root_id INTO fenced_root FROM tree_operation_jobs
      WHERE owner_id = target_owner AND status IN ('pending', 'running')
        AND id::text IS DISTINCT FROM worker_job;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM users WHERE id = target_owner) THEN
      CONTINUE;
    END IF;

    predicate := 'tree_operation_ancestor(node_id, $1, $2)';
    IF TG_NARGS = 1 THEN
      predicate := predicate || format(' OR tree_operation_ancestor(%I, $1, $2)', TG_ARGV[0]);
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM written WHERE owner_id = $1 AND (%s))', predicate)
      INTO blocked USING target_owner, fenced_root;
    IF NOT blocked AND TG_OP = 'UPDATE' THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM previous WHERE owner_id = $1 AND (%s))', predicate)
        INTO blocked USING target_owner, fenced_root;
    END IF;
    IF blocked THEN
      RAISE EXCEPTION 'file tree operation is in progress' USING ERRCODE = '55000';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

DO $$
DECLARE
  target text;
  guard_name text;
  parent_column text;
  arguments text;
BEGIN
  FOREACH target IN ARRAY ARRAY['vault_uploads', 'vault_node_records', 'vault_object_generations',
      'vault_wrappers', 'vault_node_heads', 'vault_share_sync_jobs', 'vault_share_wrapper_directories']
  LOOP
    guard_name := CASE WHEN target = 'vault_uploads' THEN 'vault_uploads_tree_operation_write_guard'
                  ELSE 'tree_operation_write_guard' END;
    parent_column := CASE target WHEN 'vault_uploads' THEN 'parent_id'
                      WHEN 'vault_wrappers' THEN 'parent_node_id' END;
    arguments := coalesce(quote_literal(parent_column), '');
    EXECUTE format('DROP TRIGGER %I ON %I', guard_name, target);
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW
      EXECUTE FUNCTION guard_tree_operation_related_write(''node_id''%s)',
      guard_name, target, coalesce(', ' || quote_literal(parent_column), ''));
    EXECUTE format('CREATE TRIGGER guard_vault_insert AFTER INSERT ON %I
      REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION guard_vault_write_set(%s)',
      target, arguments);
    EXECUTE format('CREATE TRIGGER guard_vault_update AFTER UPDATE ON %I
      REFERENCING OLD TABLE AS previous NEW TABLE AS written
      FOR EACH STATEMENT EXECUTE FUNCTION guard_vault_write_set(%s)', target, arguments);
  END LOOP;
END;
$$;

-- Only multipart intents can adopt an orphan. Fence mode transitions too.
DROP TRIGGER fence_multipart_orphan_adoption ON vault_uploads;
CREATE TRIGGER fence_multipart_orphan_adoption
BEFORE INSERT OR UPDATE OF upload_mode, object_key, multipart_upload_id, status, expires_at, write_expires_at
ON vault_uploads FOR EACH ROW
WHEN (NEW.upload_mode = 'multipart' OR NEW.multipart_upload_id IS NOT NULL)
EXECUTE FUNCTION fence_multipart_orphan_adoption();

-- Expiry maintenance considers only live intents. Publications and abort
-- completion remove work, and extending a lease cannot advance a wakeup.
CREATE FUNCTION notify_vault_upload_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM maintenance_new n LEFT JOIN maintenance_old o USING (id)
    WHERE n.status IN ('initializing', 'pending', 'completing', 'aborting')
      AND (n.status IS DISTINCT FROM o.status OR n.expires_at < o.expires_at)
  ) THEN
    PERFORM pg_notify('aeralyth_maintenance', TG_TABLE_NAME);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER notify_aeralyth_maintenance_update ON vault_uploads;
CREATE TRIGGER notify_aeralyth_maintenance_update AFTER UPDATE ON vault_uploads
  REFERENCING OLD TABLE AS maintenance_old NEW TABLE AS maintenance_new
  FOR EACH STATEMENT EXECUTE FUNCTION notify_vault_upload_deadline();

INSERT INTO schema_migrations (version) VALUES ('046-vault-write-paths');
\else
\echo 'Skipping already-applied migration 046-vault-write-paths'
\endif
COMMIT;
