#!/usr/bin/env bash
# One-command self-hosted LAN install of AURA AI (console, API, workers, Keycloak login, Ollama
# local models, Caddy with an internal CA). Run ON the server from the repository directory:
#
#   AURA_DOMAIN=172.16.43.128 scripts/ops/deploy-selfhost.sh
#
# Idempotent: safe to re-run for upgrades or after a failed attempt. Existing .env values are
# never overwritten and secrets are never printed.
#
# Optional environment:
#   AURA_DOMAIN               host or IP clients use (default: first address of this host, or the
#                             value already in .env)
#   AURA_FIRST_ADMIN_EMAIL    create this Keycloak user (realm "aura") with a one-time password
#                             that is printed once and must be changed at first login
#   AURA_OLLAMA_MODELS        comma separated models to pull (default qwen2.5:3b,nomic-embed-text)
#   AURA_WAIT_SECONDS         per-service health timeout (default 600)
#
# Flags (each does one thing and exits):
#   --lock-bootstrap          set AURA_BOOTSTRAP_ALLOWED=false and recreate backend, worker and beat
#                             (run after the first owner created the organization)
#   --grant-platform-admin <email> [role]
#                             grant platform role (default super_admin); the person must have signed
#                             in once. Also enables AURA_PLATFORM_ADMIN_ENABLED when it is off
#   --reset-admin-password <email>
#                             set a temporary Keycloak password, printed once
#   --reset-mfa <email>       remove the user's authenticator-app credentials (lost device)
#   --configure-keycloak      re-apply two-factor policy and social login from .env
#
# Two-factor and social login (optional .env keys, applied by scripts/ops/keycloak-configure.sh):
#   AURA_MFA_ROLE             default-roles-aura (everyone, default) or aura-mfa-required
#   AURA_SOCIAL_{GOOGLE,MICROSOFT,GITHUB}_CLIENT_ID / _CLIENT_SECRET
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
ENV_FILE=".env"
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml --env-file "$ENV_FILE")
WAIT_SECONDS="${AURA_WAIT_SECONDS:-600}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
warn() { printf 'WARN:  %s\n' "$*" >&2; }

# --- .env helpers (never source the file; values can contain shell metacharacters) ---
env_get() { # key -> value (quotes stripped), empty if unset
  [[ -f "$ENV_FILE" ]] || return 0
  local line
  line="$(grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ ]] || [[ "$line" =~ ^\'(.*)\'$ ]]; then line="${BASH_REMATCH[1]}"; fi
  printf '%s' "$line"
}
env_set() { # key value : replace or append (value is written single-quoted)
  local tmp
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  chmod 600 "$tmp"
  KEY="$1" VAL="$2" awk '
    BEGIN { key = ENVIRON["KEY"]; val = ENVIRON["VAL"]; done = 0 }
    $0 ~ "^[ \t]*" key "=" { if (!done) { print key "=\x27" val "\x27"; done = 1 }; next }
    { print }
    END { if (!done) print key "=\x27" val "\x27" }
  ' "$ENV_FILE" >"$tmp"
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}
env_default() { # key value : set only when the key has no value yet
  [[ -n "$(env_get "$1")" ]] || env_set "$1" "$2"
}

# --- operator sub-commands (each exits; none of them touches the install flow below) ---
case "${1:-}" in
  --lock-bootstrap)
    [[ -f "$ENV_FILE" ]] || die "$ENV_FILE not found; run this from the install directory"
    env_set AURA_BOOTSTRAP_ALLOWED false
    "${COMPOSE[@]}" up -d backend worker beat # recreated because their environment changed
    echo "First-owner bootstrap is now disabled (AURA_BOOTSTRAP_ALLOWED=false)."
    exit 0
    ;;
  --grant-platform-admin)
    email="${2:-}"
    [[ -n "$email" ]] || die "usage: $0 --grant-platform-admin <email> [super_admin|support|readonly]"
    role="${3:-super_admin}"
    [[ -f "$ENV_FILE" ]] || die "$ENV_FILE not found; run this from the install directory"
    # Runs with the privileged migration role (the API role cannot write platform_admins).
    if ! out="$("${COMPOSE[@]}" run --rm -T migrate python -m app.cli platform-admin grant "$email" --role "$role" 2>&1)"; then
      if grep -q "no such user" <<<"$out"; then
        die "$email has not signed in yet. Open the console, sign in as that user once, then re-run this command."
      fi
      printf '%s\n' "$out" >&2
      die "granting the platform role failed"
    fi
    printf '%s\n' "$out" | tail -n 1
    if [[ "$(env_get AURA_PLATFORM_ADMIN_ENABLED)" != "true" ]]; then
      env_set AURA_PLATFORM_ADMIN_ENABLED true
      "${COMPOSE[@]}" up -d backend worker beat
      echo "Enabled AURA_PLATFORM_ADMIN_ENABLED=true and recreated backend, worker and beat."
    fi
    echo "$email is now platform $role. Next: scripts/ops/deploy-selfhost.sh --lock-bootstrap"
    exit 0
    ;;
  --reset-admin-password)
    [[ -n "${2:-}" ]] || die "usage: $0 --reset-admin-password <email>"
    exec bash scripts/ops/keycloak-configure.sh reset-password "$2"
    ;;
  --reset-mfa)
    [[ -n "${2:-}" ]] || die "usage: $0 --reset-mfa <email>"
    exec bash scripts/ops/keycloak-configure.sh reset-mfa "$2"
    ;;
  --configure-keycloak) # re-apply two-factor and social login settings after editing .env
    exec bash scripts/ops/keycloak-configure.sh all
    ;;
esac

# --- 1. preflight ---
log "Preflight"
command -v docker >/dev/null 2>&1 || die "docker is not installed"
docker info >/dev/null 2>&1 || die "cannot talk to the Docker daemon (is it running, is this user in the docker group?)"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 plugin is required ('docker compose')"
for tool in openssl curl awk; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done

free_kb="$(df -Pk . | awk 'NR==2 {print $4}')"
if ((free_kb < 10 * 1024 * 1024)); then die "less than 10 GB free in $(pwd); images, models and data need roughly 20 GB"; fi
if ((free_kb < 20 * 1024 * 1024)); then warn "less than 20 GB free; model pulls may fail"; fi
if [[ -r /proc/meminfo ]]; then
  mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  if ((mem_kb < 6 * 1024 * 1024)); then
    die "less than 6 GB RAM; the stack plus a 3B model needs about 8 GB"
  elif ((mem_kb < 8 * 1024 * 1024)); then
    warn "less than 8 GB RAM; keep to small models and expect slow responses"
  fi
fi

# --- 2. environment file ---
log "Environment file"
if [[ ! -s "$ENV_FILE" ]]; then # missing, or empty after an interrupted earlier run
  (umask 077 && bash scripts/ops/generate-secrets.sh >"$ENV_FILE") || die "could not generate $ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "Generated $ENV_FILE with new secrets (mode 600). Back up AURA_SECRETS_MASTER_KEYS offline."
else
  chmod 600 "$ENV_FILE"
  echo "Keeping existing $ENV_FILE; only missing keys are added."
  for key in KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD KEYCLOAK_CLIENT_SECRET; do
    if [[ -z "$(env_get "$key")" ]]; then
      env_set "$key" "$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-40)"
      echo "Added missing secret $key."
    fi
  done
fi

domain="${AURA_DOMAIN:-$(env_get AURA_DOMAIN)}"
if [[ -z "$domain" ]]; then
  domain="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [[ -n "$domain" ]] || die "set AURA_DOMAIN to the host or IP clients will use (e.g. AURA_DOMAIN=172.16.43.128)"
  warn "AURA_DOMAIN not set; using detected address $domain"
fi
[[ "$domain" != *://* && "$domain" != */* ]] || die "AURA_DOMAIN must be a bare host or IP without scheme or path"
existing_domain="$(env_get AURA_DOMAIN)"
if [[ -n "$existing_domain" && "$existing_domain" != "$domain" ]]; then
  die "AURA_DOMAIN in $ENV_FILE is '$existing_domain' but '$domain' was requested. The Keycloak realm is imported once with the old redirect URI; change it deliberately (see DEPLOYMENT.md)."
fi
env_set AURA_DOMAIN "$domain"
env_set AURA_PUBLIC_BASE_URL "https://$domain"
env_set AURA_PUBLIC_API_URL "https://$domain"
env_set AURA_CONSOLE_URL "https://$domain"
env_set AURA_CORS_ORIGINS "[\"https://$domain\"]"
env_default AURA_DEPLOYMENT_MODEL self_hosted
env_default AURA_BOOTSTRAP_ALLOWED true
env_default AURA_PUBLIC_REGISTRATION_ENABLED false
env_default AURA_OLLAMA_MODELS "${AURA_OLLAMA_MODELS:-qwen2.5:3b,nomic-embed-text}"
env_default KEYCLOAK_ADMIN_USER aura-admin
BASE="https://$domain"

if ! bash scripts/ops/preflight.sh "$ENV_FILE"; then die "preflight reported errors; fix $ENV_FILE and re-run"; fi
"${COMPOSE[@]}" config --quiet || die "compose configuration is invalid"

# --- 3. images, database, migrations ---
log "Pulling third-party images and building AURA images (first run takes several minutes)"
"${COMPOSE[@]}" pull db valkey caddy keycloak ollama
"${COMPOSE[@]}" build

log "Starting PostgreSQL and Valkey"
"${COMPOSE[@]}" up -d --wait db valkey

log "Running migrations and seeding the default plan"
"${COMPOSE[@]}" run --rm migrate
"${COMPOSE[@]}" run --rm migrate python -m app.cli bootstrap-plan

# --- 4. start everything ---
log "Starting the stack"
"${COMPOSE[@]}" up -d
# The Caddyfile is a single-file bind mount: an updated release replaces the file, and a running
# container keeps the old inode. Restart so routing changes in this release take effect.
"${COMPOSE[@]}" restart caddy

wait_healthy() { # service
  local svc="$1" cid status waited=0
  while ((waited < WAIT_SECONDS)); do
    cid="$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null || true)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
      if [[ "$status" == "healthy" || "$status" == "running" ]]; then
        printf 'ok:    %s is %s\n' "$svc" "$status"
        return 0
      fi
    fi
    sleep 5
    waited=$((waited + 5))
  done
  "${COMPOSE[@]}" logs --tail 40 "$svc" >&2 || true
  die "$svc did not become healthy within ${WAIT_SECONDS}s"
}

log "Pulling local models (${AURA_OLLAMA_MODELS:-$(env_get AURA_OLLAMA_MODELS)})"
"${COMPOSE[@]}" run --rm ollama-pull

log "Waiting for services"
for svc in ollama keycloak backend worker frontend caddy; do wait_healthy "$svc"; done

# --- 4b. zero-click local AI for organizations that have no provider (idempotent, never fatal) ---
log "Provisioning the bundled local AI brain for organizations without a provider"
if out="$("${COMPOSE[@]}" run --rm -T backend python -m app.cli provision-local-brain 2>&1)"; then
  printf '%s\n' "$out" | tail -n 1
else
  warn "local brain provisioning failed; the worker retries every 10 minutes, or re-run: ${COMPOSE[*]} run --rm backend python -m app.cli provision-local-brain"
fi

# --- 5. optional first Keycloak user ---
first_pw=""
first_email="${AURA_FIRST_ADMIN_EMAIL:-}"
if [[ -n "$first_email" ]]; then
  log "Creating Keycloak user $first_email"
  first_pw="$(openssl rand -base64 36 | tr -d '\n=+/' | cut -c1-20)"
  result="$(KC_NEW_USER="$first_email" KC_NEW_PASS="$first_pw" "${COMPOSE[@]}" exec -T -e KC_NEW_USER -e KC_NEW_PASS keycloak bash -c '
    set -e
    k=/opt/keycloak/bin/kcadm.sh
    "$k" config credentials --server http://localhost:8080/auth --realm master \
      --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null
    if [ -n "$("$k" get users -r aura -q exact=true -q username="$KC_NEW_USER" --fields id --format csv --noquotes)" ]; then
      echo EXISTS; exit 0
    fi
    "$k" create users -r aura -s username="$KC_NEW_USER" -s email="$KC_NEW_USER" \
      -s enabled=true -s emailVerified=true >/dev/null
    "$k" set-password -r aura --username "$KC_NEW_USER" --new-password "$KC_NEW_PASS" --temporary
    echo CREATED
  ' | tail -n 1)" || die "could not create the Keycloak user (create it in the admin console instead)"
  if [[ "$result" != "CREATED" ]]; then first_pw=""; echo "User already exists; password unchanged."; fi
fi

# --- 5b. two-factor policy and social login (idempotent, re-applied on every run) ---
log "Configuring Keycloak two-factor and social login"
bash scripts/ops/keycloak-configure.sh all || warn "Keycloak configuration step failed; re-run scripts/ops/deploy-selfhost.sh --configure-keycloak"

# --- 6. verification ---
log "Smoke test"
AURA_SMOKE_INSECURE=1 bash scripts/ops/smoke-test.sh "$BASE"

log "Identity wiring check"
issuer="$(curl -ksS --max-time 15 "$BASE/auth/realms/aura/.well-known/openid-configuration" | tr -d ' \n' | sed -n 's/.*"issuer":"\([^"]*\)".*/\1/p')"
[[ "$issuer" == "$BASE/auth/realms/aura" ]] || die "Keycloak issuer is '$issuer', expected '$BASE/auth/realms/aura' (check KC_HOSTNAME / AURA_DOMAIN)"
echo "ok:    issuer is $issuer"
location="$(curl -ksS --max-time 15 -o /dev/null -w '%{redirect_url}' "$BASE/api/v1/browser-session/login")"
[[ "$location" == "$BASE/auth/realms/aura/protocol/openid-connect/auth?"* ]] || die "console login does not redirect to Keycloak (got '${location%%\?*}')"
echo "ok:    /api/v1/browser-session/login redirects to Keycloak"

# Public root CA of Caddy's internal authority (a certificate, not a secret) for client trust.
if "${COMPOSE[@]}" cp caddy:/data/caddy/pki/authorities/local/root.crt ./aura-caddy-root-ca.crt >/dev/null 2>&1; then
  ca_note="Root CA certificate copied to $(pwd)/aura-caddy-root-ca.crt"
else
  ca_note="Copy it with: docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./aura-caddy-root-ca.crt"
fi

cat <<EOF

================================================================================
AURA AI is up.

  Console:        $BASE/
  Keycloak admin: $BASE/auth/admin/   (user: $(env_get KEYCLOAK_ADMIN_USER); password: KEYCLOAK_ADMIN_PASSWORD in $(pwd)/$ENV_FILE)
                  reachable from private networks only

Trust the certificate: browsers show a warning until clients trust Caddy's local CA.
  $ca_note
  Import it into each client's trust store (Windows: certmgr.msc > Trusted Root Certification
  Authorities; macOS: Keychain Access > System > Always Trust; Linux: update-ca-certificates).

First owner:
EOF
if [[ -n "$first_pw" ]]; then
  cat <<EOF
  1. Sign in at $BASE/ with   user: $first_email   one-time password: $first_pw
     (shown only now and not stored; Keycloak forces a new password at first login).
EOF
else
  cat <<EOF
  1. Create a user: open $BASE/auth/admin/, sign in as the Keycloak admin, switch to realm
     "aura" > Users > Add user (set email, tick "Email verified"), then Credentials > Set
     password. Or re-run with AURA_FIRST_ADMIN_EMAIL=you@example.com to have it created.
EOF
fi
cat <<EOF
  2. Open $BASE/ , click Sign in, then create your organization on the onboarding screen.
     (AURA_BOOTSTRAP_ALLOWED=true lets any signed-in user without a workspace do this once.)
  3. Lock it down: scripts/ops/deploy-selfhost.sh --lock-bootstrap
     Platform admin: scripts/ops/deploy-selfhost.sh --grant-platform-admin <email>  (after that
     user signed in once). Lost password: --reset-admin-password <email>; lost device: --reset-mfa <email>.
     Second factor applies to role "$(env_get AURA_MFA_ROLE)" (blank = everyone, the default); users enrol an
     authenticator app (TOTP) at their first sign-in.
  4. Add the local model: Settings > AI > Add provider > Ollama (local), Base URL
     http://ollama:11434, then Discover models. Models pulled: $(env_get AURA_OLLAMA_MODELS)

Back up AURA_SECRETS_MASTER_KEYS from $(pwd)/$ENV_FILE offline.
================================================================================
EOF
