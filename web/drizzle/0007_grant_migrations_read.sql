-- The app runs as role aura_app when AURA_RLS=on. The health check reads drizzle.__drizzle_migrations to confirm the
-- schema is current, so aura_app needs read-only access to the migrations schema (never write access).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_app') AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'drizzle') THEN
    GRANT USAGE ON SCHEMA drizzle TO aura_app;
    GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO aura_app;
  END IF;
END
$$;
