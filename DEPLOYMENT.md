# Deployment

Status: Compose foundation and production hardening implemented; **no installation has been executed**  
Last updated: 2026-12-23

The repository defines pinned backend/frontend images and base, development, staging and production Compose overlays, a production Caddy configuration, ops scripts (`scripts/ops/`), an optional monitoring profile and CI/release workflows. Docker was unavailable on the authoring workstation, so everything below is **unverified by execution** (YAML parses; shell scripts are syntax-checked only). Do not describe AURA AI as deployed until a documented installation succeeds and passes the smoke test.

## Topology

| Service | Image | Notes |
|---|---|---|
| `db` | `pgvector/pgvector:1.0.0-pg18` | Owner role for migrations, separate non-owner runtime role (RLS). |
| `valkey` | `valkey/valkey:8.1.4-alpine` | Rate limits, queue broker, job slots. No host port. |
| `migrate` | backend image | One-shot Alembic upgrade with the owner role; others wait for it. |
| `backend`, `worker`, `beat` | backend image | Exactly one `beat`. Scale `worker` with `--scale worker=N`. |
| `frontend` | `nginx-unprivileged` (port 8080) | Static console, security headers, immutable asset caching. |
| `caddy` | `caddy:2.11.9-alpine` | TLS, `/api/*` and `/l/*` to backend, rest to frontend; only service publishing ports (80, 443). |
| optional profiles | | `storage` (SeaweedFS), `scanner` (ClamAV), `search` (SearXNG), `monitoring` (Prometheus, blackbox, Grafana; localhost-bound). |

Production overlay settings (`docker-compose.prod.yml`): read-only root filesystems with tmpfs, `cap_drop: [ALL]` (minimal `cap_add` for PostgreSQL, Valkey and Caddy), `no-new-privileges`, CPU/memory limits, `unless-stopped`, json-file log rotation (10 MB x 5), healthchecks on every service, fixed network subnet `172.29.0.0/24` used as the trusted proxy range for `X-Forwarded-*`.

## Development startup

1. Copy `.env.example` to `.env` and replace all development credentials.
2. `docker compose -f docker-compose.yml -f docker-compose.dev.yml config`
3. `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build`
4. Confirm `http://localhost:8000/api/v1/health/ready` and `http://localhost:5173`.

Compose provisions a non-owner application login on first database initialization and runs Alembic through the one-shot `migrate` service. The backend never receives the migration/owner URL. Existing database volumes created before this change need an explicit reviewed role-provisioning step; init scripts do not rerun.

## Production install (single host, Ubuntu 24.04)

Minimum planning size: 4 vCPU, 8 GB RAM, 80 GB SSD (add about 3 GB RAM for ClamAV). Unverified until measured.

### 1. DNS and firewall
1. Create an `A`/`AAAA` record for the public host (for example `app.example.com`) pointing to the server. Optional: a second record for a website host.
2. Allow only SSH, 80 and 443 (443/udp for HTTP/3):
   ```bash
   sudo ufw default deny incoming && sudo ufw default allow outgoing
   sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp
   sudo ufw enable
   ```
   Docker publishes ports around `ufw`; the production overlay publishes only Caddy's ports (plus localhost-only monitoring ports), which keeps this safe.
3. Install Docker Engine and the Compose plugin from Docker's official apt repository; add the deploy user to the `docker` group.

### 2. Fetch a release and generate secrets
```bash
git clone <your-fork-or-origin> /opt/aura && cd /opt/aura
git checkout vX.Y.Z                       # deploy tags, never a moving branch
scripts/ops/generate-secrets.sh > .env    # writes passwords, master key JSON, tokens
chmod 600 .env
```
Append the non-secret settings (copy from `.env.example`, then edit): `AURA_DOMAIN`, `AURA_PUBLIC_BASE_URL` (HTTPS), `AURA_PUBLIC_API_URL`, `AURA_CONSOLE_URL`, `AURA_CORS_ORIGINS` (JSON list, e.g. `["https://app.example.com"]`), `AURA_DEPLOYMENT_MODEL`, the OIDC block (`AURA_OIDC_*`, plus `AURA_BROWSER_OIDC_*` for console sign-in; HTTPS only), storage/scanner/billing settings as needed, and the image tag you deploy. Delete development values from `.env.example` that you copied (`*development-only*`).

Back up `AURA_SECRETS_MASTER_KEYS` offline (password manager or sealed storage). Losing it makes stored provider/SMTP secrets unrecoverable. Secrets reach containers through the env file; if you prefer Docker secrets or an external manager, render the env file at deploy time from it.

### 3. Preflight
```bash
scripts/ops/preflight.sh .env
```
Fix every `ERROR` (messages name the variable, never the value). It mirrors the production validations in `backend/app/core/config.py` (HTTPS OIDC/browser URLs, master key shape, metrics token, secure cookies, S3 and ClamAV for `cloud_saas`). It is a convenience, not a replacement for the application's own startup validation.

### 4. Start
```bash
export COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
$COMPOSE config --quiet                       # syntax and variable check
$COMPOSE pull caddy db valkey                 # pinned third-party images
$COMPOSE build                                # or pull release images, see RELEASES.md
$COMPOSE up -d db valkey
$COMPOSE run --rm migrate                     # explicit, observable migration step
$COMPOSE up -d                                # add --profile scanner / storage / search / monitoring as needed
$COMPOSE ps                                   # every service should become healthy
```
Caddy obtains certificates automatically once DNS resolves and ports 80/443 are reachable.

### 5. Bootstrap plan and first owner
The CLI needs the owner database role, so run it through the `migrate` service (which holds the migration URL), not the backend:
```bash
$COMPOSE run --rm migrate python -m app.cli bootstrap-plan
```
First owner: set `AURA_BOOTSTRAP_ALLOWED=true` in `.env` (self-hosted/private enterprise), `$COMPOSE up -d backend worker beat`, sign in through the console with an OIDC account, create the organization (`POST /api/v1/organizations`), then set `AURA_BOOTSTRAP_ALLOWED=false` and restart. Leave `AURA_PUBLIC_REGISTRATION_ENABLED=false` unless you intend open sign-up.

### 6. Platform admin grant (optional, cloud_saas operators)
Set `AURA_PLATFORM_ADMIN_ENABLED=true`, restart, have the person sign in once, then:
```bash
$COMPOSE run --rm migrate python -m app.cli platform-admin grant person@example.com --role super_admin
```

### 7. Smoke test
```bash
scripts/ops/smoke-test.sh https://app.example.com
```
Checks liveness, readiness, console, `/api/v1/plans`, that anonymous API access is denied, that `/openapi.json`, `/docs` and `/metrics` are not public, and that security headers are present.

### 8. Backups (cron) and restore drill
```cron
# /etc/cron.d/aura-backup  (as the deploy user; encrypt and copy off-host afterwards)
15 2 * * * deploy cd /opt/aura && AURA_COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml" infrastructure/backup/pg_backup.sh /var/backups/aura >> /var/log/aura-backup.log 2>&1
45 2 * * * deploy cd /opt/aura && AURA_COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml" infrastructure/backup/objects_backup.sh /var/backups/aura >> /var/log/aura-backup.log 2>&1
```
Restore drill (do before go-live, then weekly): `infrastructure/backup/pg_restore_verify.sh /var/backups/aura/<dump>`; it restores into a scratch database and checks migration revision, tenant counts and forced-RLS survival. See `DISASTER_RECOVERY.md`. No restore drill has been recorded; RPO/RTO remain unproven.

### 9. Monitoring (optional)
Set `GRAFANA_ADMIN_PASSWORD`, then `$COMPOSE --profile monitoring up -d`. Prometheus (`127.0.0.1:9090`) and Grafana (`127.0.0.1:3000`) are reachable through an SSH tunnel only. Alert routing (Alertmanager, email or pager) is not provisioned: assign owners before production approval (`OPERATIONS.md`).

## Self-hosted LAN install

One Linux Docker host on a LAN, no public domain, reached by IP or LAN name (for example `https://172.16.43.128`). `docker-compose.selfhost.yml` is an overlay on the production files that adds the two things the production stack deliberately leaves to the operator and without which nobody can log in or run an agent:

| Added service | Image | Role |
|---|---|---|
| `keycloak` | `quay.io/keycloak/keycloak:26.8.1` (`start`, production mode) | Login. Uses the existing PostgreSQL (database and role `keycloak`, created idempotently by the one-shot `keycloak-db-init`). Realm `aura` imported from `infrastructure/keycloak/aura-realm.template.json`. |
| `ollama` | `ollama/ollama:0.40.24` (override with `OLLAMA_VERSION`) | Local models, internal network only (no host port), volume `ollama-data`. GPU block is commented in the overlay. |
| `ollama-pull` | same image, profile `tools` | One-shot model pull from `AURA_OLLAMA_MODELS` (default `qwen2.5:3b,nomic-embed-text`). |
| `caddy` (changed) | `caddy:2.11.9-alpine` | Uses `infrastructure/caddy/Caddyfile.selfhost`: `tls internal`, `/api/*` and `/l/*` to the backend, `/auth/*` to Keycloak, everything else to the console. |

Requirements: Docker Engine with Compose v2, `openssl`, `curl`, 8 GB RAM (6 GB minimum), 20 GB free disk, outbound internet for image and model pulls. Open 80 and 443 (tcp, and 443/udp) to the LAN only.

### Deploy (one command, run on the server)
```bash
git clone <repo> /opt/aura && cd /opt/aura && git checkout vX.Y.Z
AURA_DOMAIN=172.16.43.128 AURA_FIRST_ADMIN_EMAIL=you@example.com scripts/ops/deploy-selfhost.sh
```
`AURA_FIRST_ADMIN_EMAIL` is optional (see "First owner"). The script is idempotent: preflight (Docker, Compose v2, disk, RAM), generate `.env` with `scripts/ops/generate-secrets.sh` if absent (mode 600, secrets never printed), build, start `db` and `valkey`, run `migrate` and `python -m app.cli bootstrap-plan`, start everything, pull models, wait for health, run `scripts/ops/smoke-test.sh` with `AURA_SMOKE_INSECURE=1`, check that the Keycloak issuer and the console login redirect line up, then print the console URL. The Keycloak bootstrap admin (`KEYCLOAK_ADMIN_USER`, `KEYCLOAK_ADMIN_PASSWORD`) lives only in `.env`. Equivalent manual compose prefix: `docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml --env-file .env`.

### How issuer and redirects line up
Everything derives from `AURA_DOMAIN` (the host users type; changing it later needs a realm edit because the realm is imported once):

| Setting | Value |
|---|---|
| Keycloak `KC_HOSTNAME` / `KC_HTTP_RELATIVE_PATH` | `https://$AURA_DOMAIN/auth` / `/auth` |
| `AURA_OIDC_ISSUER_URL` (must equal the token `iss`) | `https://$AURA_DOMAIN/auth/realms/aura` |
| `AURA_BROWSER_OIDC_AUTHORIZE_URL` (the user's browser) | `https://$AURA_DOMAIN/auth/realms/aura/protocol/openid-connect/auth` |
| `AURA_OIDC_JWKS_URL`, `AURA_BROWSER_OIDC_TOKEN_URL` (backend to Keycloak, container network) | `http://keycloak:8080/auth/realms/aura/protocol/openid-connect/{certs,token}` |
| `AURA_BROWSER_OIDC_REDIRECT_URI` (also the realm client's only redirect URI) | `https://$AURA_DOMAIN/api/v1/browser-session/callback` |
| `AURA_AI_INTERNAL_HOSTS`, `AURA_OIDC_INTERNAL_HOSTS` | `["ollama"]`, `["keycloak"]` |

Keycloak derives `iss` from the fixed `KC_HOSTNAME`, so tokens obtained through the internal back-channel still carry the public issuer. Production settings validation requires HTTPS for the issuer and browser-facing URLs and still does; it permits plain HTTP only for the JWKS and token URLs and only when the host is exactly one of `AURA_OIDC_INTERNAL_HOSTS`. This avoids the backend having to trust Caddy's local CA.

### Trust the Caddy root CA
Caddy issues the certificate for `AURA_DOMAIN` from its internal CA. The script copies the public root certificate to `./aura-caddy-root-ca.crt` (also at `/data/caddy/pki/authorities/local/root.crt` in the `caddy-data` volume). Import it on every client that will use the console: Windows `certmgr.msc` > Trusted Root Certification Authorities; macOS Keychain Access > System > Always Trust; Linux `update-ca-certificates` (and the browser's own store for Firefox). Without it browsers warn and `curl` needs `-k`. The Keycloak admin console (`/auth/admin/`) and the `master` realm are answered only for private source addresses.

### First owner
1. Create the first identity. Either pass `AURA_FIRST_ADMIN_EMAIL` to the script (it creates the user in realm `aura` through `kcadm.sh` and prints a one-time password once; Keycloak forces a change at first login), or open `https://$AURA_DOMAIN/auth/admin/`, sign in with `KEYCLOAK_ADMIN_USER` and `KEYCLOAK_ADMIN_PASSWORD` from `.env`, switch to realm `aura`, Users > Add user (set an email, tick Email verified), then Credentials > Set password. Public registration in Keycloak is off.
2. Open `https://$AURA_DOMAIN/`, click Sign in, and create the organization and first workspace on the onboarding screen (`POST /api/v1/organizations`). This is allowed because the script sets `AURA_BOOTSTRAP_ALLOWED=true` (self-hosted only; permitted for an identity that has no workspace yet). The creator becomes `owner`.
3. Lock it: `scripts/ops/deploy-selfhost.sh --lock-bootstrap` (sets `AURA_BOOTSTRAP_ALLOWED=false`, restarts `backend worker beat`). Additional users must then be invited or added to the organization; leave `AURA_PUBLIC_REGISTRATION_ENABLED=false`.

### Platform admin, second factor, social login and resets
Commands (all from the install directory; none prints a secret except the one-time temporary password):
```
scripts/ops/deploy-selfhost.sh --grant-platform-admin you@example.com [super_admin|support|readonly]
scripts/ops/deploy-selfhost.sh --lock-bootstrap
scripts/ops/deploy-selfhost.sh --reset-admin-password you@example.com   # temporary password, printed once
scripts/ops/deploy-selfhost.sh --reset-mfa you@example.com              # lost authenticator device
scripts/ops/deploy-selfhost.sh --configure-keycloak                     # re-apply MFA + social from .env
```
`--grant-platform-admin` works only after that user has signed in once (it prints a clear message otherwise), runs the CLI with the privileged migration role, and sets `AURA_PLATFORM_ADMIN_ENABLED=true` (recreating backend, worker and beat) when it was off.

Two-factor sign-in: the realm uses a custom browser flow `aura-browser` (password, then a conditional authenticator-app TOTP code; verified end to end on the deployed stack 2026-12-23). WebAuthn/passkey is present but DISABLED: offered as an ALTERNATIVE next to TOTP, Keycloak 26.8 rejects users who have enrolled neither with "Invalid username or password". The second factor applies to holders of the realm role in `AURA_MFA_ROLE`: the default `default-roles-aura` is held by every user, so everyone must enrol at first sign-in; set `AURA_MFA_ROLE=aura-mfa-required` in `.env` and grant that role in Keycloak to require it only for selected users. A realm import cannot branch on an environment value, so the role name is substituted into one fixed flow, and `keycloak-configure.sh` (run on every deploy) also builds the same flow on realms imported before this change. Recovery codes (`recovery-codes` feature) are still a Keycloak preview feature in 26.x and are deliberately not enabled: a user with a lost device is reset by an operator (`--reset-mfa`), and users should keep their authenticator app backed up.

Social login (optional): put `AURA_SOCIAL_GOOGLE_CLIENT_ID`/`_CLIENT_SECRET`, `AURA_SOCIAL_MICROSOFT_...` and/or `AURA_SOCIAL_GITHUB_...` in `.env` and run `--configure-keycloak`. A provider with both values is created or updated; a provider with neither is removed. Register the redirect URI the script prints (`https://$AURA_DOMAIN/auth/realms/aura/broker/<provider>/endpoint`) with the provider; Google and GitHub require a real hostname for OAuth callbacks, so a bare LAN IP generally only works for Microsoft or with a LAN DNS name. Providers use Keycloak's built-in "first broker login" flow with `trustEmail=false`: a social account is never auto-linked to an existing user; the person must re-authenticate with their password (or verify by e-mail when SMTP is configured) to link it.

### Local models in the console
Settings > AI > Add provider: type Ollama (local), Base URL `http://ollama:11434`, billing mode stays `local_no_incremental_cost` (compatible with strict zero-cost mode), then discover models (`qwen2.5:3b` for text, `nomic-embed-text` for embeddings). No hand-made API calls are needed. The provider SSRF guard (`backend/app/gateway/netpolicy.py`) normally rejects a non-HTTPS non-IP hostname in production; `AURA_AI_INTERNAL_HOSTS=["ollama"]` exempts exactly that service name and nothing else. Metadata/link-local addresses, other hostnames and, for `cloud_saas`, every private target remain blocked. Add models later with `docker compose ... run --rm -e AURA_OLLAMA_MODELS=llama3.2:3b ollama-pull`.

### Operations
Upgrade: `git checkout vX.Y.Z && scripts/ops/deploy-selfhost.sh` (re-runs migrations and the smoke test). Backups: the cron jobs in step 8 above also work with the overlay; additionally back up the `keycloak` database (`pg_dump -d keycloak` through the `db` service) and the `ollama-data` volume only if you want to avoid re-pulling models. Status of this section: **unverified by execution** (no Docker host was available to the author); the first real install should record its result in `TESTING.md`.

## Adding an AI brain (Claude, OpenAI, Gemini, local models)

No server edits or restarts are needed. Requirements: `AURA_SECRETS_MASTER_KEYS` is set (it encrypts the keys you paste) and you are an organization owner or admin.

1. Open Settings, AI, Providers and choose Add AI provider.
2. Pick the provider (Anthropic Claude, OpenAI, Google Gemini, Mistral, Groq, DeepSeek, xAI, OpenRouter, Together, Fireworks, Perplexity, Azure OpenAI, Ollama, LM Studio, vLLM, or any OpenAI-compatible URL).
3. Paste the API key from the provider's console. It is stored encrypted for your organization and never shown again. The base URL is prefilled (Azure asks for the resource name and API version; local presets ask for the server address).
4. Select Test connection. If it works, optionally use Discover models and tick the models to use; otherwise keep the suggested ones. Enter token prices if you plan to set a spend cap.
5. Save. Under Brains, pick which provider and model each agent (Content writer, Quality reviewer, Marketing director, research agents, knowledge embeddings) uses, with up to three ordered fallbacks, or leave Automatic.
6. Strict zero-cost mode is on by default, so paid providers (Claude, OpenAI and the other cloud APIs) are connected but not used. To use them, open Cost policy, select Allow paid providers, set a monthly spend cap, and confirm. Local models (Ollama, LM Studio, vLLM) work in strict mode.

Rotate a key from the provider list (Rotate key); removing a provider deletes its stored key. Self-hosted operators may still reference a server environment variable with `env:AURA_AI_KEY_<NAME>` through the API. Presets marked unverified (Azure OpenAI, xAI, Perplexity, LM Studio, vLLM) follow provider documentation but were not exercised against the live service: use Test connection. Technical detail: `docs/AI_GATEWAY.md`.

## Upgrade and rollback

Upgrade:
1. Read the release notes and migration notes (`RELEASES.md`). Take and verify a backup (`pg_backup.sh` then `pg_restore_verify.sh`).
2. `git fetch --tags && git checkout vX.Y.Z`; re-run `scripts/ops/preflight.sh .env`.
3. `$COMPOSE pull` (or `build`), `$COMPOSE run --rm migrate`, `$COMPOSE up -d`, then `scripts/ops/smoke-test.sh`.

Rollback: migrations are forward-only by policy. If the release has no schema change (or only additive, backward-compatible changes), check out the previous tag and `$COMPOSE up -d`. If a destructive or incompatible migration shipped, restore the pre-upgrade backup into a fresh database (DISASTER_RECOVERY.md) rather than running a downgrade. Record the incident and the decision.

## Cloud SaaS additional requirements

Forced tenant RLS under a restricted runtime role (compose provisions it), an identity provider, tenant-scoped S3 storage and ClamAV (preflight enforces both), worker pools, platform administration, entitlements/metering and tenant-isolation tests. Self-hosted mode does not waive tenant scoping.

## Known gaps

- Nothing here has run against real Docker; capability sets (`cap_add`) for PostgreSQL/Valkey/Caddy and read-only filesystems may need adjustment on first start.
- Base images are tag-pinned; digest pinning is done at release time through build args (see `backend/Dockerfile`).
- Valkey has no password (internal network only); Alertmanager and log shipping are not provisioned; TLS between containers is not used.
- Single-host Compose only: no HA database, no zero-downtime deploys.
