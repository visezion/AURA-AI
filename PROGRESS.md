# Progress

Status date: 2026-12-23

## Current status

- Growth view (2026-12-23, branch work, not merged): Analytics > Growth and the platform "AURA business" summary compute only from recorded data; untracked stages and revenue are shown as "Not tracked". Local tests pass (see `TESTING.md`); not run in CI.

- Latest (2026-12-23): all Round 1–3 modules, AI brains, personal access tokens + MCP server and the liquid-glass console are merged on `main` and deployed on the LAN self-host server.
- Automated tests (local): 434 unit passed; live PostgreSQL suite 564 passed / 5 skipped; console contract check, 48 Vitest tests and build pass.
- Deployment: `deploy-selfhost.sh` runs cleanly on Docker 29 / Compose v5; smoke, login (TOTP), real-model AI, MCP, embedding, backup-restore, load and monitoring drills pass (see `TESTING.md`).
- Private beta program (2026-12-23, migration `20261231_0026`, `docs/BETA.md`): public waitlist, platform-admin review, tenant-owned in-app feedback; 13 live PostgreSQL tests, 9 unit, 5 Vitest pass; real SMTP delivery unverified.
- Open before calling production verified: CI run on pushed `main`, live suite inside the server stack, owner platform-admin grant and bootstrap lock, real external MCP clients, cross-browser/accessibility pass.
- Historical: verified completion figure below (6%) predates Rounds 1–3 and has not been recalculated against the roadmap phases.

The selected foundation stack is recorded in ADR-004. ADR-003 was superseded: multi-tenancy is mandatory from the first schema. Phase 5 contributes the verified 6%; Phase 1 remains incomplete because the architecture has not been independently reviewed and the Docker development environment has not run on this host.

- Marketing experiments (2026-12-31): experiment definitions, variants on real artifacts, significance testing, stopping rules, `ready_to_conclude` beat and console tab are implemented on a feature branch; evidence in `TESTING.md`.

## Completed this session

- Completed AURA-002 through AURA-005: architecture context, trust boundaries, domain model, measurable requirements, threat model, initial deployment profile and stack decisions.
- Added the repository instructions, README, ignore rules, license inventory and GitHub Actions foundation workflow.
- Implemented a FastAPI service with liveness and fail-closed PostgreSQL/Valkey readiness endpoints.
- Implemented a responsive React/TypeScript Command Center foundation shell that labels unimplemented capabilities.
- Added pinned backend/frontend manifests, Dockerfiles and base/development/staging/production Compose overlays.
- Added three automated API tests; all pass.
- Verified the frontend TypeScript check and production build.
- Completed AURA-011 by integrating the SaaS-first requirements and adding the nine permanent SaaS architecture/operations documents.
- Added validated cloud SaaS, self-hosted and private-enterprise deployment settings with public registration and billing disabled by default.
- Recalculated the roadmap into 16 SaaS phases totaling 100%.
- Completed AURA-012's initial database-isolation scope: GitHub Actions run `51124680345` applied both migrations and passed all 15 backend tests, including the four live PostgreSQL isolation tests.
- Completed AURA-013: strict OIDC validation and the live Keycloak 26.8.1 token/JWKS proof passed in GitHub Actions run `51134699250`.
- Opened AURA-016 with stable issuer/subject identity mapping, a restricted resolver function, baseline membership roles and a default-deny permission evaluator.
- Completed AURA-016 after all four workflow jobs and the live PostgreSQL authorization paths passed in run `51145278902`.
- Completed AURA-014 and Phase 5 after versioned entitlements, tenant overrides, serialized quota reservations, idempotent usage commits and cross-tenant denial passed in run `51269203467`.
- Completed AURA-007 after its product/audit migration, protected route, idempotent entitlement metering/audit and application/database cross-tenant denial passed in run `51270758451`.
- Opened AURA-017 with server managed authorization code/PKCE, one-use state, HTTP-only browser session, identity inspection and logout; live human login remains unverified.
- Connected browser sessions to product registration with an allowed Origin and session CSRF token; added a Products form with explicit organization/workspace scope.
- Added identity-scoped workspace discovery and a bounded product list; the GUI now selects an authorized workspace without manual UUID entry.

## Parallel delivery (2026-12-23, merged locally, not yet pushed)

Five worktree agents delivered AURA-017 hardening, AURA-018 lifecycle, AURA-008/010 AI Gateway, platform runtime (AURA-015/019) and the operator console. Migrations were re-chained `0006 → 0007 security events → 0008 lifecycle → 0009 AI gateway → 0010 platform runtime`; offline render passes. None of the new SQL has run against PostgreSQL. Verified completion stays at 6% until CI passes.

## Rounds 1–2 (2026-12-23)

Knowledge, agents/content, publishing, campaigns, research, email/leads, analytics and billing/admin backends are merged; migrations chain `0006 → … → 0013 → 0015 → 0014 → 0017 → 0016 → 0018`. Unit suite: 324 passed, 112 skipped. Live PostgreSQL 18.7 runs locally without Docker; after the live-DB fixes the **full live suite passes: 432 passed, 4 skipped** (Playwright, Keycloak, Ollama, pgvector unavailable locally). Round 2 console screens are merged. CI results remain unreadable from this host (no GitHub CLI).

## Partial or unverified work

- AURA-006 is in progress: CI and scaffolding exist, but Compose execution, Alembic migrations and a Docker-capable integration run remain outstanding.
- AURA-017 is in Testing: browser session and CSRF unit checks pass; configured human login and session audit remain pending.
- AURA-018 is in progress at the registration UI boundary; lifecycle APIs, tenant/workspace discovery and interactive verification remain pending.
- AI Gateway requirements and governing ADRs are documented, but exact connector schemas, routing algorithms and conformance tests remain AURA-008 design work.
- OpenAI ChatGPT-plan and Claude-subscription routes are conditional on official eligibility, scopes and supported deployment patterns.
- AEGIS compatibility is blocked until its owner-approved interface and authentication contract are available.
- Health endpoints and the UI foundation are implemented and locally checked, but no product feature is verified.

## AI provider implementation status

| Provider route | Status | Current verification result |
|---|---|---|
| OpenAI ChatGPT plan | Planned; conditional | Official integration documentation reviewed; no authentication or inference test |
| OpenAI API keys | Planned | No connector or live API test |
| Claude subscription/Agent SDK | Planned; conditional | Official integration documentation reviewed; no authentication or inference test |
| Anthropic API keys | Planned | No connector or live API test |
| Google Gemini API keys | Planned | No connector or live API test |
| Local Ollama | Planned as independent fallback | No local endpoint, model or inference test |
| AEGIS/private AI server | Blocked on interface contract | No approved API, authentication or endpoint details supplied |
| Custom OpenAI-compatible endpoints | Planned | No connector or conformance test |
| Future providers | Planned through connector SDK | Connector contract and conformance suite not yet designed |

Compatibility details and limitations are maintained in `FEATURES.md`; routing and authentication boundaries are maintained in `ARCHITECTURE.md`.

## Blockers

- Docker is not installed on this host, so container builds and live PostgreSQL/Valkey readiness were not tested.
- The host Python 3.15 installation cannot build asyncpg 0.31.0 and ran out of temporary build space; the supported container baseline is Python 3.14.
- Provider eligibility, billing/allowance visibility and safe zero-cost enforcement must be validated during connector design.
- Keycloak 26.8.1 is the pinned default self-hosted proof target; production deployment and the human browser/session lifecycle remain unverified.
- Stripe/Paddle adapters, object storage, workers, reverse proxy, monitoring and disaster recovery are requirements only.

The `main` branch is synchronized with the private GitHub remote. Commits `a2b84a9` and `f55cf26`, verified by workflow run `51269203467`, complete AURA-014 and Phase 5.

## Next recommended task

AURA-020: push `main`, run GitHub Actions, fix first-run PostgreSQL/e2e failures, then record Verified evidence. Next: AURA-021 knowledge ingestion → AURA-022 Content Agent → AURA-023 first publishing connectors.

