\set ON_ERROR_STOP on
BEGIN;
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT pg_advisory_xact_lock(hashtextextended('aeralyth:migration:048-realtime-dispatch-plans', 0));
SELECT NOT EXISTS (
  SELECT 1 FROM schema_migrations WHERE version = '048-realtime-dispatch-plans'
) AS apply_migration \gset
\if :apply_migration

-- The realtime tables are queues: vacuum usually sees them empty and records
-- zero rows. The dispatcher's session then plans its statements for an empty
-- table and keeps those plans while an upload fills the queue. The cleanup in
-- realtime_expand_audiences() became a nested loop inside a nested loop over
-- the whole queue, reached the 10 second statement timeout at a few thousand
-- jobs, and rolled back, so live updates stopped until the plan changed.
--
-- These settings remove both choices that only suit an empty queue. Without
-- nested loops every join here is a hash or merge join, and without sequential
-- scans the next pending job comes from its partial index. The statements stay
-- as they are, and with them the rule that a completed job remains until all
-- the work of its transaction has finished.
--
-- CREATE OR REPLACE FUNCTION drops these settings. A later migration that
-- replaces either function has to repeat them.
ALTER FUNCTION realtime_expand_audiences() SET enable_nestloop = off;
ALTER FUNCTION realtime_expand_audiences() SET enable_seqscan = off;
ALTER FUNCTION realtime_dispatch() SET enable_nestloop = off;
ALTER FUNCTION realtime_dispatch() SET enable_seqscan = off;

INSERT INTO schema_migrations (version) VALUES ('048-realtime-dispatch-plans');
\else
\echo 'Skipping already-applied migration 048-realtime-dispatch-plans'
\endif
COMMIT;
