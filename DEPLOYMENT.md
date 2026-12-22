# Deployment

Status: Compose foundation implemented; execution unverified  
Last updated: 2026-12-22

The repository now contains pinned backend/frontend images and base, development, staging and production Compose overlays. They define PostgreSQL/pgvector, Valkey, the FastAPI service and the static frontend. Validated configuration selects `cloud_saas`, `self_hosted` or `private_enterprise`; public registration and billing default off. The configuration has not run on this workstation because Docker is unavailable, so deployment remains unverified.

## Development startup

1. Copy `.env.example` to `.env` and replace all development credentials.
2. Run `docker compose -f docker-compose.yml -f docker-compose.dev.yml config`.
3. Run `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build`.
4. Confirm `http://localhost:8000/api/v1/health/ready` and `http://localhost:5173`.

Compose now provisions a non-owner application login on first database initialization and executes Alembic through a one-shot `migrate` service before starting the backend. The backend does not receive the migration/admin URL. Existing database volumes created before this change require an explicit reviewed role-provisioning step; initialization scripts do not rerun automatically.

The staging and production overlays bind the current frontend to localhost for a future reverse proxy. They are not production-ready: live migration/RLS verification, TLS, encrypted secret storage, backup/restore, monitoring and image-digest policy are still gates.

Cloud SaaS additionally requires forced tenant RLS under a restricted runtime role, an identity provider, tenant-scoped object storage, worker pools, platform administration, entitlements/metering and tenant-isolation tests. Self-hosted mode does not waive tenant scoping: it may host more than one organization and uses the same authorization contracts.

## Deployment requirements to define

- Minimum and recommended CPU, memory, storage and optional GPU profiles.
- Development, test, staging and production topology.
- Configuration and secret injection.
- TLS, ingress, DNS and outbound network policy.
- Database, object storage, queue and model-service lifecycle.
- Migrations, seed data and first-admin bootstrap.
- Monitoring, alerting and audit retention.
- Backup, restore, upgrade and rollback procedures.
- Health, readiness and post-deployment verification.

Do not describe AURA AI as deployed until a documented installation succeeds and the resulting service passes the required verification checks.

