# Roadmap

Status date: 2026-12-22

Only verified work contributes to completion. A phase earns its weight after its acceptance criteria are satisfied and its test evidence is recorded in `TESTING.md`. Partial implementation is reported separately and does not inflate verified completion.

| Phase | Milestone | Weight | Status | Acceptance summary |
|---|---|---:|---|---|
| 1 | SaaS architecture, repository and development environment | 6% | In progress | SaaS requirements, tenancy/security architecture, ADRs, runnable foundation and environment checks reviewed |
| 2 | Multi-tenant database, isolation and core backend | 9% | In progress | Migrations, restricted runtime role, forced RLS, tenant context, isolation tests and health verified |
| 3 | Identity, authentication and authorization | 7% | Not started | Registration/login/recovery/MFA/OIDC, memberships, RBAC and session controls verified |
| 4 | Organizations, workspaces and products | 7% | Not started | Tenant-safe lifecycle and product/knowledge foundation verified |
| 5 | Plans, entitlements and usage metering | 6% | Not started | Versioned plans, quotas, reservations and usage ledger verified under concurrency |
| 6 | Multi-provider AI Gateway | 8% | Not started | Tenant-isolated connectors, routing, budgets, failover and conformance verified |
| 7 | Agent orchestration and persistent memory | 8% | Not started | Tenant-aware bounded workflows, tools, memory and restart recovery verified |
| 8 | Market intelligence and campaign management | 7% | Not started | Authorized collection, provenance, strategies and campaign controls verified |
| 9 | Content generation and creative studio | 7% | Not started | Grounded text/media generation, QA, rights and storage verified |
| 10 | Publishing integrations and automation | 8% | Not started | Authorized connectors, approvals, idempotency, rate limits and recovery verified |
| 11 | Analytics, customer management and optimization | 6% | Not started | Reliable tenant metrics, consent-aware CRM and bounded recommendations verified |
| 12 | Platform administration and public SaaS website | 5% | Not started | Restricted admin console and SEO-capable public site verified |
| 13 | Billing integration and customer onboarding | 5% | Not started | Verified webhooks, subscription lifecycle and guided onboarding verified |
| 14 | Security, scalability and performance validation | 6% | Not started | Isolation, security, accessibility, load, endurance and recovery suites pass |
| 15 | Staging deployment and production readiness | 3% | Not started | TLS, monitoring, backups, restore, rollback and operational approval verified |
| 16 | Commercial launch and ongoing improvement | 2% | Not started | Approved release, support/incident operations and measured launch health verified |
| | **Total** | **100%** | | |

## Immediate milestones

1. Complete `AURA-012`: Alembic tenancy schema, restricted runtime role, forced RLS and cross-tenant conformance tests.
2. Validate Compose on a Docker-capable host and preserve live PostgreSQL/Valkey evidence.
3. Complete the identity-provider proof of concept and authorization contract (`AURA-013`).
4. Implement the plan/entitlement/usage kernel before exposing mutable product limits (`AURA-014`).
5. Complete `AURA-008` before implementing any tenant AI provider connector.

