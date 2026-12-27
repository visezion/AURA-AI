#!/usr/bin/env bash
# Installs a GitHub release on this server when an owner or admin presses Update in Settings > Updates.
# Run by the aura-update systemd unit (see scripts/install-updater.sh) as root on the host, never inside a container.
#   The app writes $UPDATE_DIR/request.json ({"tag":"v1.0.42",...}); this script:
#   1. backs up the database, 2. checks out the release tag, 3. rebuilds and restarts the stack (deploy.sh),
#   4. checks health, and rolls back to the previous commit when anything fails.
# Progress goes to $UPDATE_DIR/status.json and $UPDATE_DIR/update.log, which the app shows while it restarts.
set -uo pipefail

REPO_DIR="${AURA_REPO_DIR:-/opt/aura}"
UPDATE_DIR="${AURA_UPDATE_DIR:-$REPO_DIR/.update}"
BACKUP_DIR="$REPO_DIR/update-backups" # outside the folder the app can write to
REQ="$UPDATE_DIR/request.json"
LOG="$UPDATE_DIR/update.log"
STATUS="$UPDATE_DIR/status.json"
LOCK="$UPDATE_DIR/.lock"
APP_UID="${AURA_APP_UID:-1000}"

[ -f "$REQ" ] || exit 0
exec 9>"$LOCK"
flock -n 9 || exit 0

tag="$(sed -n 's/.*"tag"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REQ" | head -n1)"
by="$(sed -n 's/.*"requestedBy"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REQ" | head -n1 | tr -cd '[:alnum:]@._ -' | cut -c1-120)"
action="$(sed -n 's/.*"action"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/p' "$REQ" | head -n1)"
rm -f "$REQ"

# Backup & move requests (Settings > Backup & move) use the same request file and lock; the lock (fd 9) stays held.
case "$action" in
  export|restore) exec /bin/bash "$REPO_DIR/web/scripts/migrate-host.sh" "$action" "$by" ;;
  "") ;;
  *) exit 0 ;;
esac

git_() { git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
clean() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' '   ' | cut -c1-400; }
started="$(now)"
from_version="$(grep -E '^AURA_VERSION=' "$REPO_DIR/web/.env" 2>/dev/null | head -n1 | cut -d= -f2-)"
from_version="${from_version:-$(git_ rev-parse --short HEAD 2>/dev/null || echo unknown)}"
status() { # status STATE MESSAGE
  local fin=""; [ "$1" = running ] || fin="$(now)"
  printf '{"state":"%s","from":"%s","to":"%s","requestedBy":"%s","startedAt":"%s","finishedAt":"%s","message":"%s"}\n' \
    "$1" "$(clean "$from_version")" "$(clean "$tag")" "$(clean "$by")" "$started" "$fin" "$(clean "$2")" > "$STATUS.tmp"
  chown "$APP_UID:$APP_UID" "$STATUS.tmp" 2>/dev/null || true
  chmod 644 "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
}
log() { printf '[%s] %s\n' "$(now)" "$*"; }

: > "$LOG"
chown "$APP_UID:$APP_UID" "$LOG" 2>/dev/null || true
chmod 644 "$LOG"
exec >>"$LOG" 2>&1

if ! printf '%s' "$tag" | grep -Eq '^v[0-9]+(\.[0-9]+){1,3}$'; then
  log "Refusing request: '$tag' is not a release tag."
  status failed "Not a release tag: $tag"
  exit 1
fi
log "Update to $tag requested by ${by:-unknown}; current version $from_version"
status running "Backing up the database"

set_version() { # set_version VALUE: keeps AURA_VERSION in web/.env (compose passes it to the build and the app)
  local env="$REPO_DIR/web/.env"
  if grep -qE '^AURA_VERSION=' "$env"; then sed -i "s|^AURA_VERSION=.*|AURA_VERSION=$1|" "$env"; else printf 'AURA_VERSION=%s\n' "$1" >> "$env"; fi
}
deploy() { (cd "$REPO_DIR/web" && bash scripts/deploy.sh); }

mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
backup="$BACKUP_DIR/before-$tag-$(date -u +%Y%m%d%H%M%S).sql.gz"
db="$(docker ps --filter 'label=com.docker.compose.service=db' --filter 'label=com.docker.compose.project=aura' --format '{{.Names}}' | head -n1)"
if [ -z "$db" ] || ! docker exec "$db" sh -c 'pg_dump -U "$POSTGRES_USER" "${POSTGRES_DB:-$POSTGRES_USER}"' | gzip -c > "$backup" || ! gzip -t "$backup"; then
  log "Database backup failed; nothing was changed."
  rm -f "$backup"
  status failed "The database backup failed, so nothing was changed."
  exit 1
fi
chmod 600 "$backup"
log "Backup saved: $backup ($(stat -c %s "$backup") bytes)"
ls -1t "$BACKUP_DIR"/before-*.sql.gz 2>/dev/null | tail -n +6 | xargs -r rm -f # keep the newest five

prev="$(git_ rev-parse HEAD)"
status running "Downloading $tag"
if ! git_ fetch --quiet --depth 50 origin "refs/tags/$tag:refs/tags/$tag"; then
  log "Could not download $tag from GitHub; nothing was changed."
  status failed "Could not download $tag from GitHub, so nothing was changed."
  exit 1
fi
git_ reset --quiet --hard "refs/tags/$tag"
log "Checked out $tag ($(git_ rev-parse --short HEAD)); previous commit ${prev:0:7}"
set_version "$tag"

status running "Building and restarting Aura (this takes a few minutes)"
if deploy; then
  log "Aura $tag is running and healthy."
  status succeeded "Aura $tag is installed and healthy."
  exit 0
fi

log "The new version did not become healthy; rolling back to ${prev:0:7}."
status running "The update failed; restoring the previous version"
git_ reset --quiet --hard "$prev"
set_version "$from_version"
if deploy; then
  log "Rolled back to $from_version. The database backup from before the update is $backup."
  status failed "The update to $tag failed and the previous version ($from_version) was restored. See the log."
else
  log "Rollback did not become healthy either. Restore manually: cd $REPO_DIR/web && bash scripts/restore.sh $backup"
  status failed "The update failed and the rollback did not come up healthy. Manual help is needed; see the log."
fi
exit 1
