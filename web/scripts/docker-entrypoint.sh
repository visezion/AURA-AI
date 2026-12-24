#!/bin/sh
# Container entrypoint: builds DATABASE_URL from a Docker secret when only POSTGRES_PASSWORD_FILE is given.
# AURA_SECRET_KEY_FILE is read by the app itself (src/server/crypto.ts).
set -e
if [ -z "${DATABASE_URL:-}" ] && [ -n "${POSTGRES_PASSWORD_FILE:-}" ]; then
  pw="$(tr -d '\r\n' < "$POSTGRES_PASSWORD_FILE")"
  export DATABASE_URL="postgres://${POSTGRES_USER:-aura}:${pw}@${POSTGRES_HOST:-db}:5432/${POSTGRES_DB:-aura}"
fi
exec "$@"
