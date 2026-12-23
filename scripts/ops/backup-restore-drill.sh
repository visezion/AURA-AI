#!/usr/bin/env bash
# Backup and restore drill for a deployed stack. Run ON the Docker host from the repository root:
#
#   scripts/ops/backup-restore-drill.sh [backup-directory]      (default ./backups)
#
# Steps: pg_dump the live database (read-only) -> restore the archive into the scratch database
# "aura_restore_check" on the same PostgreSQL server -> verify the migration head, row-level
# security and tenant tables with infrastructure/backup/pg_restore_verify.sh -> drop the scratch
# database. The live database is only ever read by pg_dump and by the two count queries below.
# Idempotent: the scratch database is dropped first and again on exit.
#
# Environment:
#   ENV_FILE                  default .env
#   AURA_DRILL_KEEP_DUMP      1 (default) keeps the verified dump as a normal backup; 0 deletes it
#   AURA_COMPOSE              override the compose command (default: the self-hosted three files)
# Passwords are never put on a command line: psql/pg_dump run inside the db container, which
# authenticates with its own environment.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
ENV_FILE="${ENV_FILE:-.env}"
OUT_DIR="${1:-./backups}"
KEEP="${AURA_DRILL_KEEP_DUMP:-1}"
[[ -f "$ENV_FILE" ]] || { echo "ERROR: $ENV_FILE not found" >&2; exit 2; }
if [[ -f docker-compose.selfhost.yml ]]; then
  default_compose="docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml --env-file $ENV_FILE"
else
  default_compose="docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file $ENV_FILE"
fi
export AURA_COMPOSE="${AURA_COMPOSE:-$default_compose}"
read -r -a COMPOSE <<<"$AURA_COMPOSE"

log() { printf '\n==> %s\n' "$*"; }
live_psql() { # read-only counts against the live database, run inside the db container
  # shellcheck disable=SC2016  # variables expand inside the container
  "${COMPOSE[@]}" exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "$1"' sh "$1"
}

started="$(date +%s)"
log "Pre-flight: the database must be healthy"
live_psql "SELECT 1" >/dev/null || { echo "ERROR: cannot reach the live database" >&2; exit 1; }

log "Migration head expected by the deployed code"
head_line="$("${COMPOSE[@]}" run --rm -T migrate python -m alembic -c alembic.ini heads 2>/dev/null | grep '(head)' | tail -n 1 || true)"
expected_head="${head_line%% *}"
[[ -n "$expected_head" ]] || { echo "ERROR: could not determine the alembic head" >&2; exit 1; }
echo "alembic head: $expected_head"

log "Backing up (pg_dump, custom format)"
live_before="$(live_psql "SELECT (SELECT count(*) FROM organizations) || '|' || (SELECT count(*) FROM workspaces)")"
backup_out="$(sh infrastructure/backup/pg_backup.sh "$OUT_DIR")"
echo "$backup_out"
dump="$(printf '%s\n' "$backup_out" | sed -n 's/^backup written: //p' | tail -n 1)"
[[ -f "$dump" ]] || { echo "ERROR: backup file not found" >&2; exit 1; }
cleanup() {
  if [[ "$KEEP" != "1" && -n "${dump:-}" ]]; then rm -f -- "$dump" "$dump.sha256"; fi
}
trap cleanup EXIT

log "Restoring into a scratch database and verifying (the live database is not touched)"
AURA_EXPECT_ALEMBIC_HEAD="$expected_head" sh infrastructure/backup/pg_restore_verify.sh "$dump"

log "Comparing organizations|workspaces: live now vs live at dump time"
live_after="$(live_psql "SELECT (SELECT count(*) FROM organizations) || '|' || (SELECT count(*) FROM workspaces)")"
echo "before dump: $live_before   after verify: $live_after (restored counts are printed above)"

elapsed=$(($(date +%s) - started))
size="$(du -h "$dump" | cut -f1)"
echo
echo "DRILL PASSED in ${elapsed}s (dump $size). Record this run, plus how long a real restore took, in TESTING.md."
if [[ "$KEEP" == "1" ]]; then
  echo "Dump kept at $dump. Encrypt it and copy it off this host (DISASTER_RECOVERY.md)."
else
  echo "Dump deleted (AURA_DRILL_KEEP_DUMP=0)."
fi
