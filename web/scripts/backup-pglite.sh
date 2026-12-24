#!/usr/bin/env bash
# Dev-data backup: copies .data/pglite (embedded database). STOP the dev server first,
# otherwise the copy can be inconsistent.   ./scripts/backup-pglite.sh [keep=7]
set -euo pipefail
cd "$(dirname "$0")/.."
src="${PGLITE_DIR:-.data/pglite}"
keep="${1:-${BACKUP_KEEP:-7}}"
dest="${BACKUP_DIR:-./backups}"
[ -d "$src" ] || { echo "no data at $src" >&2; exit 1; }
if netstat -an 2>/dev/null | grep -qE '[:.]3000 .*LISTEN'; then
  echo "warning: something is listening on port 3000. Stop the dev server before copying." >&2
  [ "${FORCE:-}" = "1" ] || exit 1
fi
mkdir -p "$dest"
out="$dest/pglite-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
tar -czf "$out" -C "$(dirname "$src")" "$(basename "$src")"
echo "wrote $out"
ls -1t "$dest"/pglite-*.tar.gz | tail -n +"$((keep + 1))" | while read -r old; do rm -f -- "$old"; done
echo "restore: stop the app, move $src aside, then: tar -xzf $out -C $(dirname "$src")"
