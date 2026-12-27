#!/usr/bin/env bash
# First install / re-run on a fresh Ubuntu 24.04 server. Idempotent: never overwrites an existing .env value.
#   ./scripts/deploy.sh [--domain aura.example.com] [--http-port 80] [--https-port 443] [--tag 1.0.0] [--secrets]
#                       [--http-only | --https]   (--http-only: plain HTTP, no certificate; for a private network or behind
#                       a proxy that adds HTTPS. The choice is kept in .env; --https switches back.)
# It does NOT install Docker for you (it prints the official command to run). It never commits secrets:
# .env and ./secrets are git-ignored and written with mode 600.
set -euo pipefail
cd "$(dirname "$0")/.."

DOMAIN=""; TAG=""; USE_SECRETS=0; HTTP_PORT=""; HTTPS_PORT=""; HTTP_ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --http-port) HTTP_PORT="${2:-}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:-}"; shift 2 ;;
    --secrets) USE_SECRETS=1; shift ;;
    --http-only) HTTP_ONLY=true; shift ;;
    --https) HTTP_ONLY=false; shift ;;
    -h|--help) sed -n 2,8p "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

say "Checking prerequisites"
command -v openssl >/dev/null || die "openssl is required (sudo apt-get install -y openssl)"
command -v curl >/dev/null || die "curl is required (sudo apt-get install -y curl)"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  cat <<'MSG'
Docker Engine with the Compose plugin is not installed. Install it from the official instructions, then re-run this script:
  https://docs.docker.com/engine/install/ubuntu/
The convenience script is documented there; review it before running it yourself:
  curl -fsSL https://get.docker.com -o get-docker.sh && less get-docker.sh && sudo sh get-docker.sh
  sudo usermod -aG docker "$USER"   # then log out and back in
This script does not download or run it for you.
MSG
  exit 1
fi
docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (is it running? is your user in the docker group?)"
mem_kb="$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
[ "$mem_kb" -ge 3500000 ] || echo "WARNING: under 4 GB RAM detected; the build and the stack may be slow or get killed."
command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active" && echo "NOTE: ufw is active. Allow ports: sudo ufw allow 80,443/tcp && sudo ufw allow 443/udp"

get_env() { grep -E "^$1=" .env 2>/dev/null | head -n1 | cut -d= -f2- || true; }
set_env() { # set_env KEY VALUE : only when the key is missing or empty
  local cur; cur="$(get_env "$1")"
  [ -n "$cur" ] && return 0
  if grep -qE "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}

say "Preparing .env"
if [ ! -f .env ]; then cp .env.example .env; echo "created .env from .env.example"; fi
chmod 600 .env
if [ "$USE_SECRETS" = 1 ]; then
  mkdir -p secrets && chmod 700 secrets && echo "*" > secrets/.gitignore
  [ -s secrets/postgres_password ] || { openssl rand -hex 24 > secrets/postgres_password; echo "created secrets/postgres_password"; }
  [ -s secrets/aura_secret_key ] || { openssl rand -base64 48 | tr -d '\n' > secrets/aura_secret_key; echo "created secrets/aura_secret_key"; }
  chmod 600 secrets/*
  COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.secrets.yml)
else
  set_env POSTGRES_PASSWORD "$(openssl rand -hex 24)"
  set_env AURA_SECRET_KEY "$(openssl rand -base64 48 | tr -d '\n')"
  COMPOSE=(docker compose)
fi
set_env METRICS_TOKEN "$(openssl rand -hex 24)"
put_env() { if grep -qE "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi; }
[ -z "$HTTP_PORT" ] || put_env AURA_HTTP_PORT "$HTTP_PORT"
[ -z "$HTTPS_PORT" ] || put_env AURA_HTTPS_PORT "$HTTPS_PORT"
[ -z "$HTTP_ONLY" ] || put_env AURA_HTTP_ONLY "$HTTP_ONLY"
[ -z "$DOMAIN" ] || put_env AURA_DOMAIN "$DOMAIN"
if [ "$(get_env AURA_HTTP_ONLY)" = true ]; then
  # Plain HTTP: Caddy serves the HTTP port without a certificate or redirect, and cookies drop the Secure flag.
  put_env AURA_CADDYFILE Caddyfile.http
  put_env AURA_INSECURE_COOKIES true
  p="$(get_env AURA_HTTP_PORT)"; port_suffix=""; [ -z "$p" ] || [ "$p" = 80 ] || port_suffix=":$p"
  d="$(get_env AURA_DOMAIN)"; [ -z "$d" ] || put_env AURA_PUBLIC_URL "http://$d$port_suffix"
  echo "NOTE: plain-HTTP mode. Passwords and sessions cross the network unencrypted: use it only on a private"
  echo "      network (LAN, Tailscale) or behind a proxy that adds HTTPS. Switch back with --https."
else
  if [ "$HTTP_ONLY" = false ]; then put_env AURA_CADDYFILE Caddyfile; put_env AURA_INSECURE_COOKIES false; fi
  hp="$(get_env AURA_HTTPS_PORT)"; port_suffix=""; [ -z "$hp" ] || [ "$hp" = 443 ] || port_suffix=":$hp"
  [ -z "$DOMAIN" ] || put_env AURA_PUBLIC_URL "https://$DOMAIN$port_suffix"
fi
if [ -n "$TAG" ]; then sed -i '/^AURA_IMAGE_TAG=/d' .env; echo "AURA_IMAGE_TAG=$TAG" >> .env; fi

domain="$(get_env AURA_DOMAIN)"
if [ -z "$domain" ] || [ "$domain" = "localhost" ]; then
  echo "NOTE: AURA_DOMAIN is '${domain:-unset}'. For a public install set a real domain (DNS A record pointing here) and re-run:"
  echo "      ./scripts/deploy.sh --domain aura.example.com"
fi
echo "IMPORTANT: copy .env (or secrets/) to a password manager now. Without AURA_SECRET_KEY, backups cannot decrypt saved keys."

# Folder for update requests from the app (see scripts/install-updater.sh); created here so Docker does not make it root-only.
mkdir -p ../.update

say "Building and starting (first build takes several minutes)"
"${COMPOSE[@]}" up -d --build

say "Waiting for the stack to become healthy (up to 5 minutes)"
ok=0
for _ in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T web wget -qO- "http://127.0.0.1:3000/api/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
if [ "$ok" != 1 ]; then
  echo "Not healthy yet. Recent logs:"; "${COMPOSE[@]}" logs --tail 40 web worker || true
  die "health check did not pass. See docs/DEPLOY.md troubleshooting."
fi
"${COMPOSE[@]}" ps

say "Done"
url="$(get_env AURA_PUBLIC_URL)"
echo "Open ${url:-https://your-domain}/setup and create the owner account. The one-time setup token:"
tok="$(get_env AURA_SETUP_TOKEN)"
if [ -n "$tok" ]; then echo "  (fixed token from .env: AURA_SETUP_TOKEN)"; else
  "${COMPOSE[@]}" logs web 2>/dev/null | grep -A2 "first-time setup" | tail -n 3 || echo "  (already used, or find it with: docker compose logs web | grep -A2 'first-time setup')"
fi
echo "Uptime monitor URL: ${url:-https://your-domain}/api/health   Backups: daily at 03:00 UTC into the 'backups' volume."
