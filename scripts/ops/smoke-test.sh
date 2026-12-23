#!/usr/bin/env bash
# Post-deployment smoke test through the public entry point.
# Usage: scripts/ops/smoke-test.sh https://app.example.com
#        AURA_SMOKE_CACERT=./aura-caddy-root-ca.crt scripts/ops/smoke-test.sh https://192.0.2.10   (local CA)
#        AURA_SMOKE_INSECURE=1 scripts/ops/smoke-test.sh https://localhost   (skip verification; last resort)
set -euo pipefail

BASE="${1:-}"
if [[ -z "$BASE" ]]; then
  echo "Usage: $0 <base-url>" >&2
  exit 2
fi
BASE="${BASE%/}"
TLS=()
[[ -n "${AURA_SMOKE_CACERT:-}" ]] && TLS+=(--cacert "$AURA_SMOKE_CACERT")
[[ "${AURA_SMOKE_INSECURE:-0}" == "1" ]] && TLS+=(--insecure)
CURL=(curl --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 15 "${TLS[@]}")

failures=0
check() { # name, expected status regex, path
  local name="$1" expect="$2" path="$3" code
  code="$("${CURL[@]}" "$BASE$path" || true)"
  [[ "$code" =~ ^[0-9]{3}$ ]] || code="000"
  if [[ "$code" =~ ^($expect)$ ]]; then
    printf 'PASS  %-34s %s (%s)\n' "$name" "$path" "$code"
  else
    printf 'FAIL  %-34s %s -> %s (expected %s)\n' "$name" "$path" "$code" "$expect" >&2
    failures=$((failures + 1))
  fi
}

check "API liveness" 200 /api/v1/health/live
check "API readiness (db + valkey)" 200 /api/v1/health/ready
check "Console (SPA index)" 200 /
check "SPA deep link falls back to index" 200 /some/client/route
check "Public plans" 200 /api/v1/plans
check "Authenticated API denies anonymous" '401|403|405' /api/v1/organizations
check "OpenAPI schema not exposed" '404' /openapi.json
check "Swagger UI not exposed" '404' /docs
check "Metrics not exposed publicly" '404' /metrics

# The console must carry security headers.
headers="$(curl --silent --show-error --head --max-time 15 "${TLS[@]}" "$BASE/" || true)"
for h in strict-transport-security content-security-policy x-content-type-options; do
  if grep -qi "^$h:" <<<"$headers"; then
    printf 'PASS  %-34s header %s\n' "Security headers" "$h"
  else
    printf 'FAIL  %-34s missing header %s\n' "Security headers" "$h" >&2
    failures=$((failures + 1))
  fi
done

if ((failures > 0)); then
  echo "Smoke test FAILED ($failures check(s))." >&2
  exit 1
fi
echo "Smoke test passed."
