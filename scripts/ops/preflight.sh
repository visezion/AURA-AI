#!/usr/bin/env bash
# Pre-deployment check of a production .env against the validations in backend/app/core/config.py
# and docker-compose.prod.yml. Prints actionable errors; never prints secret values.
# Usage: scripts/ops/preflight.sh [path-to-env-file]   (default: ./.env)
# Exit code: 0 = no errors (warnings allowed), 1 = at least one error.
set -euo pipefail

ENV_FILE="${1:-.env}"
errors=0
warnings=0

err() { printf 'ERROR: %s\n' "$*" >&2; errors=$((errors + 1)); }
warn() { printf 'WARN:  %s\n' "$*" >&2; warnings=$((warnings + 1)); }
ok() { printf 'ok:    %s\n' "$*"; }

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: env file '$ENV_FILE' not found. Create it with scripts/ops/generate-secrets.sh." >&2
  exit 1
fi

# Parse KEY=VALUE lines without executing the file (values may contain shell metacharacters).
declare -A ENVV=()
while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line%$'\r'}"
  [[ "$line" =~ ^[[:space:]]*# ]] && continue
  [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
  key="${BASH_REMATCH[1]}"
  val="${BASH_REMATCH[2]}"
  if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
  ENVV["$key"]="$val"
done <"$ENV_FILE"

get() { printf '%s' "${ENVV[$1]:-}"; }
is_set() { [[ -n "${ENVV[$1]:-}" ]]; }
is_true() { [[ "${ENVV[$1]:-}" =~ ^([Tt]rue|1|yes)$ ]]; }

require() { # name, hint
  if is_set "$1"; then ok "$1 is set"; else err "$1 is required: $2"; fi
}
require_https() { # name
  if is_set "$1"; then
    [[ "$(get "$1")" == https://* ]] && ok "$1 uses HTTPS" || err "$1 must start with https:// in production"
  fi
}
min_len() { # name, length
  if is_set "$1" && ((${#ENVV[$1]} < $2)); then err "$1 must be at least $2 characters (generate with scripts/ops/generate-secrets.sh)"; fi
}
not_dev_default() { # name
  if is_set "$1" && [[ "$(get "$1")" == *development-only* || "$(get "$1")" == *changeme* ]]; then
    err "$1 still has a development placeholder value; replace it"
  fi
}

echo "AURA AI production preflight for $ENV_FILE"

# --- environment / deployment model ---
env_name="$(get AURA_ENVIRONMENT)"
if [[ -n "$env_name" && "$env_name" != "production" ]]; then
  warn "AURA_ENVIRONMENT=$env_name in the file; docker-compose.prod.yml forces production for the API, but remove the override"
fi
model="$(get AURA_DEPLOYMENT_MODEL)"; model="${model:-self_hosted}"
case "$model" in
  cloud_saas | self_hosted | private_enterprise) ok "AURA_DEPLOYMENT_MODEL=$model" ;;
  *) err "AURA_DEPLOYMENT_MODEL must be cloud_saas, self_hosted or private_enterprise (got '$model')" ;;
esac

# --- database credentials ---
for v in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD; do
  require "$v" "set a strong unique password"
  not_dev_default "$v"
  min_len "$v" 24
done
if is_set POSTGRES_PASSWORD && [[ "$(get POSTGRES_PASSWORD)" == "$(get POSTGRES_APP_PASSWORD)" ]]; then
  err "POSTGRES_PASSWORD (owner/migration role) and POSTGRES_APP_PASSWORD (runtime role) must differ"
fi
if is_set AURA_DATABASE_URL && [[ "$(get AURA_DATABASE_URL)" == *development-only* ]]; then
  err "AURA_DATABASE_URL contains a development password; remove it to use the compose default or set a real one"
fi
if is_set AURA_MIGRATION_DATABASE_URL; then
  warn "AURA_MIGRATION_DATABASE_URL is set in .env; the compose migrate service builds its own URL and the runtime services must never receive the owner URL"
fi
if is_set POSTGRES_USER && is_set POSTGRES_APP_USER && [[ "$(get POSTGRES_USER)" == "$(get POSTGRES_APP_USER)" ]]; then
  err "POSTGRES_USER and POSTGRES_APP_USER must be different roles (the runtime role must not own tables; RLS depends on it)"
fi

# --- ingress ---
require AURA_DOMAIN "public host name served by Caddy, e.g. app.example.com"
if is_set AURA_DOMAIN && [[ "$(get AURA_DOMAIN)" == *://* || "$(get AURA_DOMAIN)" == */* ]]; then
  err "AURA_DOMAIN must be a bare host name without scheme or path"
fi
require AURA_PUBLIC_BASE_URL "absolute HTTPS base for confirm/unsubscribe/short links"
require_https AURA_PUBLIC_BASE_URL
if is_set AURA_PUBLIC_API_URL; then require_https AURA_PUBLIC_API_URL; else warn "AURA_PUBLIC_API_URL unset (defaults to localhost; needed for publishing OAuth redirects)"; fi
if is_set AURA_CONSOLE_URL; then require_https AURA_CONSOLE_URL; else warn "AURA_CONSOLE_URL unset (defaults to localhost; needed for post-connect redirects)"; fi

# --- CORS: pydantic parses list settings as JSON ---
cors="$(get AURA_CORS_ORIGINS)"
if [[ -z "$cors" ]]; then
  err "AURA_CORS_ORIGINS is required: JSON list of https origins, e.g. [\"https://app.example.com\"]"
elif [[ "$cors" != \[* ]]; then
  err "AURA_CORS_ORIGINS must be a JSON list (e.g. [\"https://app.example.com\"]), not a comma-separated string"
else
  if [[ "$cors" == *http://* ]]; then err "AURA_CORS_ORIGINS contains a plain http:// origin; use https origins in production"; fi
  if [[ "$cors" == *'"*"'* ]]; then err "AURA_CORS_ORIGINS must not contain a wildcard"; fi
  if [[ "$cors" == *localhost* || "$cors" == *127.0.0.1* ]]; then err "AURA_CORS_ORIGINS contains a localhost origin"; fi
  ok "AURA_CORS_ORIGINS looks like a JSON list"
fi

# --- secret store (ADR-014) ---
require AURA_SECRETS_MASTER_KEYS "JSON map key_id -> base64 32-byte key (scripts/ops/generate-secrets.sh)"
require AURA_SECRETS_ACTIVE_KEY_ID "id of the key in AURA_SECRETS_MASTER_KEYS used for new secrets"
if is_set AURA_SECRETS_MASTER_KEYS; then
  if command -v python3 >/dev/null 2>&1; then
    result="$(AURA_CHECK_KEYS="$(get AURA_SECRETS_MASTER_KEYS)" AURA_CHECK_ACTIVE="$(get AURA_SECRETS_ACTIVE_KEY_ID)" python3 - <<'PY'
import base64, json, os
try:
    keys = json.loads(os.environ["AURA_CHECK_KEYS"])
    assert isinstance(keys, dict) and keys
    for key_id, value in keys.items():
        if len(base64.b64decode(value, validate=True)) != 32:
            raise ValueError(f"key '{key_id}' is not 32 bytes")
except Exception as exc:  # noqa: BLE001
    print(f"invalid: {exc.__class__.__name__}")
else:
    active = os.environ.get("AURA_CHECK_ACTIVE", "")
    print("ok" if not active or active in keys else "active-missing")
PY
)"
    case "$result" in
      ok) ok "AURA_SECRETS_MASTER_KEYS parses and every key is 32 bytes" ;;
      active-missing) err "AURA_SECRETS_ACTIVE_KEY_ID is not a key id in AURA_SECRETS_MASTER_KEYS" ;;
      *) err "AURA_SECRETS_MASTER_KEYS must be JSON {\"k1\":\"<base64 of 32 random bytes>\"} ($result)" ;;
    esac
  else
    warn "python3 not found; cannot validate AURA_SECRETS_MASTER_KEYS format"
  fi
fi

# --- email, metrics ---
require AURA_EMAIL_SECRET_KEY "32+ random characters (derives SMTP-secret and hash keys)"
min_len AURA_EMAIL_SECRET_KEY 32
require AURA_METRICS_BEARER_TOKEN "bearer token Prometheus presents to /metrics (32+ characters)"
min_len AURA_METRICS_BEARER_TOKEN 32
if is_set AURA_METRICS_ENABLED && ! is_true AURA_METRICS_ENABLED; then warn "AURA_METRICS_ENABLED is false: monitoring will have no data"; fi

# --- identity ---
if is_true AURA_OIDC_ENABLED; then
  require AURA_OIDC_ISSUER_URL "OIDC issuer (HTTPS in production)"
  require AURA_OIDC_JWKS_URL "OIDC JWKS endpoint (HTTPS in production)"
  require AURA_OIDC_AUDIENCE "API audience"
  require_https AURA_OIDC_ISSUER_URL
  require_https AURA_OIDC_JWKS_URL
  alg="$(get AURA_OIDC_ALGORITHMS)"
  if [[ -n "$alg" && "$alg" != '["RS256"]' ]]; then err "AURA_OIDC_ALGORITHMS must be [\"RS256\"] (only supported algorithm)"; fi
elif is_set KEYCLOAK_CLIENT_SECRET; then
  ok "identity comes from docker-compose.selfhost.yml (Keycloak); OIDC settings are derived from AURA_DOMAIN"
  min_len KEYCLOAK_CLIENT_SECRET 32
  min_len KEYCLOAK_ADMIN_PASSWORD 24
  min_len KEYCLOAK_DB_PASSWORD 24
else
  warn "AURA_OIDC_ENABLED is not true: no authenticated users can use the API in production; set up an OIDC provider"
fi
browser_any=0
for v in AURA_BROWSER_OIDC_CLIENT_ID AURA_BROWSER_OIDC_CLIENT_SECRET AURA_BROWSER_OIDC_AUTHORIZE_URL AURA_BROWSER_OIDC_TOKEN_URL AURA_BROWSER_OIDC_REDIRECT_URI AURA_BROWSER_POST_LOGIN_URL; do
  is_set "$v" && browser_any=1
done
if ((browser_any)); then
  is_true AURA_OIDC_ENABLED || err "browser OIDC requires AURA_OIDC_ENABLED=true"
  for v in AURA_BROWSER_OIDC_CLIENT_ID AURA_BROWSER_OIDC_CLIENT_SECRET AURA_BROWSER_OIDC_AUTHORIZE_URL AURA_BROWSER_OIDC_TOKEN_URL AURA_BROWSER_OIDC_REDIRECT_URI AURA_BROWSER_POST_LOGIN_URL; do
    is_set "$v" || err "$v is required when any browser OIDC setting is present (all six must be set)"
  done
  for v in AURA_BROWSER_OIDC_AUTHORIZE_URL AURA_BROWSER_OIDC_TOKEN_URL AURA_BROWSER_OIDC_REDIRECT_URI AURA_BROWSER_POST_LOGIN_URL; do
    require_https "$v"
  done
  if [[ "$(get AURA_BROWSER_OIDC_REDIRECT_URI)" == *'#'* ]]; then err "AURA_BROWSER_OIDC_REDIRECT_URI must not contain a fragment"; fi
fi
if is_set AURA_BROWSER_SESSION_COOKIE_SECURE && ! is_true AURA_BROWSER_SESSION_COOKIE_SECURE; then
  err "AURA_BROWSER_SESSION_COOKIE_SECURE=false is rejected in production"
fi

# --- registration / bootstrap ---
if is_true AURA_BOOTSTRAP_ALLOWED; then warn "AURA_BOOTSTRAP_ALLOWED=true: set it only for the first-owner step, then set it back to false"; fi
if is_true AURA_PUBLIC_REGISTRATION_ENABLED; then warn "AURA_PUBLIC_REGISTRATION_ENABLED=true: anyone who can authenticate can create an organization"; fi

# --- storage / scanning (mandatory for cloud_saas) ---
storage="$(get AURA_STORAGE_BACKEND)"; storage="${storage:-local}"
scanner="$(get AURA_MALWARE_SCANNER)"; scanner="${scanner:-disabled}"
if [[ "$storage" == "s3" ]]; then
  require AURA_S3_BUCKET "bucket name"
  require AURA_S3_ACCESS_KEY_ID "S3 access key id"
  require AURA_S3_SECRET_ACCESS_KEY "S3 secret access key"
  if is_set AURA_S3_ENDPOINT_URL && [[ "$(get AURA_S3_ENDPOINT_URL)" == http://* ]]; then
    warn "AURA_S3_ENDPOINT_URL is plain http; acceptable only for an internal SeaweedFS service"
  fi
elif [[ "$storage" != "local" ]]; then
  err "AURA_STORAGE_BACKEND must be local or s3"
fi
if [[ "$scanner" != "disabled" && "$scanner" != "clamav" ]]; then err "AURA_MALWARE_SCANNER must be disabled or clamav"; fi
if [[ "$model" == "cloud_saas" ]]; then
  [[ "$storage" == "s3" ]] || err "cloud_saas requires AURA_STORAGE_BACKEND=s3 (tenant-scoped object storage)"
  [[ "$scanner" == "clamav" ]] || err "cloud_saas requires AURA_MALWARE_SCANNER=clamav (and the compose 'scanner' profile)"
  is_true AURA_PLATFORM_ADMIN_ENABLED || warn "cloud_saas normally enables AURA_PLATFORM_ADMIN_ENABLED=true"
else
  [[ "$scanner" == "clamav" ]] || warn "malware scanning is disabled; uploads are not scanned"
  [[ "$storage" == "s3" ]] || warn "local object storage: back up the object-data volume (infrastructure/backup/objects_backup.sh)"
fi
if [[ "$scanner" == "clamav" ]]; then warn "ClamAV selected: start with --profile scanner and allow ~3 GB RAM"; fi

# --- billing ---
if is_true AURA_BILLING_ENABLED; then
  [[ "$model" == "cloud_saas" ]] || warn "AURA_BILLING_ENABLED is only active for cloud_saas"
  provider="$(get AURA_BILLING_PROVIDER)"; provider="${provider:-stripe}"
  if [[ "$provider" == "stripe" ]]; then
    require AURA_STRIPE_SECRET_KEY "Stripe secret key"
    require AURA_STRIPE_WEBHOOK_SECRET "Stripe webhook signing secret"
  elif [[ "$provider" == "paddle" ]]; then
    require AURA_PADDLE_API_KEY "Paddle API key"
    require AURA_PADDLE_WEBHOOK_SECRET "Paddle webhook secret"
  else
    err "AURA_BILLING_PROVIDER must be stripe or paddle"
  fi
  require AURA_BILLING_RETURN_URL "HTTPS return URL after checkout/portal"
  require_https AURA_BILLING_RETURN_URL
fi

# --- optional search profile ---
if [[ "$(get AURA_RESEARCH_SEARCH_PROVIDER)" == "searxng" ]]; then
  require SEARXNG_SECRET "needed by the compose 'search' profile"
  require AURA_RESEARCH_SEARXNG_URL "e.g. http://searxng:8080"
fi

# --- monitoring profile ---
if is_set GRAFANA_ADMIN_PASSWORD; then min_len GRAFANA_ADMIN_PASSWORD 16; fi

# --- file hygiene ---
if command -v stat >/dev/null 2>&1; then
  mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo "")"
  if [[ -n "$mode" && "$mode" != "600" && "$mode" != "400" ]]; then
    warn "$ENV_FILE has mode $mode; run: chmod 600 $ENV_FILE"
  fi
fi

echo
if ((errors > 0)); then
  echo "Preflight FAILED: $errors error(s), $warnings warning(s)." >&2
  exit 1
fi
echo "Preflight passed with $warnings warning(s)."
