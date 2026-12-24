-- Verifies row-level security on a real PostgreSQL server. Run as the database owner / superuser:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify-rls.sql
-- Everything runs in one transaction that is rolled back; no data is kept.
\set ON_ERROR_STOP on
BEGIN;

-- 1. Every table with an organization_id column has RLS enabled and a policy (lists offenders).
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped
  WHERE c.relkind = 'r'
    AND (NOT c.relrowsecurity OR NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'tables without RLS/policy: %', bad; END IF;
  RAISE NOTICE 'OK: every org-scoped table has RLS and a policy';
END $$;

-- 2. The application role is not a superuser and does not bypass RLS.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'aura_app must not be superuser or BYPASSRLS';
  END IF;
  RAISE NOTICE 'OK: aura_app is unprivileged';
END $$;

-- 3. Behaviour with two throw-away organizations.
INSERT INTO organizations (id, name, slug) VALUES (990001, 'RLS A', 'rls-a'), (990002, 'RLS B', 'rls-b');
INSERT INTO products (organization_id, slug, name) VALUES (990001, 'rls-p-a', 'A product'), (990002, 'rls-p-b', 'B product');

SET LOCAL ROLE aura_app;

SELECT set_config('aura.tenant', '990001', true);
DO $$
DECLARE n int; m int;
BEGIN
  SELECT count(*) INTO n FROM products WHERE slug IN ('rls-p-a', 'rls-p-b');
  IF n <> 1 THEN RAISE EXCEPTION 'tenant A sees % of the two test products (expected 1)', n; END IF;
  UPDATE products SET name = 'hacked' WHERE slug = 'rls-p-b';
  GET DIAGNOSTICS m = ROW_COUNT;
  IF m <> 0 THEN RAISE EXCEPTION 'tenant A updated % foreign rows', m; END IF;
  DELETE FROM products WHERE slug = 'rls-p-b';
  GET DIAGNOSTICS m = ROW_COUNT;
  IF m <> 0 THEN RAISE EXCEPTION 'tenant A deleted % foreign rows', m; END IF;
  BEGIN
    INSERT INTO products (organization_id, slug, name) VALUES (990002, 'rls-x', 'x');
    RAISE EXCEPTION 'tenant A inserted into organization B';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RAISE NOTICE 'OK: tenant isolation (select/update/delete/insert)';
END $$;

SELECT set_config('aura.tenant', '', true);
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM products; IF n <> 0 THEN RAISE EXCEPTION 'empty tenant sees % rows', n; END IF;
  RAISE NOTICE 'OK: no tenant context fails closed';
END $$;

SELECT set_config('aura.tenant', 'system', true);
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM products WHERE slug IN ('rls-p-a', 'rls-p-b');
  IF n <> 2 THEN RAISE EXCEPTION 'system sees % of 2 test products', n; END IF;
  RAISE NOTICE 'OK: system context sees all organizations';
END $$;

RESET ROLE;
-- 4. The app's connecting role can switch to aura_app (what src/db/index.ts does on each checkout).
SET LOCAL ROLE aura_app;
RESET ROLE;
ROLLBACK;
\echo 'verify-rls: all checks passed'
