# Operations

Status: Production requirements; implementation pending  
Last updated: 2026-12-22

## Service objectives

Initial objectives are planning targets until load and recovery tests establish baselines: API availability target 99.5% monthly excluding announced maintenance, p95 internal control-API latency below 500 ms at the documented minimum load, and critical health detection within 60 seconds.

## Observability

Use structured logs, OpenTelemetry traces/metrics, Prometheus and Grafana. Monitor API latency/errors, authentication anomalies, tenant resource consumption, database pools/locks, queue depth/age, worker failures, provider health, publishing failures, object storage, billing webhooks, backup age and certificate expiry.

Tenant dashboards expose only that tenant's operational data. Platform dashboards use controlled aggregate or tenant-tagged data. Logs must not contain credentials, raw tokens, sensitive prompts or unnecessary personal data.

## Operational controls

- Per-tenant and global emergency stops.
- Maintenance mode and read-only mode with audited activation.
- Dead-letter inspection and tenant-scoped replay/cancellation.
- Runbooks for authentication, database, queue, object storage, provider, publishing and billing incidents.
- Severity definitions, escalation contacts, status communication and post-incident review.
- Time-bounded, justified and audited support elevation.

No production deployment is approved until owners, alert routes, runbooks and rollback criteria are assigned.

## Platform runtime controls (implemented)

- Emergency stop: `GET/POST/DELETE /api/v1/tenants/{tenant}/emergency-stop` (tenant owner/admin, audited, `Idempotency-Key` required on mutations). Capabilities: `all`, `publishing`, `ai`, `jobs`. Platform-wide stops are rows with a null tenant inserted by the database owner role (`INSERT INTO emergency_stops (id, tenant_id, capability, reason) VALUES (gen_random_uuid(), NULL, 'all', '...')`); tenants cannot create or release them. Workers re-check stops before every job and postpone (not fail) stopped jobs; an unreadable stop state counts as stopped.
- Jobs: `jobs` table status is the source of truth; dead-lettered jobs stay inspectable in place. Beat runs `aura.sweep_jobs` every `AURA_JOBS_SWEEP_INTERVAL_SECONDS`. Run exactly one `beat` instance. Per-tenant concurrency cap: `AURA_JOBS_TENANT_CONCURRENCY`.
- Metrics: `/metrics` is disabled unless `AURA_METRICS_ENABLED=true`, answers 404 to peers outside `AURA_METRICS_ALLOWED_NETWORKS` (default loopback) unless the `AURA_METRICS_BEARER_TOKEN` is presented, and is blocked by the production Caddyfile. Labels never include tenant or user identifiers. Workers expose their registry on `AURA_WORKER_METRICS_PORT` (internal network only).
- Rate limiting: Valkey token bucket per client IP and route class (`read`, `write`, `auth`) with `AURA_RATE_LIMIT_*_PER_MINUTE`; 429 with `Retry-After`. If Valkey is unreachable: development fails open; production returns 503 for mutating requests and keeps serving reads. Health endpoints and `/metrics` are exempt.
- Logs are JSON on stdout with `request_id` (honors/emits `X-Request-ID`) and redact bearer tokens, JWTs and secret-named fields.

## Billing and platform administration (Round 2)

- Billing: set `AURA_BILLING_ENABLED=true`, `AURA_BILLING_PROVIDER`, `AURA_STRIPE_SECRET_KEY`, `AURA_STRIPE_WEBHOOK_SECRET`, `AURA_BILLING_RETURN_URL`; map prices with `python -m app.cli billing-price`. Point the Stripe webhook at `/api/v1/billing/webhooks/stripe`. Beat must run for grace and trial expiry (`aura.billing_grace_sweep`).
- Platform admin: set `AURA_PLATFORM_ADMIN_ENABLED=true` and grant roles with `python -m app.cli platform-admin grant <email> --role super_admin|support|readonly` (privileged DB role; the person must have signed in once). Revoke with `platform-admin revoke <email>`. See docs/PLATFORM_ADMIN.md.
- `GET /api/v1/admin/system/health` reports database, Valkey, queue depth, dead letters and the worker heartbeat written by the sweep task.

## Alerts runbook

Rules live in `infrastructure/monitoring/alerts.yml` (Prometheus, `monitoring` compose profile). They are unverified against a live stack, and no Alertmanager/notification route is provisioned yet: assign an owner and a route before production approval. Use `COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml"`.

| Alert | Meaning | First actions |
|---|---|---|
| `AuraApiDown` | Prometheus cannot scrape the backend. | `$COMPOSE ps backend`; `$COMPOSE logs --tail 200 backend`; check the metrics token matches `AURA_METRICS_BEARER_TOKEN`; restart `backend` if unhealthy. |
| `AuraApiReadinessFailing` | `/api/v1/health/ready` fails: database or Valkey unreachable. | `$COMPOSE ps db valkey`; `$COMPOSE logs db`; check disk space; see the database and Valkey rows. Mutating requests return 503 in production while Valkey is down. |
| `AuraApi5xxRateHigh` | More than 2% of requests are 5xx for 5 minutes. | Find the failing route in the Grafana dashboard and logs (`request_id`); check recent deploys; roll back per `RELEASES.md` if it started with a release. |
| `AuraApiLatencyP95High` | p95 above 500 ms for 10 minutes. | Check database load/locks, worker saturation and traffic spikes; scale `worker`; look at slow routes. |
| `AuraRateLimitingSpike` | Sustained 429s. | Identify the route class; distinguish abuse (block at the firewall) from a misbehaving integration; confirm Valkey health. |
| `AuraWorkerDown` | No worker metrics target. | `$COMPOSE ps worker`; the healthcheck uses `celery inspect ping`; check Valkey; `$COMPOSE up -d worker`. |
| `AuraDeadLettersGrowing` | Jobs hit max attempts. | Inspect dead-lettered jobs (platform admin `/api/v1/admin/system/health`, tenant job endpoints); fix the cause (provider outage, bad credential), then replay tenant-scoped. |
| `AuraJobFailuresHigh` | More than 25% of executions fail. | Group by `job_type` in Grafana; check provider health, secret rotation, emergency stops. |
| `AuraJobsThrottledOrStalled` | Throttled jobs with no completions (queue-age proxy). | Check `AURA_JOBS_TENANT_CONCURRENCY`, stuck slots (`AURA_JOBS_SLOT_TTL_SECONDS`), that beat runs (`aura.sweep_jobs`), and the worker count. A dedicated queue-age gauge is not implemented yet. |
| `PostgresDown` | Needs `postgres_exporter` (optional, not shipped). | `$COMPOSE logs db`; check disk and memory; restore per `DISASTER_RECOVERY.md` if the volume is damaged. |
| `HostDiskUsageHigh` | Needs `node_exporter` (optional, not shipped). | `docker system df`; prune unused images; rotate old backups; grow the volume. Full disks stop PostgreSQL and Valkey persistence. |

Also check without alerts today: backup age (`ls -l /var/backups/aura`), certificate expiry (Caddy renews automatically; see `$COMPOSE logs caddy`) and the weekly restore drill result.

Incident basics: declare a severity, freeze risky writes with the tenant or platform emergency stop if data integrity is at risk, capture logs by `request_id`, restore service, then write a post-incident note.

## Server drills

- `scripts/ops/backup-restore-drill.sh`: backup, scratch restore and verification (see DISASTER_RECOVERY.md). Run weekly and after every upgrade.
- `scripts/ops/load-test.sh`: read-only load on the public endpoints (health, readiness, plans, console, `/l/<slug>`) from a container using the backend image on the host network. Defaults to 50 concurrent workers for 60 s and prints per-endpoint and overall p50/p95/p99, 429 count and error rate; exits non-zero above 1 % errors or 2000 ms p95 (`AURA_LOAD_*` variables, documented in the script header). 429 responses are the rate limiter working and are not counted as errors. No authenticated or write traffic is generated; run off-hours.
- Identity: `scripts/ops/deploy-selfhost.sh --grant-platform-admin|--reset-admin-password|--reset-mfa|--configure-keycloak` (DEPLOYMENT.md).
