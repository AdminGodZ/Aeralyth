\set ON_ERROR_STOP on

-- Run as the API's role before the API starts: signing in worked, and nothing
-- a migration added is out of its reach.
DO $api_role_check$
DECLARE
  missing TEXT;
BEGIN
  SELECT string_agg(class.relname, ', ' ORDER BY class.relname)
  INTO missing
  FROM pg_class class
  WHERE class.relnamespace = current_schema()::regnamespace
    AND class.relkind IN ('r', 'p', 'v', 'm')
    AND class.relname <> 'schema_migrations'
    AND NOT EXISTS (
      SELECT FROM pg_depend
      WHERE classid = 'pg_class'::regclass AND objid = class.oid AND deptype = 'e'
    )
    AND NOT (
      has_table_privilege(class.oid, 'SELECT')
      AND has_table_privilege(class.oid, 'INSERT')
      AND has_table_privilege(class.oid, 'UPDATE')
      AND has_table_privilege(class.oid, 'DELETE')
    );
  IF missing IS NOT NULL OR to_regclass('users') IS NULL THEN
    RAISE EXCEPTION 'no rights on %', COALESCE(missing, 'the tables');
  END IF;
END
$api_role_check$;
