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
