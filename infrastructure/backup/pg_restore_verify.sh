#!/bin/sh
# Restore a pg_backup.sh archive into a scratch database and verify it, then drop the scratch
# database. Never touches the live database. A backup is only "successful" after this passes.
# Usage: infrastructure/backup/pg_restore_verify.sh path/to/aura-pg-<stamp>.dump
set -eu

DUMP="${1:?usage: pg_restore_verify.sh <dump-file>}"
COMPOSE="${AURA_COMPOSE:-docker compose}"
SCRATCH="aura_restore_check"

if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256")
fi

psql_admin() {
  # shellcheck disable=SC2016
  $COMPOSE exec -T db sh -c 'psql -U "$POSTGRES_USER" -v ON_ERROR_STOP=1 -At "$@"' sh "$@"
}

psql_admin -d postgres -c "DROP DATABASE IF EXISTS $SCRATCH"
psql_admin -d postgres -c "CREATE DATABASE $SCRATCH"
trap 'psql_admin -d postgres -c "DROP DATABASE IF EXISTS '"$SCRATCH"'" >/dev/null' EXIT

# shellcheck disable=SC2016
$COMPOSE exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d '"$SCRATCH"' --no-owner --exit-on-error' <"$DUMP"

echo "alembic revision:"
REVISION="$(psql_admin -d "$SCRATCH" -c "SELECT version_num FROM alembic_version")"
echo "$REVISION"
# Optional: AURA_EXPECT_ALEMBIC_HEAD=<revision> fails the check when the backup is not at the
# migration head the deployed code expects (scripts/ops/backup-restore-drill.sh sets it).
if [ -n "${AURA_EXPECT_ALEMBIC_HEAD:-}" ] && [ "$REVISION" != "$AURA_EXPECT_ALEMBIC_HEAD" ]; then
  echo "VERIFICATION FAILED: backup is at revision $REVISION, expected $AURA_EXPECT_ALEMBIC_HEAD" >&2
  exit 1
fi

# Verification query: schema, tenant data and isolation controls must all have survived.
RESULT="$(psql_admin -d "$SCRATCH" -c "
SELECT
  (SELECT count(*) FROM organizations) AS organizations,
  (SELECT count(*) FROM workspaces) AS workspaces,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity)
     AS forced_rls_tables,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public') AS policies")"
echo "organizations|workspaces|forced_rls_tables|policies = $RESULT"

FORCED="$(echo "$RESULT" | cut -d'|' -f3)"
POLICIES="$(echo "$RESULT" | cut -d'|' -f4)"
if [ "$FORCED" -lt 1 ] || [ "$POLICIES" -lt 1 ]; then
  echo "VERIFICATION FAILED: row-level security did not survive the restore" >&2
  exit 1
fi
echo "restore verification passed"
