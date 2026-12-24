\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:059-share-endings', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '059-share-endings'
) AS apply_migration \gset
\if :apply_migration

-- Starting and ending a revocation both begin at the vault_shares row. Waiting
-- for them here, before holding anything, keeps either from deadlocking with
-- this.
LOCK TABLE vault_shares IN EXCLUSIVE MODE;

-- A maintenance worker ends links at their expiry, the earliest first.
CREATE INDEX vault_shares_link_expiry_idx
  ON vault_shares (link_expires_at)
  WHERE kind = 'link' AND status <> 'revoked' AND link_expires_at IS NOT NULL;

-- A file_shares row lists a shared item for one person, and their count and
-- live updates follow it. It goes as soon as the owner starts to revoke that
-- person's access, and comes back only if the owner cancels.
CREATE FUNCTION hide_share_during_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM file_shares
  USING vault_shares AS shares
  WHERE shares.id = NEW.share_id
    AND file_shares.file_id = shares.root_node_id
    AND file_shares.owner_id = shares.owner_id
    AND file_shares.recipient_id = NEW.recipient_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER hide_share_during_revocation
AFTER INSERT ON vault_share_pending_revocations
FOR EACH ROW EXECUTE FUNCTION hide_share_during_revocation();

-- A finished revocation has already marked the recipient as revoked. Deleting
-- the share or either person removes these rows too and restores nothing.
CREATE FUNCTION show_share_after_cancelled_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO file_shares (
    id, file_id, owner_id, recipient_id, counts_toward_shared, created_at
  )
  SELECT gen_random_uuid()::text, files.id, shares.owner_id,
         recipients.recipient_id, files.entry_type = 'file', recipients.joined_at
  FROM vault_shares AS shares
  INNER JOIN vault_share_recipients AS recipients
    ON recipients.share_id = shares.id
   AND recipients.recipient_id = OLD.recipient_id
   AND recipients.status = 'active'
  INNER JOIN users ON users.id = recipients.recipient_id
  INNER JOIN files ON files.id = shares.root_node_id
  WHERE shares.id = OLD.share_id AND shares.status <> 'revoked'
  ON CONFLICT (file_id, recipient_id) DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER show_share_after_cancelled_revocation
AFTER DELETE ON vault_share_pending_revocations
FOR EACH ROW EXECUTE FUNCTION show_share_after_cancelled_revocation();

-- Revocations that started before this. The guard of a tree deletion in
-- progress has nothing to protect here: that deletion removes the same rows.
ALTER TABLE file_shares DISABLE TRIGGER file_shares_tree_operation_write_guard;
DELETE FROM file_shares
USING vault_share_pending_revocations AS pending, vault_shares AS shares
WHERE shares.id = pending.share_id
  AND shares.status = 'rotating'
  AND file_shares.file_id = shares.root_node_id
  AND file_shares.owner_id = shares.owner_id
  AND file_shares.recipient_id = pending.recipient_id;
ALTER TABLE file_shares ENABLE TRIGGER file_shares_tree_operation_write_guard;

-- Both functions are those of 031, except that changes of a share reach only
-- the people who still have access. The removal above is the last update that
-- someone receives whose access ends.
CREATE OR REPLACE FUNCTION realtime_related_changed() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE source_sql TEXT; row_sql TEXT; own_scope TEXT;
BEGIN
  source_sql := CASE TG_OP WHEN 'INSERT' THEN 'SELECT * FROM realtime_new'
    WHEN 'DELETE' THEN 'SELECT * FROM realtime_old'
    ELSE 'SELECT * FROM realtime_new UNION ALL SELECT * FROM realtime_old' END;
  own_scope := CASE TG_TABLE_NAME WHEN 'repositories' THEN 'repositories' WHEN 'users' THEN 'profile'
    WHEN 'sessions' THEN 'security' WHEN 'user_vaults' THEN 'vault' ELSE 'files' END;
  IF TG_TABLE_NAME = 'users' THEN
    row_sql := format('SELECT DISTINCT id AS user_id, %L AS scope FROM (%s) r', own_scope, source_sql);
    EXECUTE format('INSERT INTO realtime_audience_jobs (kind, owner_id, entity_id)
      SELECT ''admins'', '''', '''' WHERE EXISTS (SELECT 1 FROM (%s) r)
      ON CONFLICT (transaction_id, kind, owner_id, entity_id) DO NOTHING', source_sql);
  ELSIF TG_TABLE_NAME IN ('sessions', 'user_vaults') THEN
    row_sql := format('SELECT DISTINCT user_id, %L AS scope FROM (%s) r', own_scope, source_sql);
  ELSIF TG_TABLE_NAME IN ('file_shares', 'share_links') THEN
    row_sql := format('SELECT owner_id AS user_id, ''files'' AS scope FROM (%s) r
      UNION SELECT recipient_id, ''shared'' FROM (%s) r WHERE recipient_id IS NOT NULL', source_sql, source_sql);
  ELSIF TG_TABLE_NAME = 'vault_share_recipients' THEN
    row_sql := format('SELECT recipient_id AS user_id, ''shared'' AS scope FROM (%s) r
      WHERE r.status = ''active'' AND NOT EXISTS (
        SELECT 1 FROM vault_share_pending_revocations p
        WHERE p.share_id = r.share_id AND p.recipient_id = r.recipient_id)
      UNION SELECT s.owner_id, ''files'' FROM (%s) r JOIN vault_shares s ON s.id = r.share_id', source_sql, source_sql);
  ELSIF TG_TABLE_NAME = 'vault_shares' THEN
    row_sql := format('SELECT DISTINCT owner_id AS user_id, ''files'' AS scope FROM (%s) r', source_sql);
    EXECUTE format('INSERT INTO realtime_audience_jobs (kind, owner_id, entity_id)
      SELECT DISTINCT ''vault-all'', owner_id, id FROM (%s) r
      ON CONFLICT (transaction_id, kind, owner_id, entity_id) DO NOTHING', source_sql);
  ELSE
    row_sql := format('SELECT DISTINCT owner_id AS user_id, %L AS scope FROM (%s) r', own_scope, source_sql);
  END IF;
  EXECUTE format('INSERT INTO realtime_outbox (user_id, scope, folder_ids)
    SELECT DISTINCT user_id, scope, ''{}''::text[] FROM (%s) targets WHERE user_id IS NOT NULL
    ON CONFLICT (transaction_id, user_id, scope) DO UPDATE SET folder_ids = ''{}''::text[]', row_sql);
  PERFORM pg_notify('aeralyth_changes', 'pending');
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION realtime_expand_audiences() RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE job realtime_audience_jobs%ROWTYPE; step INTEGER; scanned INTEGER; last_id TEXT;
  audience_sql TEXT; work INTEGER := 0;
BEGIN
  FOR step IN 1..8 LOOP
    SELECT * INTO job FROM realtime_audience_jobs WHERE NOT complete ORDER BY id LIMIT 1;
    EXIT WHEN NOT FOUND;
    work := work + 1;
    IF job.kind IN ('node', 'owner') AND job.phase = 0 THEN
      IF job.kind = 'node' THEN
        INSERT INTO realtime_audience_jobs (transaction_id, kind, owner_id, entity_id, created_at)
        SELECT job.transaction_id, 'node', job.owner_id, parent_id, job.created_at FROM files
        WHERE id = job.entity_id AND owner_id = job.owner_id AND parent_id IS NOT NULL
        ON CONFLICT (transaction_id, kind, owner_id, entity_id) DO NOTHING;
      END IF;
      UPDATE realtime_audience_jobs SET phase = 1 WHERE id = job.id;
      CONTINUE;
    END IF;
    IF job.kind IN ('node', 'owner') AND job.phase = 2 THEN
      -- Fanout to vault shares is also paged, before expanding their recipients.
      audience_sql := 'SELECT id FROM vault_shares WHERE owner_id = $1 AND id > $2
        AND status IN (''active'', ''rotating'')';
      IF job.kind = 'node' THEN audience_sql := audience_sql || ' AND root_node_id = $3'; END IF;
      EXECUTE 'WITH page AS MATERIALIZED (' || audience_sql || ' ORDER BY id LIMIT 128), inserted AS (
        INSERT INTO realtime_audience_jobs (transaction_id, kind, owner_id, entity_id, created_at)
        SELECT $4, ''vault-active'', $1, id, $5 FROM page
        ON CONFLICT (transaction_id, kind, owner_id, entity_id) DO NOTHING
      ) SELECT count(*)::integer, max(id) FROM page'
      INTO scanned, last_id USING job.owner_id, job.after_id, job.entity_id, job.transaction_id, job.created_at;
    ELSE
      IF job.kind = 'admins' THEN
        audience_sql := 'SELECT id, id AS user_id, ''users''::text AS scope FROM users
          WHERE role = ''admin'' AND status = ''active'' AND id > $2';
      ELSIF job.kind IN ('vault-active', 'vault-all') THEN
        audience_sql := 'SELECT recipient_id AS id, recipient_id AS user_id, ''shared''::text AS scope,
            status = ''active'' AND NOT EXISTS (
              SELECT 1 FROM vault_share_pending_revocations p
              WHERE p.share_id = $3 AND p.recipient_id = vault_share_recipients.recipient_id
            ) AS has_access
          FROM vault_share_recipients WHERE share_id = $3 AND recipient_id > $2';
      ELSIF job.phase = 1 THEN
        audience_sql := 'SELECT id, recipient_id AS user_id, ''shared''::text AS scope FROM file_shares
          WHERE owner_id = $1 AND id > $2';
        IF job.kind = 'node' THEN audience_sql := audience_sql || ' AND file_id = $3'; END IF;
      ELSE
        audience_sql := 'SELECT id, recipient_id AS user_id, ''shared''::text AS scope FROM share_links
          WHERE owner_id = $1 AND id > $2 AND recipient_id IS NOT NULL AND revoked_at IS NULL';
        IF job.kind = 'node' THEN audience_sql := audience_sql || ' AND root_file_id = $3'; END IF;
        -- Page expired grants too, so a large expired prefix cannot turn a
        -- nominal LIMIT into an unbounded scan. Check expiration at the writer
        -- timestamp, so expiration during queue lag cannot lose its audience.
        audience_sql := replace(audience_sql, 'FROM share_links', ', expires_at FROM share_links');
      END IF;
      EXECUTE 'WITH page AS MATERIALIZED (' || audience_sql || ' ORDER BY id LIMIT 128), fresh AS (
        INSERT INTO realtime_audience_deliveries (transaction_id, user_id, scope)
        SELECT DISTINCT $4, user_id, scope FROM page' ||
        CASE WHEN job.kind IN ('node', 'owner') AND job.phase = 3
          THEN ' WHERE expires_at IS NULL OR expires_at > $5'
          WHEN job.kind = 'vault-active' THEN ' WHERE has_access
            AND EXISTS (SELECT 1 FROM vault_shares WHERE id = $3 AND status IN (''active'', ''rotating''))'
          WHEN job.kind = 'vault-all' THEN ' WHERE has_access'
          ELSE '' END || '
        ON CONFLICT (transaction_id, user_id, scope) DO NOTHING RETURNING transaction_id, user_id, scope
      ), inserted AS (
        INSERT INTO realtime_outbox (transaction_id, user_id, scope, folder_ids)
        SELECT transaction_id, user_id, scope, ''{}''::text[] FROM fresh
        ON CONFLICT (transaction_id, user_id, scope) DO UPDATE SET folder_ids = ''{}''::text[]
      ) SELECT count(*)::integer, max(id) FROM page'
      INTO scanned, last_id USING job.owner_id, job.after_id, job.entity_id, job.transaction_id, job.created_at;
    END IF;
    IF scanned = 128 THEN
      UPDATE realtime_audience_jobs SET after_id = last_id WHERE id = job.id;
    ELSIF job.kind IN ('node', 'owner') AND job.phase < 3 THEN
      UPDATE realtime_audience_jobs SET phase = job.phase + 1, after_id = '' WHERE id = job.id;
    ELSE
      UPDATE realtime_audience_jobs SET complete = TRUE WHERE id = job.id;
    END IF;
  END LOOP;
  -- Bounded reclamation also leaves a completed-node dedup fence in place
  -- until all the work from its committed writer transaction has finished.
  DELETE FROM realtime_audience_jobs WHERE id IN (
    WITH candidates AS MATERIALIZED (
      SELECT id, transaction_id FROM realtime_audience_jobs WHERE complete ORDER BY id LIMIT 512
    ) SELECT done.id FROM candidates done WHERE NOT EXISTS (
      SELECT 1 FROM realtime_audience_jobs pending
      WHERE pending.transaction_id = done.transaction_id AND NOT pending.complete
    )
  );
  DELETE FROM realtime_audience_deliveries WHERE id IN (
    WITH candidates AS MATERIALIZED (
      SELECT id, transaction_id FROM realtime_audience_deliveries ORDER BY id LIMIT 512
    ) SELECT done.id FROM candidates done WHERE NOT EXISTS (
      SELECT 1 FROM realtime_audience_jobs pending WHERE pending.transaction_id = done.transaction_id AND NOT pending.complete
    ) AND NOT EXISTS (
      SELECT 1 FROM realtime_outbox pending WHERE pending.transaction_id = done.transaction_id
    )
  );
  RETURN work;
END;
$$;

-- CREATE OR REPLACE FUNCTION dropped the settings of 048.
ALTER FUNCTION realtime_expand_audiences() SET enable_nestloop = off;
ALTER FUNCTION realtime_expand_audiences() SET enable_seqscan = off;

INSERT INTO schema_migrations (version) VALUES ('059-share-endings');
\else
\echo 'Skipping already-applied migration 059-share-endings'
\endif
COMMIT;
