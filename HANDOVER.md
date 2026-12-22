# Handover

Last updated: 2026-12-22

## Current state

AURA AI now has a tested foundation API, validated deployment-profile settings, a buildable operator shell, pinned container definitions and a SaaS-first Phase 1 architecture. Verified completion remains 0% because no whole roadmap phase has met all acceptance criteria. The initial AURA-012 tenant database-isolation foundation is complete. AURA-013 identity work is in Testing with local cryptographic/API checks passing and a live Keycloak CI proof pending.

ADR-018 supersedes the earlier single-organization decision: organization is the tenant/billing boundary and workspace is its operational child. ADR-019's initial database foundation is verified: explicit tenant fields, composite constraints, forced PostgreSQL RLS and a non-owner `NOBYPASSRLS` runtime role passed all four live isolation tests in GitHub Actions run `51124680345`.

ADR-004 selects the modular-monolith stack. The backend health/configuration foundation, OIDC verification kernel and frontend shell are implemented; human login/session lifecycle, application authorization, entitlements, billing, object storage, products, AI providers, agents and publishing are not.

The multi-provider AI Gateway is now a required architectural subsystem. No provider connector exists. OpenAI ChatGPT-plan and Claude-subscription support are conditional targets that must use official SDK/OAuth paths and be revalidated against current provider eligibility and terms. AEGIS is blocked on a documented, owner-approved API/authentication contract. Strict zero-additional-cost mode must fail closed and retain a local inference path.

## Resume instruction

> Read PROJECT.md, PROGRESS.md, TASKS.md, ARCHITECTURE.md and HANDOVER.md. Inspect the current codebase, verify the actual implementation status and continue from the last completed development milestone. Update all relevant project documentation before ending the session.

Also consult `DECISIONS.md`, `SECURITY.md`, `TESTING.md` and `ROADMAP.md` before making architectural or progress claims.

## Next action

Inspect the AURA-013 workflow result. If its pinned Keycloak token/JWKS proof passes, record that evidence and continue with platform-user mapping plus application-owned membership/RBAC evaluation. Then complete entitlements (`AURA-014`) before tenant-owned product CRUD.

Local evidence from 2026-12-22: 19 backend tests pass and 5 integration tests skip; offline Alembic SQL, Python compileall, Ruff and formatting pass. CI evidence before AURA-013: run `51124680345` passed all 15 backend tests, frontend and Compose jobs. Docker/PostgreSQL/Keycloak execution remains unavailable locally, as recorded in `TESTING.md`.

## Session close checklist

1. Inspect the final working tree and run relevant tests.
2. Update feature and task statuses using only actual evidence.
3. Record test commands, results and limitations in `TESTING.md`.
4. Update `PROGRESS.md`, `TASKS.md`, `CHANGELOG.md` and this file.
5. Report completion, partial work, remaining work, tests, bugs/security findings, modified files, blockers and the next recommended task.

