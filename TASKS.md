# Tasks

Status date: 2026-12-23

## Active

| ID | Task | Status | Dependencies | Completion evidence |
|---|---|---|---|---|
| AURA-PERF | Agent performance scorecards and advisory suggestions | Testing | AURA-022 | `AGENT_PERFORMANCE.md`; read-only, no migration; suggestion dismissal not built |
| AURA-006 | Scaffold backend, frontend and infrastructure with CI checks | In progress | AURA-005 | API and frontend checks pass; Compose execution and database migrations outstanding |
| AURA-018 | Complete tenant/workspace/product lifecycle APIs and operator UI | Testing | AURA-007, AURA-017 | APIs, profile, export and console merged 2026-12-23; PostgreSQL lifecycle tests await first CI run |
| AURA-017 | Secure browser OIDC login/session lifecycle | Testing | AURA-013, AURA-016 | Hardened sessions and security events merged; `e2e-identity` job awaits first CI run |
| AURA-008 | Tenant-aware AI Gateway contract, routing and conformance | Testing | AURA-011, AURA-012, AURA-014 | Contract in `docs/AI_GATEWAY.md`; unit tests pass; PostgreSQL tests await CI |
| AURA-010 | Ollama connector and fail-closed zero-cost routing slice | Testing | AURA-008 | Connector and router implemented; live Ollama test gated on `AURA_TEST_OLLAMA_URL` |
| AURA-015 | Tenant-scoped object storage adapter | Testing | AURA-011, AURA-012 | Local/S3 adapters + ClamAV; no HTTP upload routes yet |
| AURA-019 | Durable tenant jobs, emergency stop, flags, observability, rate limits, TLS and backups | Testing | AURA-012 | Unit tests pass; Compose, Celery broker, Caddy and backup scripts unexecuted |

| AURA-GROWTH | Executive growth view (Analytics > Growth) and platform business summary | Testing | AURA-024, analytics, email leads | Unit, live PostgreSQL (incl. cross-tenant denial) and frontend tests pass locally; not run in CI yet |
| AURA-021 | Knowledge ingestion and grounded retrieval | Testing | AURA-015, AURA-019 | Live PostgreSQL tests pass locally |
| AURA-022 | Agent runtime, Content Agent, QA and approvals | Testing | AURA-010, AURA-021 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-023 | Secret store, Mastodon/Bluesky publishing and metrics | Testing | AURA-022 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-024 | Campaigns and Marketing Director autonomous cycle | Testing | AURA-022, AURA-023 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-025 | Research agents (market, audience, competitor, SEO) | Testing | AURA-021 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-026 | Consent-based email and leads | Testing | AURA-022 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-027 | First-party analytics, tracked links, insights | Testing | AURA-023 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-028 | Billing adapters, subscription lifecycle, platform admin | Testing | AURA-014 | Live PostgreSQL suite passes locally (458 passed, 2026-12-23) |
| AURA-029 | Console screens for Rounds 1–2 and admin console | Testing | AURA-021..028 | All screens merged; OpenAPI route + type contract check (151 calls, 49 types) passes in `npm run check` |
| AURA-030 | Self-hosted LAN deployment (Keycloak, Ollama, Caddy `tls internal`, `scripts/ops/deploy-selfhost.sh`) | Testing | AURA-019 | Deployed on a LAN Docker host (Ubuntu 24.04, Compose v5): deploy exit 0, head `20261229_0021`, smoke 12/12, backup-restore drill pass, load test 425.8 rps / p95 322 ms / 0% errors, monitoring profile 4/4 targets up (2026-12-23) |
| AURA-031 | Real-model end-to-end AI pipeline verification | Testing | AURA-010, AURA-022, AURA-024 | Real `qwen2.5:3b` + `nomic-embed-text` on the server via the public API: Content Agent draft QA pass (48 s), Marketing Director strategy succeeded (3 slots), 768-d embeddings stored (2026-12-23) |
| AURA-032 | Pre-production security review and remediation | Testing | all | 18 findings fixed with regression tests (migration 0019); link-provenance QA and route-template logging added; `p_admin` trust in admin SQL functions remains a documented design limit |
| AURA-033 | AI brains: stored keys, provider catalog, per-agent brains, spend cap (ADR-027) | Testing | AURA-010 | Migration `20261228_0020`; live suite 564 passed (2026-12-23) |
| AURA-034 | Personal access tokens and AURA MCP server (`docs/MCP.md`) | Testing | AURA-033 | Migration `20261229_0021`; 9 live + 53 unit tests; MCP e2e passed on the server (scope filtering, real-model run, denials, revocation). Real Claude Code/Desktop/Codex/OpenClaw clients not yet exercised |
| AURA-036 | Simpler console: Connections (Claude/ChatGPT via MCP, API-key brains), social inbox (0022), oversight (0023), 8-entry navigation | Testing | AURA-034, AURA-035 | Live suite 632 passed; frontend 78 tests; server deploy pending verification |
| AURA-037 | Marketing experimentation engine (`docs/EXPERIMENTS.md`, migration `20261231_0028`) | Testing | AURA-024, AURA-027 | Unit + live PostgreSQL + Vitest pass locally (see `TESTING.md`); agent proposal hook and publication-engagement metric are follow-ups |
| AURA-035 | Liquid-glass operator console redesign | Testing | AURA-029 | `npm run check` (162 calls, 65 types), 48 Vitest tests, build pass; no Safari/Firefox or axe pass yet |

## Beta program (2026-12-23)

| ID | Task | Status | Dependencies | Completion evidence |
|---|---|---|---|---|
| AURA-BETA-1 | Private beta waitlist, platform-admin review and in-app feedback (`docs/BETA.md`, migration `20261231_0026`) | Implemented; live-tested locally | AURA-017 | `test_postgres_beta.py`, `test_beta.py`, `beta.test.tsx`; follow-ups: invite-on-approval needs a platform onboarding organization, real SMTP delivery check, Keycloak registration policy for beta-only sign-up |

## Pending

| ID | Task | Status | Dependencies |
|---|---|---|---|
| AURA-020 | Push merged work, fix first-run CI failures, record verification | Planned | AURA-017, AURA-018, AURA-008, AURA-019 |
| AURA-009 | Validate official authentication, eligibility, usage telemetry and billing behavior for each provider route | Planned | AURA-008 |

## Completed

### AURA-007 — Implement authenticated tenant/workspace product registration

- Status: Completed
- Date: 2026-12-23
- Description: Added the first protected product mutation with workspace ownership, role authorization, mandatory idempotency, `products.count` entitlement metering and a same-transaction append-only audit event.
- Files: Alembic revision `20261223_0005`, product model/service/route, API feature contract and product PostgreSQL tests.
- Evidence: Commits `03281a3` and `1dedc5a`; GitHub Actions run `51270758451` passed all four jobs and 42 backend tests, including idempotent metering/audit plus application and direct RLS cross-tenant denial.
- Known limitations: Browser login/session, product list/update/archive, organization/workspace lifecycle UI, brands, audiences, knowledge and export workflows remain unimplemented.
- Next recommended action: Complete AURA-017, then AURA-018, to continue Phase 4 with a usable authenticated GUI.

### AURA-014 — Implement versioned plans, entitlements, quota reservations and usage ledger

- Status: Completed
- Date: 2026-12-23
- Description: Added versioned plans and limits, tenant overrides/subscriptions, serialized quota reservations and an append-only idempotent usage ledger with explicit finite/unlimited semantics.
- Files: Alembic revision `20261222_0004`, `backend/app/models/commerce.py`, `backend/app/core/entitlements.py` and entitlement/PostgreSQL integration tests.
- Evidence: Commits `a2b84a9` and `f55cf26`; GitHub Actions run `51269203467` passed all four jobs and `37` backend tests, including idempotency, exhaustion, concurrent last-capacity allocation and cross-tenant RLS denial.
- Known limitations: Payment adapters, invoices, automated trial/grace transitions and usage rollups remain planned outside this kernel.
- Next recommended action: Implement AURA-007 authenticated, entitlement-gated tenant/workspace product registration.

### AURA-016 — Map verified identities and enforce baseline membership RBAC

- Status: Completed
- Date: 2026-12-22
- Description: Added stable issuer/subject identity mapping, a narrowly granted platform-user resolver, owner/admin/operator/viewer roles and default-deny tenant/workspace authorization.
- Files: Alembic revision `20261222_0003`, `backend/app/core/authorization.py`, tenancy models and PostgreSQL authorization tests.
- Evidence: Commit `1b64012`; GitHub Actions run `51145278902` passed backend/PostgreSQL, identity, frontend and Compose jobs, including allow, ungranted-permission denial and cross-tenant denial paths.
- Known limitations: No provisioning API, invitations, custom roles, protected product endpoint, browser session lifecycle or platform-admin authorization exists.
- Next recommended action: Complete AURA-014 before tenant-owned product CRUD.

### AURA-013 — Validate identity provider and define the authentication boundary

- Status: Completed
- Date: 2026-12-22
- Description: Selected a provider-neutral OIDC contract with Keycloak 26.8.1 as the pinned self-hosted proof target; implemented strict token verification and kept AURA authorization independent from provider claims.
- Files: `IDENTITY.md`, `backend/app/core/authentication.py`, `backend/app/api/routes/identity.py`, CI workflow and disposable Keycloak realm.
- Evidence: Commit `e3c4899`; GitHub Actions run `51134699250` passed backend, frontend, Compose and the live Keycloak identity job. The identity job obtained a client-credentials token and passed it through AURA's JWKS verifier.
- Known limitations: Human browser login, provisioning, membership/RBAC, recovery, MFA, refresh/logout, session/device controls and production Keycloak topology remain unimplemented.
- Next recommended action: Complete AURA-016, then AURA-014, before tenant-owned product CRUD.

### AURA-012 — Implement the initial tenant database-isolation foundation

- Status: Completed
- Date: 2026-12-22
- Description: Added organization/workspace/membership models, restricted runtime role, forced RLS, transaction-local tenant context and negative isolation tests.
- Files: `backend/app/models/tenancy.py`, `backend/app/core/tenancy.py`, Alembic revisions `20261222_0001` and `20261222_0002`, PostgreSQL role provisioning, CI and tenancy documentation.
- Evidence: Commit `d14c8f3`; GitHub Actions run `51124680345` passed backend (`15 passed`, including four live PostgreSQL tests), frontend and Compose jobs.
- Known limitations: This verifies the initial database tables and pooled-connection behavior, not authentication, application authorization, caches, object storage, queues, vectors or support elevation.
- Next recommended action: Complete AURA-013, then AURA-014, before tenant-owned product CRUD.

### AURA-011 — Rebaseline architecture for multi-tenant SaaS

- Status: Completed
- Date: 2026-12-22
- Description: Integrated cloud SaaS, self-hosted and private-enterprise requirements and superseded the single-organization MVP decision.
- Files: `PROJECT.md`, `ARCHITECTURE.md`, `DECISIONS.md`, `ROADMAP.md`, `TENANCY.md`, `DATA_MODEL.md`, `BILLING.md`, `INFRASTRUCTURE.md`, `API.md`, `COMPLIANCE.md`, `OPERATIONS.md`, `DISASTER_RECOVERY.md`, `RELEASES.md`, and continuity documents.
- Evidence: Documentation cross-check plus unchanged backend/frontend automated checks.
- Known limitations: No multi-tenant migration, RLS policy, identity integration, billing adapter, object storage or worker exists.
- Next recommended action: Complete AURA-013 and AURA-014 before any tenant-owned CRUD.

### AURA-002 — Define architecture context and boundaries

- Status: Completed
- Date: 2026-12-22
- Files: `ARCHITECTURE.md`, `DECISIONS.md`.
- Evidence: System context, eight trust boundaries, domain aggregates, API boundaries and initial deployment profile reviewed for internal consistency.
- Known limitations: Capacity figures are planning assumptions; no deployment benchmark exists.
- Next recommended action: Complete AURA-013 and validate the scaffold on Docker.

### AURA-003 — Define measurable requirements

- Status: Completed
- Date: 2026-12-22
- Files: `docs/REQUIREMENTS.md`.
- Evidence: Foundation functional requirements and measurable security, reliability, performance, operations, accessibility and privacy targets recorded.
- Known limitations: Most nonfunctional targets require later implementation evidence.

### AURA-004 — Initial threat model and data classification

- Status: Completed
- Date: 2026-12-22
- Files: `docs/THREAT_MODEL.md`, `SECURITY.md`.
- Evidence: Assets, four data classes, boundaries, abuse cases, treatments and external-action security gates recorded.
- Known limitations: Treatments remain open until implementation tests pass.

### AURA-005 — Select core stack and development workflow

- Status: Completed
- Date: 2026-12-22
- Files: `DECISIONS.md`, `THIRD_PARTY_LICENSES.md`, `README.md`, dependency manifests.
- Evidence: Initial ADR set recorded and direct backend/frontend checks documented; ADR-003 was later superseded by ADR-018.
- Known limitations: Production secret backend, object storage and reverse-proxy decisions remain open.

### AURA-001 — Establish project continuity baseline

- Status: Completed
- Date: 2026-12-22
- Description: Preserved the master project vision and created the required permanent documentation set.
- Files: `PROJECT.md`, `ROADMAP.md`, `PROGRESS.md`, `ARCHITECTURE.md`, `FEATURES.md`, `TASKS.md`, `CHANGELOG.md`, `SECURITY.md`, `TESTING.md`, `DECISIONS.md`, `HANDOVER.md`, `DEPLOYMENT.md`.
- Test results: Documentation structure and internal references checked; no application tests exist.
- Known limitations: Documentation is an initial baseline and the repository has no implementation.
- Remaining dependencies: Architecture decisions, threat model and stack validation.
- Next recommended action: Complete AURA-002.

