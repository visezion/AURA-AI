# AURA AI

AURA AI is a SaaS-first, self-hostable, policy-controlled marketing operating system. The repository is in its foundation phase: it currently provides a health-checkable FastAPI service, validated deployment-profile configuration, a React command-center shell and a local Compose topology for PostgreSQL/pgvector and Valkey.

No tenant database schema/RLS policy, autonomous publishing, provider connector, authentication flow, billing adapter or campaign feature is implemented yet.

Architecture details are maintained in `TENANCY.md`, `IDENTITY.md`, `DATA_MODEL.md`, `BILLING.md`, `INFRASTRUCTURE.md`, `API.md`, `COMPLIANCE.md`, `OPERATIONS.md` and `DISASTER_RECOVERY.md`.

## Quick start

1. Copy `.env.example` to `.env` and replace development credentials.
2. Run `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build`.
3. Open the web shell at `http://localhost:5173` and API documentation at `http://localhost:8000/docs`.

Health endpoints:

- `GET /api/v1/health/live` confirms the API process is alive.
- `GET /api/v1/health/ready` checks PostgreSQL and Valkey dependencies.

On a new database volume, PostgreSQL initialization creates a restricted application login and Compose runs Alembic before the API starts. Keep `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` distinct. The application URL must use the application login; only the one-shot migration service may use the database owner credential.

## Local checks

Backend dependencies and tests:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r backend\requirements-dev.txt
.\.venv\Scripts\python.exe -m pytest backend\tests
.\.venv\Scripts\python.exe -m ruff check backend
```

Frontend checks:

```powershell
cd frontend
npm.cmd install
npm.cmd run check
npm.cmd run build
```

See `DEPLOYMENT.md` for environment limitations and `HANDOVER.md` for the next task.

