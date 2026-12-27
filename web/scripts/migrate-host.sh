#!/usr/bin/env bash
# Backup & move (Settings > Backup & move), the host half. Started by self-update.sh (the aura-update unit, as root on
# the host) when the app writes request.json with "action": "export" or "restore". Never run inside a container.
#   export:  pg_dump of the whole database into .update/migrate/export/db.dump, which the app encrypts into a .aura
#            download together with the generated files and the server's secret key.
#   restore: the app has already checked the uploaded .aura file and unpacked .update/migrate/import/{db.dump,secret.key}.
#            This saves a safety copy of the current database and web/.env, replaces the database, sets the old server's
#            AURA_SECRET_KEY, restarts web and worker and waits for health. When anything fails, the safety copy and the
#            previous .env are put back.
# Progress goes to .update/migrate/status.json and .update/migrate/host.log.
#   bash migrate-host.sh export|restore [requested-by]
set -uo pipefail

action="${1:-}"
by="${2:-}"
REPO_DIR="${AURA_REPO_DIR:-/opt/aura}"
UPDATE_DIR="${AURA_UPDATE_DIR:-$REPO_DIR/.update}"
MIG="$UPDATE_DIR/migrate"
SAFE_DIR="$REPO_DIR/update-backups" # outside the folder the app can write to
APP_UID="${AURA_APP_UID:-1000}"
WEB="$REPO_DIR/web"
ENV_FILE="$WEB/.env"
STATUS="$MIG/status.json"
LOG="$MIG/host.log"

mkdir -p "$MIG" && chown "$APP_UID:$APP_UID" "$MIG" && chmod 750 "$MIG"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
clean() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' '   ' | cut -c1-400; }
started="$(now)"
status() { # status STATE MESSAGE
  local fin=""; case "$1" in running|requested) ;; *) fin="$(now)" ;; esac
  printf '{"op":"%s","state":"%s","requestedBy":"%s","startedAt":"%s","updatedAt":"%s","finishedAt":"%s","by":"host","message":"%s"}\n' \
    "$(clean "$action")" "$1" "$(clean "$by")" "$started" "$(now)" "$fin" "$(clean "$2")" > "$STATUS.tmp"
  chown "$APP_UID:$APP_UID" "$STATUS.tmp" 2>/dev/null || true
  chmod 644 "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
}
log() { printf '[%s] %s\n' "$(now)" "$*"; }
: > "$LOG"
chown "$APP_UID:$APP_UID" "$LOG" 2>/dev/null || true
chmod 644 "$LOG"
exec >>"$LOG" 2>&1

db="$(docker ps --filter 'label=com.docker.compose.service=db' --filter 'label=com.docker.compose.project=aura' --format '{{.Names}}' | head -n1)"
if [ -z "$db" ]; then
  log "The database container is not running."
  status failed "The database container is not running, so nothing was changed."
  exit 1
fi
dbsh() { docker exec -i "$db" sh -c "$1"; } # runs inside the db container, where POSTGRES_USER and POSTGRES_DB are set
compose() { (cd "$WEB" && docker compose "$@"); }

wait_healthy() { # up to 5 minutes, like deploy.sh
  for _ in $(seq 1 60); do
    if compose exec -T web wget -qO- "http://127.0.0.1:3000/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 5
  done
  return 1
}

fresh_db() { # drops and recreates the application database (web and worker must be stopped)
  dbsh 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE IF EXISTS \"${POSTGRES_DB:-$POSTGRES_USER}\" WITH (FORCE)" -c "CREATE DATABASE \"${POSTGRES_DB:-$POSTGRES_USER}\" OWNER \"$POSTGRES_USER\""'
}
restore_dump() { # restore_dump FILE: a pg_dump custom-format file into the empty database
  dbsh 'pg_restore -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" --no-owner --exit-on-error' < "$1"
}

# ------------------------------------------------------------------ export ------------------------------------------------------------------
if [ "$action" = export ]; then
  log "Backup for moving requested by ${by:-unknown}"
  status running "Copying the database"
  out="$MIG/export"
  mkdir -p "$out" && chown "$APP_UID:$APP_UID" "$out" && chmod 750 "$out"
  rm -f "$out/db.dump" "$out/db.dump.partial"
  if ! dbsh 'pg_dump -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" --format=custom --no-owner' > "$out/db.dump.partial" \
     || [ ! -s "$out/db.dump.partial" ] || ! dbsh 'pg_restore --list >/dev/null' < "$out/db.dump.partial"; then
    rm -f "$out/db.dump.partial"
    log "pg_dump failed."
    status failed "The database could not be copied. See the log."
    exit 1
  fi
  chown "$APP_UID:$APP_UID" "$out/db.dump.partial" && chmod 600 "$out/db.dump.partial"
  mv -f "$out/db.dump.partial" "$out/db.dump"
  size="$(stat -c %s "$out/db.dump")"
  log "Database copied: $size bytes. The app adds the generated files and the key when it is downloaded."
  status ready "The backup is ready to download."
  exit 0
fi

# ------------------------------------------------------------------ restore ------------------------------------------------------------------
if [ "$action" != restore ]; then
  log "Unknown request: $action"
  status failed "Unknown request."
  exit 1
fi

in="$MIG/import"
key_file="$in/secret.key"
dump="$in/db.dump"
finish() { shred -u "$key_file" 2>/dev/null || rm -f "$key_file"; }
trap finish EXIT
if [ ! -s "$dump" ] || [ ! -s "$key_file" ]; then
  log "The checked backup is missing from $in."
  status failed "The checked backup was not found on the server. Upload it again."
  exit 1
fi
key="$(tr -d '\r\n' < "$key_file")"
if ! printf '%s' "$key" | grep -Eq '^[A-Za-z0-9+/=._~:@%^,!-]{32,512}$'; then
  log "The secret key in the backup has characters that cannot be written to .env safely."
  status failed "The old server's secret key cannot be set automatically. Nothing was changed."
  exit 1
fi
if ! dbsh 'pg_restore --list >/dev/null' < "$dump"; then
  log "The database file in the backup is not readable by pg_restore."
  status failed "The database in the backup is not readable. Nothing was changed."
  exit 1
fi
log "Restore requested by ${by:-unknown}"

mkdir -p "$SAFE_DIR" && chmod 700 "$SAFE_DIR"
stamp="$(date -u +%Y%m%d%H%M%S)"
safe="$SAFE_DIR/before-restore-$stamp.dump"
safe_env="$SAFE_DIR/env-before-restore-$stamp"
status running "Saving a safety copy of this server's current data"
if ! dbsh 'pg_dump -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}" --format=custom --no-owner' > "$safe" || [ ! -s "$safe" ]; then
  rm -f "$safe"
  log "The safety copy failed; nothing was changed."
  status failed "The safety copy of this server's data failed, so nothing was changed."
  exit 1
fi
chmod 600 "$safe"
cp -p "$ENV_FILE" "$safe_env" && chmod 600 "$safe_env"
secrets_key="$WEB/secrets/aura_secret_key"
[ -f "$secrets_key" ] && cp -p "$secrets_key" "$safe_env.secret" && chmod 600 "$safe_env.secret"
ls -1t "$SAFE_DIR"/before-restore-*.dump 2>/dev/null | tail -n +4 | xargs -r rm -f # keep the newest three
log "Safety copy: $safe; previous settings: $safe_env"

set_key() { # writes AURA_SECRET_KEY into web/.env (and the Docker secret file when that is used)
  local tmp="$ENV_FILE.tmp.$$"
  { grep -v '^AURA_SECRET_KEY=' "$ENV_FILE" || true; printf 'AURA_SECRET_KEY=%s\n' "$1"; } > "$tmp"
  chmod 600 "$tmp" && mv -f "$tmp" "$ENV_FILE"
  if [ -f "$secrets_key" ]; then printf '%s' "$1" > "$secrets_key" && chmod 600 "$secrets_key"; fi
}

rollback() {
  log "Putting back this server's previous data and settings."
  status running "The restore failed; putting back this server's previous data"
  compose stop web worker || true
  cp -p "$safe_env" "$ENV_FILE"
  [ -f "$safe_env.secret" ] && cp -p "$safe_env.secret" "$secrets_key"
  if fresh_db && restore_dump "$safe" && compose up -d && wait_healthy; then
    log "Rolled back. Nothing from the backup was kept in the database."
    status failed "$1 This server's previous data was put back."
  else
    log "The rollback did not come up healthy. Manual help: cd $WEB && bash scripts/restore.sh $safe --yes (and copy $safe_env to .env)."
    status failed "$1 Putting the previous data back also failed; manual help is needed (see the log)."
  fi
  exit 1
}

status running "Stopping Aura while the database is replaced"
compose stop web worker
status running "Replacing the database with the backup"
if ! fresh_db; then rollback "The database could not be emptied."; fi
if ! restore_dump "$dump"; then rollback "The backup's database could not be loaded."; fi
log "Database restored from the backup."
set_key "$key"
log "AURA_SECRET_KEY set to the old server's key (the previous one is in $safe_env)."
status running "Starting Aura with the moved data"
if ! compose up -d; then rollback "Aura could not be started with the moved data."; fi
if ! wait_healthy; then rollback "Aura did not become healthy with the moved data."; fi
rm -f "$dump"
log "Done. Aura runs on the moved data. Sign in with an account from the old server."
status succeeded "Moved. Sign in with your account from the old server."
exit 0
