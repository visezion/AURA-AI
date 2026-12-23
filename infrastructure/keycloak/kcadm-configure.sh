#!/usr/bin/env bash
# Runs INSIDE the Keycloak container (streamed on stdin by scripts/ops/keycloak-configure.sh):
#   docker compose ... exec -T -e VAR ... keycloak bash -s -- <command> [arg] < kcadm-configure.sh
# Commands: mfa | social | reset-password | reset-mfa | user-exists
# Every command is idempotent. Secrets arrive only through the container environment and are
# written to a 0600 temporary file (never a command-line argument).
set -euo pipefail

REALM=aura
K=/opt/keycloak/bin/kcadm.sh
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
umask 077

kc() { "$K" "$@"; }
login() {
  kc config credentials --server http://localhost:8080/auth --realm master \
    --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null
}
json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

# ---------------------------------------------------------------- two-factor
# Columns of "executions" are fixed by --fields: id,providerId,displayName,requirement.
exec_row() { # flow-alias needle -> "id,providerId,displayName,requirement" of the first match
  # Pure bash: the Keycloak image ships no awk.
  local line id provider display rest
  while IFS= read -r line; do
    IFS=, read -r id provider display rest <<<"$line"
    if [[ "$provider" == "$2" || "$display" == "$2" ]]; then
      printf '%s\n' "$line"
      return 0
    fi
  done < <(kc get "authentication/flows/$1/executions" -r "$REALM" \
    --fields id,providerId,displayName,requirement --format csv --noquotes)
}
flow_exists() {
  kc get authentication/flows -r "$REALM" --fields alias --format csv --noquotes | grep -qx "$1"
}
ensure_flow() { # alias
  flow_exists "$1" || kc create authentication/flows -r "$REALM" \
    -s "alias=$1" -s providerId=basic-flow -s topLevel=true -s builtIn=false >/dev/null
}
ensure_subflow() { # parent alias
  [[ -n "$(exec_row "$1" "$2")" ]] || kc create "authentication/flows/$1/executions/flow" -r "$REALM" \
    -s "alias=$2" -s type=basic-flow >/dev/null
}
ensure_execution() { # flow provider
  [[ -n "$(exec_row "$1" "$2")" ]] || kc create "authentication/flows/$1/executions/execution" -r "$REALM" \
    -s "provider=$2" >/dev/null
}
set_requirement() { # flow needle requirement
  local row id current
  row="$(exec_row "$1" "$2")"
  [[ -n "$row" ]] || { echo "execution $2 missing in flow $1" >&2; return 1; }
  id="${row%%,*}"
  current="${row##*,}"
  [[ "$current" == "$3" ]] || kc update "authentication/flows/$1/executions" -r "$REALM" \
    -b "{\"id\":\"$id\",\"requirement\":\"$3\"}" >/dev/null
}

configure_mfa() {
  local role="${AURA_MFA_ROLE:-default-roles-aura}"
  # Authenticator-app compatible OTP policy and WebAuthn relying party.
  kc update "realms/$REALM" -s otpPolicyType=totp -s otpPolicyAlgorithm=HmacSHA1 -s otpPolicyDigits=6 \
    -s otpPolicyPeriod=30 -s otpPolicyLookAheadWindow=1 -s webAuthnPolicyRpEntityName="AURA AI" >/dev/null
  # The role used when two-factor is limited to selected users (harmless when unused).
  kc get "roles/aura-mfa-required" -r "$REALM" >/dev/null 2>&1 || \
    kc create roles -r "$REALM" -s name=aura-mfa-required \
      -s 'description=Users holding this role must complete a second factor at sign-in.' >/dev/null
  for action in webauthn-register webauthn-register-passwordless; do
    kc update "authentication/required-actions/$action" -r "$REALM" -s enabled=true >/dev/null 2>&1 || true
  done

  # Browser flow: cookie | (password, then conditional second factor). The realm import already
  # defines it on fresh installs; this builds it on realms imported before two-factor existed.
  ensure_flow aura-browser
  ensure_execution aura-browser auth-cookie
  ensure_subflow aura-browser aura-browser-forms
  set_requirement aura-browser auth-cookie ALTERNATIVE
  set_requirement aura-browser aura-browser-forms ALTERNATIVE
  ensure_execution aura-browser-forms auth-username-password-form
  ensure_subflow aura-browser-forms aura-browser-2fa
  set_requirement aura-browser-forms auth-username-password-form REQUIRED
  set_requirement aura-browser-forms aura-browser-2fa CONDITIONAL
  ensure_execution aura-browser-2fa conditional-user-role
  ensure_subflow aura-browser-2fa aura-browser-2fa-methods
  set_requirement aura-browser-2fa conditional-user-role REQUIRED
  set_requirement aura-browser-2fa aura-browser-2fa-methods REQUIRED
  ensure_execution aura-browser-2fa-methods auth-otp-form
  ensure_execution aura-browser-2fa-methods webauthn-authenticator
  # OTP is REQUIRED: with OTP and WebAuthn both ALTERNATIVE, a user who has enrolled neither
  # cannot complete the subflow and Keycloak 26.8 reports "Invalid username or password"
  # (verified on the deployed stack). REQUIRED makes Keycloak run CONFIGURE_TOTP instead.
  set_requirement aura-browser-2fa-methods auth-otp-form REQUIRED
  set_requirement aura-browser-2fa-methods webauthn-authenticator DISABLED

  # Condition: which role triggers the second factor.
  local cond_id cfg_id
  cond_id="$(exec_row aura-browser-2fa conditional-user-role)"
  cond_id="${cond_id%%,*}"
  cfg_id="$(kc get "authentication/executions/$cond_id" -r "$REALM" --fields authenticationConfig \
    --format csv --noquotes || true)"
  printf '{"alias":"aura-mfa-role-condition","config":{"condUserRole":"%s","negate":"false"}}' \
    "$(json_escape "$role")" >"$TMP/cond.json"
  if [[ -n "$cfg_id" ]]; then
    kc update "authentication/config/$cfg_id" -r "$REALM" -f "$TMP/cond.json" >/dev/null
  else
    kc create "authentication/executions/$cond_id/config" -r "$REALM" -f "$TMP/cond.json" >/dev/null
  fi
  kc update "realms/$REALM" -s browserFlow=aura-browser >/dev/null
  echo "two-factor: required for holders of realm role '$role' (TOTP or security key / passkey)"
}

# ---------------------------------------------------------------- social login
sync_idp() { # alias providerId id-var secret-var
  local alias="$1" provider="$2" id="${!3:-}" secret="${!4:-}"
  local exists=0
  kc get "identity-provider/instances/$alias" -r "$REALM" >/dev/null 2>&1 && exists=1
  if [[ -n "$id" && -n "$secret" ]]; then
    # "first broker login" never auto-links to an existing account: the person must prove
    # ownership (password re-authentication or e-mail verification). trustEmail=false means a
    # provider-asserted e-mail is not treated as verified by Keycloak.
    printf '{"alias":"%s","providerId":"%s","enabled":true,"trustEmail":false,"storeToken":false,"addReadTokenRoleOnCreate":false,"firstBrokerLoginFlowAlias":"first broker login","config":{"clientId":"%s","clientSecret":"%s","syncMode":"IMPORT","defaultScope":"openid email profile"}}' \
      "$alias" "$provider" "$(json_escape "$id")" "$(json_escape "$secret")" >"$TMP/idp.json"
    if ((exists)); then
      kc update "identity-provider/instances/$alias" -r "$REALM" -f "$TMP/idp.json" >/dev/null
      echo "social: $alias updated"
    else
      kc create identity-provider/instances -r "$REALM" -f "$TMP/idp.json" >/dev/null
      echo "social: $alias created"
    fi
    echo "        redirect URI to register with the provider: ${AURA_PUBLIC_URL:-https://HOST}/auth/realms/$REALM/broker/$alias/endpoint"
  elif ((exists)); then
    kc delete "identity-provider/instances/$alias" -r "$REALM" >/dev/null
    echo "social: $alias removed (no credentials configured)"
  else
    echo "social: $alias not configured"
  fi
}
configure_social() {
  sync_idp google google AURA_SOCIAL_GOOGLE_CLIENT_ID AURA_SOCIAL_GOOGLE_CLIENT_SECRET
  sync_idp microsoft microsoft AURA_SOCIAL_MICROSOFT_CLIENT_ID AURA_SOCIAL_MICROSOFT_CLIENT_SECRET
  sync_idp github github AURA_SOCIAL_GITHUB_CLIENT_ID AURA_SOCIAL_GITHUB_CLIENT_SECRET
}

# ---------------------------------------------------------------- user operations
user_id() { # email -> id or empty
  kc get users -r "$REALM" -q exact=true -q "username=$1" --fields id --format csv --noquotes
}
reset_password() { # KC_USER (email), KC_NEW_PASS from the environment
  [[ -n "${KC_USER:-}" && -n "${KC_NEW_PASS:-}" ]] || { echo "missing KC_USER or KC_NEW_PASS" >&2; exit 2; }
  [[ -n "$(user_id "$KC_USER")" ]] || { echo "NOUSER"; exit 3; }
  kc set-password -r "$REALM" --username "$KC_USER" --new-password "$KC_NEW_PASS" --temporary
  echo "RESET"
}
reset_mfa() { # delete OTP credentials so the user can enrol a new device at next sign-in
  local id cred
  id="$(user_id "${KC_USER:-}")"
  [[ -n "$id" ]] || { echo "NOUSER"; exit 3; }
  while IFS=, read -r cred type; do
    [[ "$type" == "otp" ]] && kc delete "users/$id/credentials/$cred" -r "$REALM" >/dev/null
  done < <(kc get "users/$id/credentials" -r "$REALM" --fields id,type --format csv --noquotes)
  echo "RESET"
}

login
case "${1:-}" in
  mfa) configure_mfa ;;
  social) configure_social ;;
  reset-password) reset_password ;;
  reset-mfa) reset_mfa ;;
  user-exists) [[ -n "$(user_id "${KC_USER:-}")" ]] && echo YES || echo NO ;;
  *) echo "usage: kcadm-configure.sh mfa|social|reset-password|reset-mfa|user-exists" >&2; exit 2 ;;
esac
