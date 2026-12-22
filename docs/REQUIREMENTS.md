# Phase 1 measurable requirements

Status: Baseline accepted for foundation work  
Date: 2026-12-22

## Functional foundation requirements

| ID | Requirement | Acceptance evidence |
|---|---|---|
| FR-FND-001 | The API exposes separate liveness and dependency-aware readiness endpoints. | Automated endpoint tests and a Compose health check |
| FR-FND-002 | Readiness returns a non-success status when PostgreSQL or Valkey is unavailable. | Automated failure-path test |
| FR-FND-003 | Runtime configuration is supplied by environment, with no production secret committed. | Configuration review and secret scan |
| FR-FND-004 | Frontend and backend build as Linux containers and run as non-root where practical. | Container inspection and Compose execution |
| FR-FND-005 | PostgreSQL, Valkey and application services use a private Compose network. | Compose configuration review |
| FR-FND-006 | The operator shell clearly distinguishes planned functionality from working controls. | UI review |
| FR-SAS-001 | Every tenant-owned database row has immutable tenant ownership and enforced RLS. | Migration inspection plus cross-tenant CRUD/connection-pool tests |
| FR-SAS-002 | Tenant context propagates through HTTP, tasks, cache, objects, vectors, usage and audit records. | Cross-boundary conformance suite |
| FR-SAS-003 | Plans and tenant overrides drive backend entitlements and quotas without redeployment. | Decision-table and concurrency tests |
| FR-SAS-004 | Cloud SaaS, self-hosted and private-enterprise profiles use the same artifacts and validated configuration. | Profile configuration and deployment smoke tests |
| FR-SAS-005 | Payment webhooks are signature-verified, replay-bounded and idempotently processed. | Provider adapter contract tests before billing enablement |
| FR-SAS-006 | Tenant export and deletion cover database, objects, search/vector state and retained backups by documented policy. | End-to-end lifecycle and recovery tests |

## Nonfunctional requirements

| ID | Requirement | Initial target |
|---|---|---|
| NFR-SEC-001 | Authorization is default-deny and organization/product scoped. | 100% protected route coverage once protected routes exist |
| NFR-SEC-002 | Secrets never appear in source, API output or normal logs. | Secret scan and redaction tests in CI |
| NFR-SEC-003 | Strict zero-additional-cost routes fail closed on unknown billing/allowance state. | 100% routing decision-table coverage before a paid-capable connector is enabled |
| NFR-REL-001 | External side effects use idempotency keys and bounded retries. | Duplicate-attempt integration tests before publishing is enabled |
| NFR-REL-002 | Service restarts preserve durable workflow state. | Restart recovery test before agent workflows are verified |
| NFR-PERF-001 | Control API p95 latency is under 500 ms at 20 requests/second, excluding external providers. | Repeatable load test on the minimum profile |
| NFR-OPS-001 | Health failures become observable within 60 seconds. | Monitoring integration test |
| NFR-OPS-002 | PostgreSQL restore point objective is 24 hours and restore time objective is 4 hours for MVP. | Successful backup/restore drill |
| NFR-ACC-001 | Operator workflows meet WCAG 2.2 AA for automated and manual critical-path checks. | Accessibility test evidence |
| NFR-PRV-001 | Data egress is denied unless provider policy explicitly permits its classification. | Routing and redaction tests |
| NFR-ISO-001 | Cross-tenant access attempts return no protected data across every storage and execution boundary. | 100% negative isolation matrix pass rate |
| NFR-FAIR-001 | Per-tenant rate/concurrency controls prevent one tenant exhausting shared worker/provider capacity. | Noisy-neighbor load test |

Targets not yet tested remain requirements, not verified capabilities.

