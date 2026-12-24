\set ON_ERROR_STOP on
\getenv api_role api_role
\set api_role_verifier ''
\getenv api_role_verifier api_role_verifier

-- Gives the API a role that can read and change rows and nothing else. Runs
-- after every migration, so it also covers tables a migration just added.
-- Without a verifier the role was chosen by the operator and only gets the
-- rights. Rights that are already there are left alone, because granting them
-- again would make the running release plan its statements anew.
BEGIN;
SELECT set_config('aeralyth.api_role', :'api_role', TRUE) AS role,
       set_config('aeralyth.api_role_verifier', :'api_role_verifier', TRUE) IS NOT NULL AS verifier \gset
DO $api_role$
DECLARE
  api_role CONSTANT TEXT := current_setting('aeralyth.api_role');
  verifier CONSTANT TEXT := current_setting('aeralyth.api_role_verifier');
  marker CONSTANT TEXT := 'Created by Aeralyth for its API';
  schema_name CONSTANT TEXT := current_schema();
  entry RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('aeralyth:api-role', 0));

  IF verifier <> '' THEN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('CREATE ROLE %I', api_role);
      EXECUTE format('COMMENT ON ROLE %I IS %L', api_role, marker);
    ELSIF (SELECT shobj_description(oid, 'pg_authid') FROM pg_roles WHERE rolname = api_role)
      IS DISTINCT FROM marker
    THEN
      RAISE EXCEPTION 'role % exists and does not belong to Aeralyth', api_role;
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', api_role, verifier);
  END IF;

  IF NOT has_database_privilege(api_role, current_database(), 'CONNECT') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), api_role);
  END IF;
  IF NOT has_schema_privilege(api_role, schema_name, 'USAGE') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', schema_name, api_role);
  END IF;
  -- Databases created before PostgreSQL 15 let everyone create tables here.
  IF has_schema_privilege(api_role, schema_name, 'CREATE') THEN
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', schema_name);
  END IF;

  -- What an extension brought keeps the rights the extension gave it.
  FOR entry IN
    SELECT class.oid::regclass AS name, class.relkind, class.relname
    FROM pg_class class
    WHERE class.relnamespace = schema_name::regnamespace
      AND class.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (
        SELECT FROM pg_depend
        WHERE classid = 'pg_class'::regclass AND objid = class.oid AND deptype = 'e'
      )
  LOOP
    IF entry.relkind = 'S' THEN
      IF NOT has_sequence_privilege(api_role, entry.name, 'USAGE') THEN
        EXECUTE format('GRANT USAGE ON SEQUENCE %s TO %I', entry.name, api_role);
      END IF;
    ELSIF entry.relname = 'schema_migrations' THEN
      -- Only the migrations record what they did.
      IF NOT has_table_privilege(api_role, entry.name, 'SELECT') THEN
        EXECUTE format('GRANT SELECT ON TABLE %s TO %I', entry.name, api_role);
      END IF;
    ELSIF NOT (
      has_table_privilege(api_role, entry.name, 'SELECT')
      AND has_table_privilege(api_role, entry.name, 'INSERT')
      AND has_table_privilege(api_role, entry.name, 'UPDATE')
      AND has_table_privilege(api_role, entry.name, 'DELETE')
    ) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO %I', entry.name, api_role);
    END IF;
  END LOOP;
  FOR entry IN
    SELECT routine.oid::regprocedure AS name
    FROM pg_proc routine
    WHERE routine.pronamespace = schema_name::regnamespace
      AND NOT has_function_privilege(api_role, routine.oid, 'EXECUTE')
      AND NOT EXISTS (
        SELECT FROM pg_depend
        WHERE classid = 'pg_proc'::regclass AND objid = routine.oid AND deptype = 'e'
      )
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO %I', entry.name, api_role);
  END LOOP;

  -- A table a later migration adds is usable from the moment it exists.
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', schema_name, api_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE ON SEQUENCES TO %I', schema_name, api_role);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT EXECUTE ON ROUTINES TO %I', schema_name, api_role);
END
$api_role$;
COMMIT;
