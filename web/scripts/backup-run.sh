#!/bin/sh
# One backup, run inside the backup container (also: docker compose exec backup /scripts/backup-run.sh).
# Writes aura-<UTC>.dump (pg_dump custom format) and aura-assets-<UTC>.tar.gz, prunes to BACKUP_KEEP of each,
# then runs BACKUP_UPLOAD_CMD "<file>" for each new file when set. The dump holds encrypted secrets:
# keep AURA_SECRET_KEY backed up separately.
set -eu
BACKUP_DIR="${BACKUP_DIR:-/backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
if [ -n "${POSTGRES_PASSWORD_FILE:-}" ] && [ -z "${PGPASSWORD:-}" ]; then
  PGPASSWORD="$(tr -d '\r\n' < "$POSTGRES_PASSWORD_FILE")"; export PGPASSWORD
fi
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/aura-$stamp.dump"

pg_dump --format=custom --no-owner > "$file.partial"
if [ ! -s "$file.partial" ]; then rm -f "$file.partial"; echo "backup failed: empty dump" >&2; exit 1; fi
mv "$file.partial" "$file"
chmod 600 "$file"
echo "wrote $file ($(wc -c < "$file") bytes)"

assets=""
if [ -d /data/assets ] && [ -n "$(ls -A /data/assets 2>/dev/null)" ]; then
  assets="$BACKUP_DIR/aura-assets-$stamp.tar.gz"
  tar -czf "$assets.partial" -C /data assets && mv "$assets.partial" "$assets" && chmod 600 "$assets"
  echo "wrote $assets"
fi

for pattern in "aura-2*.dump" "aura-assets-*.tar.gz"; do
  ls -1t "$BACKUP_DIR"/$pattern 2>/dev/null | tail -n +"$((BACKUP_KEEP + 1))" | while read -r old; do
    echo "removing old backup $old"; rm -f -- "$old"
  done
done

if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
  for f in "$file" $assets; do
    echo "upload hook: $f"
    # shellcheck disable=SC2086
    $BACKUP_UPLOAD_CMD "$f" || echo "upload hook failed for $f (local copy kept)" >&2
  done
fi
