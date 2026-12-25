#!/usr/bin/env bash
# One-time setup of the Update button (Settings > Updates). Run once on the server, from the repository checkout:
#   sudo bash web/scripts/install-updater.sh
# It creates the shared folder the app writes update requests to (.update, mounted into the web container) and a
# systemd path unit that runs scripts/self-update.sh on the host when a request appears. The containers never get
# access to Docker or the host; they can only ask for the latest release to be installed.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo: sudo bash $0" >&2; exit 1; }
cd "$(dirname "$0")/../.."
REPO_DIR="$(pwd)"
UPDATE_DIR="$REPO_DIR/.update"
APP_UID="${AURA_APP_UID:-1000}" # the "node" user of the web image

for c in git flock systemctl docker; do command -v "$c" >/dev/null || { echo "$c is required" >&2; exit 1; }; done
[ -d "$REPO_DIR/.git" ] || { echo "$REPO_DIR is not a git checkout of Aura; clone it first (see README)." >&2; exit 1; }

mkdir -p "$UPDATE_DIR"
chown "$APP_UID:$APP_UID" "$UPDATE_DIR"
chmod 750 "$UPDATE_DIR"

cat > /etc/systemd/system/aura-update.service <<EOF
[Unit]
Description=Install an Aura release requested from the app
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
Environment=AURA_REPO_DIR=$REPO_DIR
Environment=AURA_UPDATE_DIR=$UPDATE_DIR
Environment=AURA_APP_UID=$APP_UID
# Run a copy: the update replaces the script in the checkout while it runs.
ExecStart=/bin/bash -c 'install -m 700 "$REPO_DIR/web/scripts/self-update.sh" /run/aura-self-update.sh && exec /bin/bash /run/aura-self-update.sh'
TimeoutStartSec=3600
EOF

cat > /etc/systemd/system/aura-update.path <<EOF
[Unit]
Description=Watch for Aura update requests from the app

[Path]
PathExists=$UPDATE_DIR/request.json
Unit=aura-update.service

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now aura-update.path
date -u +%Y-%m-%dT%H:%M:%SZ > "$UPDATE_DIR/updater-installed"
chown "$APP_UID:$APP_UID" "$UPDATE_DIR/updater-installed"
echo "Updater installed: requests in $UPDATE_DIR are handled by aura-update.service."
echo "If the web container was already running, recreate it once so it sees the folder: cd $REPO_DIR/web && docker compose up -d web"
