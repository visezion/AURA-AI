-- Database-level tenant isolation (PostgreSQL row-level security). See docs/TENANCY.md.
-- The application connects as the table owner / a superuser-like role (migrations) and then switches to
-- the unprivileged role aura_app on every checkout (src/db/index.ts), which is subject to the policies below.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_app') THEN
    CREATE ROLE aura_app NOLOGIN;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  -- Lets a non-superuser connecting role run SET ROLE aura_app. Harmless / skipped when not permitted.
  EXECUTE format('GRANT aura_app TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not grant aura_app to %: %', current_user, SQLERRM;
END $$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO aura_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aura_app;--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aura_app;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aura_app;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aura_app;--> statement-breakpoint
-- The drizzle migration bookkeeping table is not application data.
DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON drizzle.__drizzle_migrations FROM aura_app';
  END IF;
END $$;--> statement-breakpoint
-- True when the session is in system context (workers, public routes, login): aura.tenant = 'system'.
CREATE OR REPLACE FUNCTION aura_is_system() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('aura.tenant', true), '') = 'system'
$$;--> statement-breakpoint
-- Row visibility: system sees everything; a tenant sees rows of its organization; unset/empty/garbage sees nothing
-- (fail closed). Rows with a NULL organization_id are visible to the system context only.
CREATE OR REPLACE FUNCTION aura_tenant_ok(org integer) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN coalesce(current_setting('aura.tenant', true), '') = 'system' THEN true
    WHEN coalesce(current_setting('aura.tenant', true), '') ~ '^[0-9]{1,9}$'
      THEN org = current_setting('aura.tenant', true)::integer
    ELSE false
  END
$$;--> statement-breakpoint
-- One policy per table that has an organization_id column (organizations itself: id). New tables must be
-- added by a later migration; src/test/rls.test.ts fails when an org-scoped table has no policy.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS aura_tenant_isolation ON %I', r.tbl);
    EXECUTE format(
      'CREATE POLICY aura_tenant_isolation ON %I TO aura_app USING (aura_tenant_ok(organization_id)) WITH CHECK (aura_tenant_ok(organization_id))',
      r.tbl);
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_tenant_isolation ON organizations;--> statement-breakpoint
CREATE POLICY aura_tenant_isolation ON organizations TO aura_app USING (aura_tenant_ok(id)) WITH CHECK (aura_tenant_ok(id));--> statement-breakpoint
-- app_settings holds installation-wide secrets (setup token hash): system context only.
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY IF EXISTS aura_system_only ON app_settings;--> statement-breakpoint
CREATE POLICY aura_system_only ON app_settings TO aura_app USING (aura_is_system()) WITH CHECK (aura_is_system());--> statement-breakpoint
-- Deliberately WITHOUT row-level security: users (an invite looks up an account by e-mail across organizations;
-- membership rows are protected), rate_limits (keyed by hashed counters), worker_heartbeats, and the
-- drizzle migration table. See docs/TENANCY.md.
