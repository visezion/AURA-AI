# Tasks

Status date: 2026-12-23

## Active

| ID | Task | Status | Dependencies | Completion evidence |
|---|---|---|---|---|
| AURA-006 | Scaffold backend, frontend and infrastructure with CI checks | In progress | AURA-005 | API and frontend checks pass; Compose execution and database migrations outstanding |
| AURA-018 | Complete tenant/workspace/product lifecycle APIs and operator UI | In progress | AURA-007, AURA-017 | Product form, session CSRF, workspace discovery and product list implemented; live CI and remaining lifecycle pending |

## Pending

| ID | Task | Status | Dependencies |
|---|---|---|---|
| AURA-008 | Specify tenant-aware AI Gateway contract, routing, capabilities and conformance tests | Planned | AURA-011, AURA-012, AURA-014 |
| AURA-009 | Validate official authentication, eligibility, usage telemetry and billing behavior for each provider route | Planned | AURA-008 |
| AURA-010 | Implement local Ollama connector and fail-closed zero-additional-cost routing vertical slice | Planned | AURA-005, AURA-006, AURA-008 |
| AURA-015 | Select and scaffold tenant-scoped object storage adapter | Planned | AURA-011, AURA-012 |
| AURA-017 | Implement secure browser OIDC login/session lifecycle for the operator UI | Testing | AURA-013, AURA-016 |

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

