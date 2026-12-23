#!/usr/bin/env bash
# Public-endpoint load test for a deployed stack (health, readiness, plans, console, /l/ redirect).
# Read-only GETs, no authentication, no writes. Run ON the Docker host from the repository root:
#
#   scripts/ops/load-test.sh                       # 50 concurrent for 60 s against https://$AURA_DOMAIN
#   AURA_LOAD_CONCURRENCY=100 AURA_LOAD_DURATION=120 scripts/ops/load-test.sh
#
# The generator is scripts/ops/load_test.py (httpx) run inside the already-built backend image
# on the host network, so nothing is installed and no third-party image is pulled.
#
# Environment (all optional):
#   AURA_LOAD_BASE_URL      default https://<AURA_DOMAIN from .env>
#   AURA_LOAD_CONCURRENCY   default 50 (max 200 unless AURA_LOAD_FORCE=1)
#   AURA_LOAD_DURATION      seconds, default 60 (max 600 unless AURA_LOAD_FORCE=1)
#   AURA_LOAD_SLUG          an existing short-link slug (default: a missing one, expects 404)
#   AURA_LOAD_MAX_ERROR_RATE percent, default 1;  AURA_LOAD_MAX_P95_MS default 2000
#   AURA_LOAD_CA_FILE       CA certificate to trust (default ./aura-caddy-root-ca.crt when present,
#                           otherwise certificate checks are skipped for the self-hosted LAN install)
#   ENV_FILE (default .env), COMPOSE_PROJECT (default aura-ai)
# Expect HTTP 429 once the API rate limiter engages; those are counted separately from errors.
# Run it off-hours: it competes with real users for the same CPU.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
ENV_FILE="${ENV_FILE:-.env}"
PROJECT="${COMPOSE_PROJECT:-aura-ai}"
CONCURRENCY="${AURA_LOAD_CONCURRENCY:-50}"
DURATION="${AURA_LOAD_DURATION:-60}"

[[ "$CONCURRENCY" =~ ^[0-9]+$ && "$DURATION" =~ ^[0-9]+$ ]] || { echo "concurrency and duration must be integers" >&2; exit 2; }
if [[ "${AURA_LOAD_FORCE:-0}" != "1" ]] && ((CONCURRENCY > 200 || DURATION > 600 || CONCURRENCY < 1 || DURATION < 1)); then
  echo "refusing: concurrency must be 1-200 and duration 1-600 s (set AURA_LOAD_FORCE=1 to override)" >&2
  exit 2
fi

env_get() {
  [[ -f "$ENV_FILE" ]] || return 0
  local line
  line="$(grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ ]] || [[ "$line" =~ ^\'(.*)\'$ ]]; then line="${BASH_REMATCH[1]}"; fi
  printf '%s' "$line"
}

base="${AURA_LOAD_BASE_URL:-}"
if [[ -z "$base" ]]; then
  domain="$(env_get AURA_DOMAIN)"
  [[ -n "$domain" ]] || { echo "set AURA_LOAD_BASE_URL or AURA_DOMAIN in $ENV_FILE" >&2; exit 2; }
  base="https://$domain"
fi

image="$(docker inspect "${PROJECT}-backend-1" --format '{{.Config.Image}}' 2>/dev/null || true)"
[[ -n "$image" ]] || { echo "backend container ${PROJECT}-backend-1 not found; is the stack up (COMPOSE_PROJECT=$PROJECT)?" >&2; exit 2; }

mounts=(-v "$PWD/scripts/ops/load_test.py:/load/load_test.py:ro")
tls=(--insecure)
ca="${AURA_LOAD_CA_FILE:-./aura-caddy-root-ca.crt}"
if [[ -f "$ca" ]]; then
  # The container runs unprivileged; the operator copy may be mode 600. A CA certificate is
  # public, so mount a world-readable temporary copy instead.
  ca_copy="$(mktemp)"
  trap 'rm -f "$ca_copy"' EXIT
  cp "$ca" "$ca_copy" && chmod 644 "$ca_copy"
  mounts+=(-v "$ca_copy:/load/ca.crt:ro")
  tls=(--ca-file /load/ca.crt)
fi

echo "==> $CONCURRENCY concurrent workers for ${DURATION}s against $base (image $image)"
docker run --rm --network host --entrypoint python \
  -e PYTHONDONTWRITEBYTECODE=1 \
  "${mounts[@]}" "$image" /load/load_test.py \
  --base "$base" --concurrency "$CONCURRENCY" --duration "$DURATION" \
  --slug "${AURA_LOAD_SLUG:-load-test-missing}" \
  --max-error-rate "${AURA_LOAD_MAX_ERROR_RATE:-1}" --max-p95-ms "${AURA_LOAD_MAX_P95_MS:-2000}" \
  "${tls[@]}"
