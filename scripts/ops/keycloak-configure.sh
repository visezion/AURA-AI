#!/usr/bin/env bash
# Idempotent Keycloak configuration for the self-hosted stack, applied with kcadm inside the
# Keycloak container (infrastructure/keycloak/kcadm-configure.sh is streamed on stdin).
#
#   scripts/ops/keycloak-configure.sh all            two-factor + social login (deploy runs this)
#   scripts/ops/keycloak-configure.sh mfa            OTP policy, browser flow, MFA role
#   scripts/ops/keycloak-configure.sh social         create/update/delete Google, Microsoft, GitHub
#   scripts/ops/keycloak-configure.sh reset-password <email>   temporary password, printed once
#   scripts/ops/keycloak-configure.sh reset-mfa <email>        delete the user's OTP credentials
#
# Settings are read from the environment first, then from .env (never sourced, never printed):
#   AURA_MFA_ROLE                         realm role that must use a second factor
#                                         (default default-roles-aura = everyone; or aura-mfa-required)
#   AURA_SOCIAL_{GOOGLE,MICROSOFT,GITHUB}_CLIENT_ID / _CLIENT_SECRET
#                                         both set = provider enabled; both empty = provider removed
# Secrets reach the container via `exec -e NAME` with the value exported in this shell, so they
# never appear on a command line.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
ENV_FILE="${ENV_FILE:-.env}"
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml --env-file "$ENV_FILE")
KC_SCRIPT="infrastructure/keycloak/kcadm-configure.sh"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
env_get() { # key -> value from the environment, else .env (quotes stripped)
  if [[ -n "${!1:-}" ]]; then printf '%s' "${!1}"; return 0; fi
  [[ -f "$ENV_FILE" ]] || return 0
  local line
  line="$(grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ ]] || [[ "$line" =~ ^\'(.*)\'$ ]]; then line="${BASH_REMATCH[1]}"; fi
  printf '%s' "$line"
}

[[ -f "$ENV_FILE" ]] || die "$ENV_FILE not found; run this from the install directory"
[[ -f "$KC_SCRIPT" ]] || die "$KC_SCRIPT not found"

# kc_run <command> : executes the in-container script. Exported variables listed in EXPORTS are
# forwarded by name only.
EXPORTS=(AURA_MFA_ROLE AURA_PUBLIC_URL
  AURA_SOCIAL_GOOGLE_CLIENT_ID AURA_SOCIAL_GOOGLE_CLIENT_SECRET
  AURA_SOCIAL_MICROSOFT_CLIENT_ID AURA_SOCIAL_MICROSOFT_CLIENT_SECRET
  AURA_SOCIAL_GITHUB_CLIENT_ID AURA_SOCIAL_GITHUB_CLIENT_SECRET
  KC_USER KC_NEW_PASS)
# Variables only forwarded when set (unset ones are skipped so nothing becomes an empty string).
kc_run() {
  local name flags=()
  # Forward only variables that are exported here, by name (value taken from this environment).
  for name in "${EXPORTS[@]}"; do
    if [[ -n "${!name+x}" ]]; then flags+=(-e "$name"); fi
  done
  "${COMPOSE[@]}" exec -T "${flags[@]}" keycloak bash -s -- "$@" <"$KC_SCRIPT"
}

load_settings() {
  local name value
  for name in AURA_MFA_ROLE AURA_SOCIAL_GOOGLE_CLIENT_ID AURA_SOCIAL_GOOGLE_CLIENT_SECRET \
    AURA_SOCIAL_MICROSOFT_CLIENT_ID AURA_SOCIAL_MICROSOFT_CLIENT_SECRET \
    AURA_SOCIAL_GITHUB_CLIENT_ID AURA_SOCIAL_GITHUB_CLIENT_SECRET; do
    value="$(env_get "$name")"
    export "$name=$value"
  done
  : "${AURA_MFA_ROLE:=default-roles-aura}"
  export AURA_MFA_ROLE
  export AURA_PUBLIC_URL="https://$(env_get AURA_DOMAIN)"
}

cmd="${1:-all}"
case "$cmd" in
  all) load_settings; kc_run mfa; kc_run social ;;
  mfa) load_settings; kc_run mfa ;;
  social) load_settings; kc_run social ;;
  reset-password)
    email="${2:-}"; [[ -n "$email" ]] || die "usage: $0 reset-password <email>"
    export KC_USER="$email"
    KC_NEW_PASS="$(openssl rand -base64 36 | tr -d '\n=+/' | cut -c1-20)"
    export KC_NEW_PASS
    result="$(kc_run reset-password | tail -n 1)" || result="FAILED"
    case "$result" in
      RESET)
        printf 'Temporary password for %s (shown once, must be changed at next sign-in):\n%s\n' "$email" "$KC_NEW_PASS" ;;
      NOUSER) die "no Keycloak user '$email' in realm aura" ;;
      *) die "could not reset the password" ;;
    esac ;;
  reset-mfa)
    email="${2:-}"; [[ -n "$email" ]] || die "usage: $0 reset-mfa <email>"
    export KC_USER="$email"
    result="$(kc_run reset-mfa | tail -n 1)" || result="FAILED"
    case "$result" in
      RESET) echo "OTP credentials removed for $email; they can enrol a new device at next sign-in." ;;
      NOUSER) die "no Keycloak user '$email' in realm aura" ;;
      *) die "could not reset two-factor" ;;
    esac ;;
  *) die "usage: $0 all|mfa|social|reset-password <email>|reset-mfa <email>" ;;
esac
