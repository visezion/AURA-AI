#!/bin/sh
# Runs backup-run.sh once a day at BACKUP_HOUR_UTC (default 3). Also takes one shortly after start
# when the newest dump is older than 24 hours, so a fresh install is protected immediately.
set -u
H="${BACKUP_HOUR_UTC:-3}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
sleep 60
latest="$(ls -1t "$BACKUP_DIR"/aura-2*.dump 2>/dev/null | head -n 1 || true)"
if [ -z "$latest" ] || [ -z "$(find "$latest" -mtime -1 2>/dev/null)" ]; then
  /bin/sh /scripts/backup-run.sh || echo "backup failed" >&2
fi
while true; do
  now="$(date -u +%s)"
  secs=$(( (H * 3600 - now % 86400 + 86400) % 86400 ))
  [ "$secs" -lt 60 ] && secs=$((secs + 86400))
  echo "next backup in ${secs}s"
  sleep "$secs"
  /bin/sh /scripts/backup-run.sh || echo "backup failed" >&2
done
