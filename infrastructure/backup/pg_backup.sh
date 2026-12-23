#!/bin/sh
# PostgreSQL backup: pg_dump custom format, checksum, and a table-of-contents integrity check.
# Usage: infrastructure/backup/pg_backup.sh [output-directory]
# Run from the repository root on the Compose host. The dump contains tenant data: encrypt it
# (for example with age or gpg) and copy it off the primary failure domain before relying on it.
set -eu

OUT_DIR="${1:-./backups}"
COMPOSE="${AURA_COMPOSE:-docker compose}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$OUT_DIR/aura-pg-$STAMP.dump"

mkdir -p "$OUT_DIR"
umask 077
# shellcheck disable=SC2016  # variables expand inside the container
$COMPOSE exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner' >"$FILE"

# A truncated or corrupt archive fails to list.
$COMPOSE exec -T db pg_restore --list <"$FILE" >/dev/null
(cd "$OUT_DIR" && sha256sum "$(basename "$FILE")" >"$(basename "$FILE").sha256")
echo "backup written: $FILE"
