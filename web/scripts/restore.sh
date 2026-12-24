#!/usr/bin/env bash
# Restore a dump made by backup.sh into the Compose database. DESTROYS current data.
#   ./scripts/restore.sh backups/aura-20260101T000000Z.dump [--yes]
set -euo pipefail
cd "$(dirname "$0")/.."

file="${1:-}"; yes="${2:-}"
if [ -z "$file" ] || [ ! -f "$file" ]; then echo "usage: $0 <dump-file> [--yes]" >&2; exit 2; fi
DB_SERVICE="${DB_SERVICE:-db}"

if [ "$yes" != "--yes" ]; then
  echo "This replaces ALL data in the AURA database with $file."
  read -r -p "Type RESTORE to continue: " answer
  [ "$answer" = "RESTORE" ] || { echo "aborted"; exit 1; }
fi

echo "stopping web and worker"
docker compose stop web worker
echo "restoring"
docker compose exec -T "$DB_SERVICE" pg_restore -U aura -d aura --clean --if-exists --no-owner --exit-on-error < "$file"
echo "starting web and worker"
docker compose start web worker
echo "done. Check /api/health and sign in."
