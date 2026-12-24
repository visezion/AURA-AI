#!/usr/bin/env bash
# PostgreSQL backup for the Docker Compose deployment (custom format, restorable with restore.sh).
#   ./scripts/backup.sh
# Env: BACKUP_DIR (default ./backups), BACKUP_KEEP (default 14), COMPOSE_FILE, DB_SERVICE (default db),
#      BACKUP_UPLOAD_CMD (optional: command run as `$BACKUP_UPLOAD_CMD <file>`, e.g. "rclone copyto" style
#      wrappers of your choice; no cloud credentials are stored in this project).
# Remember: the dump holds encrypted secrets. Keep AURA_SECRET_KEY backed up separately.
set -euo pipefail
cd "$(dirname "$0")/.."

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
DB_SERVICE="${DB_SERVICE:-db}"
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/aura-$stamp.dump"

docker compose exec -T "$DB_SERVICE" pg_dump -U aura -d aura --format=custom --no-owner > "$file.partial"
if [ ! -s "$file.partial" ]; then rm -f "$file.partial"; echo "backup failed: empty dump" >&2; exit 1; fi
mv "$file.partial" "$file"
chmod 600 "$file"
echo "wrote $file ($(wc -c < "$file") bytes)"

# Keep only the newest BACKUP_KEEP dumps.
ls -1t "$BACKUP_DIR"/aura-*.dump 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | while read -r old; do
  echo "removing old backup $old"; rm -f -- "$old"
done

if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
  echo "running upload hook"
  # shellcheck disable=SC2086
  $BACKUP_UPLOAD_CMD "$file"
fi
