# Tasks

Status date: 2026-12-22

## Active

| ID | Task | Status | Dependencies | Completion evidence |
|---|---|---|---|---|
| AURA-006 | Scaffold backend, frontend and infrastructure with CI checks | In progress | AURA-005 | API and frontend checks pass; Compose execution and database migrations outstanding |
| AURA-012 | Implement multi-tenant schema, restricted runtime role, RLS and isolation tests | Testing | AURA-006, AURA-011 | Models/migration/role provisioning complete; 11 local tests pass, 4 live tests await PostgreSQL |

## Pending

| ID | Task | Status | Dependencies |
|---|---|---|---|
| AURA-007 | Implement the first vertical slice: authenticated tenant/workspace product registration | Planned | AURA-012, AURA-013, AURA-014 |
| AURA-008 | Specify tenant-aware AI Gateway contract, routing, capabilities and conformance tests | Planned | AURA-011, AURA-012, AURA-014 |
| AURA-009 | Validate official authentication, eligibility, usage telemetry and billing behavior for each provider route | Planned | AURA-008 |
| AURA-010 | Implement local Ollama connector and fail-closed zero-additional-cost routing vertical slice | Planned | AURA-005, AURA-006, AURA-008 |
| AURA-013 | Validate identity provider and define authentication/application-authorization contract | Planned | AURA-011, AURA-012 |
| AURA-014 | Implement versioned plans, entitlements, quota reservations and usage ledger | Planned | AURA-012 |
| AURA-015 | Select and scaffold tenant-scoped object storage adapter | Planned | AURA-011, AURA-012 |

## Completed

### AURA-011 — Rebaseline architecture for multi-tenant SaaS

- Status: Completed
- Date: 2026-12-22
- Description: Integrated cloud SaaS, self-hosted and private-enterprise requirements and superseded the single-organization MVP decision.
- Files: `PROJECT.md`, `ARCHITECTURE.md`, `DECISIONS.md`, `ROADMAP.md`, `TENANCY.md`, `DATA_MODEL.md`, `BILLING.md`, `INFRASTRUCTURE.md`, `API.md`, `COMPLIANCE.md`, `OPERATIONS.md`, `DISASTER_RECOVERY.md`, `RELEASES.md`, and continuity documents.
- Evidence: Documentation cross-check plus unchanged backend/frontend automated checks.
- Known limitations: No multi-tenant migration, RLS policy, identity integration, billing adapter, object storage or worker exists.
- Next recommended action: Complete AURA-012 before any tenant-owned CRUD.

### AURA-002 — Define architecture context and boundaries

- Status: Completed
- Date: 2026-12-22
- Files: `ARCHITECTURE.md`, `DECISIONS.md`.
- Evidence: System context, eight trust boundaries, domain aggregates, API boundaries and initial deployment profile reviewed for internal consistency.
- Known limitations: Capacity figures are planning assumptions; no deployment benchmark exists.
- Next recommended action: Complete AURA-012 and validate the scaffold on Docker.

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

