#!/bin/sh
# Idempotently create the keycloak role and database (runs as the PostgreSQL owner role).
# Connection settings come from PGHOST/PGUSER/PGPASSWORD/PGDATABASE; the role password from
# KEYCLOAK_DB_PASSWORD. Re-running re-synchronises the role password with .env.
set -eu

psql --set=ON_ERROR_STOP=1 --set=kc_password="$KEYCLOAK_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE keycloak LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE', :'kc_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keycloak')
\gexec

SELECT format('ALTER ROLE keycloak PASSWORD %L', :'kc_password')
\gexec

SELECT 'CREATE DATABASE keycloak OWNER keycloak'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'keycloak')
\gexec
SQL
echo "keycloak database ready"
