# Feature Inventory

Status date: 2026-12-23

Foundation, tenancy, identity, metering, product lifecycle, AI Gateway and platform runtime code exist. Items marked "awaiting first CI run" were merged on 2026-12-23 and are not Verified until GitHub Actions passes. No marketing agent, campaign or publishing feature exists.

| Area | Feature group | Status | Verification evidence |
|---|---|---|---|
| AI | AI brains: tenant API keys, provider catalog, per-agent brains, spend cap | Implemented; live-tested | Live suite 564 passed (2026-12-23); real Ollama brain used on the server |
| AI | Zero-click bundled local brain (self-host): automatic "Local AI (Ollama)" provider per organization | Implemented; live-tested | 7 unit + 7 PostgreSQL tests incl. cross-tenant denial and unpinned routed content run (2026-12-31) |
| Operations | Agent performance scorecards (AI workforce) with advisory suggestions | Implemented; live-tested | Unit + PostgreSQL tests incl. cross-tenant denial, Vitest "Not recorded" states (2026-12-23); no real agent history reviewed |
| Analytics | Marketing experiments: variants linked to tracked links / email campaigns, z-test results, stopping rules, `ready_to_conclude` beat, documented conclusions (`docs/EXPERIMENTS.md`) | Implemented; live-tested locally | 17 unit + 10 PostgreSQL tests incl. cross-tenant RLS/API denial, roles, idempotency, frozen results; 8 Vitest tests; agent proposal hook is a documented follow-up; not run against real campaign data |
| Integrations | Personal access tokens and AURA MCP server | Implemented; server-tested | 9 live + 53 unit tests; MCP e2e on the server (2026-12-23); real external clients untested |
| Beta | Private beta waitlist (public form, double opt-in when a platform sender exists, admin review, erasure/export) | Implemented; live-tested | `docs/BETA.md`; 13 PostgreSQL tests, 9 unit tests, Vitest; real SMTP delivery unverified (fake transport only) |
| Beta | In-app feedback and issue reports (tenant-owned, triage workflow, support-grant gated content for platform admins) | Implemented; live-tested | Cross-tenant denial in API and RLS; export and cascade deletion tested |
| Console | Liquid-glass design system and redesigned console | Implemented | Contract check, 48 Vitest tests, build; no cross-browser/axe pass yet |
| Operations | Self-hosted LAN deployment with drills | Server-tested | Smoke 12/12, backup-restore, load (425.8 rps, 0% errors), monitoring (2026-12-23) |
| Platform | Initial organization/workspace database isolation | Verified | CI run `51124680345`: migrations applied and all 4 live PostgreSQL isolation tests passed; non-database tenant scopes remain planned |
| Platform | OIDC identity verification | Verified | Strict local tests plus live Keycloak token/JWKS proof passed in CI run `51134699250` |
| Platform | Baseline RBAC and tenant authorization | Verified | Stable identity mapping plus allow, role-deny and cross-tenant-deny PostgreSQL paths passed in CI run `51145278902` |
| Platform | Plans, entitlements, quotas and usage metering | Verified | Versioned schema, overrides, atomic reservations, idempotent usage commits, exhaustion, concurrency and cross-tenant denial passed in CI run `51269203467` |
| Platform | Billing adapters and subscription lifecycle | Planned | Architecture documented; payment integration intentionally deferred |
| Products | Authenticated tenant/workspace product registration | Verified | Schema, route authentication, entitlement, audit, idempotent replay and application/database cross-tenant denial passed in CI run `51270758451` |
| Products | Product profile (website, value proposition, audiences, tone, languages) | Implemented; awaiting first CI run | Unit tests pass; PostgreSQL lifecycle tests written, not yet run |
| Identity | Browser OIDC login, hardened sessions and security events | Implemented; awaiting first CI run | 18 session unit tests pass locally; `e2e-identity` Playwright/Keycloak job and 5 PostgreSQL tests written, not yet run |
| Products | Browser product registration and lifecycle console | Implemented; awaiting first CI run | Frontend check/build and 7 Vitest tests pass; not exercised against a live backend |
| Products | Authorized workspace discovery and product listing | Verified | Identity-scoped discovery, `workspace:read`, bounded RLS list and cross-tenant denial passed in CI run `51274879584` |
| Platform | Organization onboarding, workspaces, members, invitations and tenant export | Implemented; awaiting first CI run | 40+ lifecycle unit tests pass; cross-tenant PostgreSQL tests for every route family written, not yet run |
| Platform | Durable tenant jobs (outbox + Celery), emergency stop, feature flags, scoped cache | Implemented; awaiting first CI run | Unit tests pass; 6 PostgreSQL tests written, not yet run; Celery not run against a real broker |
| Knowledge | Source ingestion (URL crawl, GitHub, text, files), SSRF guard, chunking, hybrid full-text/pgvector retrieval | Implemented; live PostgreSQL pass | 56 unit tests; live knowledge tests passed locally on PostgreSQL 18.7 (2026-12-23) |
| Agents | Agent runtime (versioned profiles, bounded steps, tool grants, emergency stop) | Implemented; live tests in progress | 24 unit tests pass; live tests being fixed |
| Content | Content Agent, deterministic QA (claims/evidence, banned patterns, duplicates), versions, approvals | Implemented; live tests in progress | Unit tests pass; live tests being fixed |
| Publishing | Encrypted secret store, Mastodon OAuth + Bluesky app-password connections, scheduled publishing, metrics | Implemented; live tests in progress | 39 unit tests pass; 12 live failures being fixed |
| Campaigns | Campaigns, plan slots, Marketing Director strategy, autonomous cycle (manual/assisted/autopilot) | Implemented; live tests in progress | 20 unit tests pass; live tests being fixed |
| Intelligence | Market/audience/competitor/SEO research agents with sourced findings; optional SearXNG | Implemented; live tests in progress | 19 unit tests pass; live tests being fixed |
| Email | Double opt-in, immutable suppression, RFC 8058 unsubscribe, SMTP campaigns, consented imports | Implemented; live tests in progress | 14 unit tests pass; live tests not yet run |
| Leads | Consent-gated leads pipeline, contact export/erasure | Implemented; live tests in progress | Unit tests pass; live tests not yet run |
| Analytics | Cookieless first-party analytics, aura.js, tracked links /l/{slug}, rollups, insights | Implemented; live tests in progress | 20 unit tests pass; live tests being fixed |
| Billing | Stripe adapter (Paddle skeleton), webhooks, trial/grace/suspend/downgrade lifecycle | Implemented; live tests in progress | 16 unit tests pass; live tests not yet run; no live Stripe test |
| Platform | Platform admin API (CLI-granted roles, metadata only), owner-approved support access, announcements | Implemented; live tests in progress | Unit tests pass; live tests not yet run |
| Agents | Specialized agent orchestration and permission boundaries | Planned | None |
| AI Gateway | Ollama, OpenAI-compatible, Anthropic and fake connectors; gated routing, retries, circuit breaker, failover | Implemented; awaiting first CI run | 38 unit tests with mocked HTTP pass; PostgreSQL and live Ollama tests written, not yet run; no queue/streaming API |
| AI Governance | Fail-closed zero-cost mode, classification gates, redaction, `ai.requests.monthly` metering, request ledger | Implemented; awaiting first CI run | Router/spend/redaction unit tests pass; ledger isolation tests written, not yet run |
| Intelligence | Market, audience and competitor research | Planned | None |
| Campaigns | Strategy, objectives, scheduling and lifecycle | Planned | None |
| Content | Text, SEO, graphics, audio and video workflows | Planned | None |
| Publishing | Policy-controlled channel integrations | Planned | None |
| Email | Consent-based newsletters and suppression handling | Planned | None |
| Leads | Legitimate lead lifecycle and customer records | Planned | None |
| Analytics | Metrics, attribution and optimization recommendations | Planned | None |
| Growth view | Analytics > Growth funnel and business metrics from recorded events only; platform "AURA business" counts | Implemented | `docs/ANALYTICS.md`; 2 unit tests, 6 live PostgreSQL tests, 5 frontend tests pass locally |
| Safety | QA, claims validation, approvals and emergency stop | Planned | None |
| Operations | API liveness/readiness and Compose service health | Implemented | 3 API tests pass; container execution unavailable |
| Operations | Structured logs, request IDs, Prometheus metrics, rate limits, security headers, Caddy TLS, backup scripts | Implemented; awaiting first CI run | 25 platform unit tests pass; Compose, Caddy and backup scripts unexecuted (no Docker) |
| Operations | Tenant-scoped object storage (local/S3) and ClamAV scanning | Implemented; awaiting first CI run | Adapter and ClamAV protocol unit tests pass; no upload/download HTTP routes yet |
| Operations | SaaS/self-hosted/enterprise deployment profile configuration | Implemented | Configuration tests pass; feature-flag service not implemented |
| Operations | Alembic migration and separated database roles | Testing | Offline SQL render and static role tests pass; live Compose run unavailable |
| Interface | Responsive operator-console foundation shell | Implemented | TypeScript check and production build pass; no browser accessibility review |
| Interface | Accessible light/dark operator console (18 modules, honest unavailable states) | Implemented; awaiting first CI run | Type check, build and 7 Vitest tests pass; no browser or accessibility audit yet |

## AI provider compatibility matrix

No connector is implemented or verified. “Conditional” means official support exists only for eligible accounts, applications or deployment types and must be revalidated before implementation.

| Provider/route | Required authentication | Compatibility target | Implementation status | Verification | Known limitations |
|---|---|---|---|---|---|
| OpenAI ChatGPT plan | Official Sign in with ChatGPT OAuth/SDK | Conditional | Not started | Documentation research only | Eligibility and inference scopes apply; commercial/hosted availability may require approval; no access to ChatGPT conversations |
| OpenAI API | Official API/project credential | Supported target | Not started | Not tested | Separately metered/billed from normal ChatGPT subscription usage; model access varies |
| Claude subscription | Official Claude/Agent SDK subscription sign-in | Conditional | Not started | Documentation research only | Account, plan and workload restrictions apply; API-key presence can change the billing path |
| Anthropic API | Developer API key or supported workload identity | Supported target | Not started | Not tested | Workspace scope, rate limits, billing and credential precedence apply |
| Google Gemini API | Official Google credential mechanism | Supported target | Not started | Not tested | Product/API selection, quotas, regional availability and billing need validation |
| Ollama | Local endpoint configuration | Core fallback target | Not started | Not tested | Local hardware, model availability, context size and capability vary |
| AEGIS/private AI | Owner-approved documented service authentication | Contract required | Blocked | No interface supplied | API schema, auth, models, privacy guarantees and health semantics are unknown |
| Custom OpenAI-compatible API | Endpoint's supported credential | Adapter target | Not started | Not tested | “Compatible” APIs differ in streaming, tools, errors, usage and model discovery |
| Future providers | Versioned connector contract | Extension target | Not started | Not tested | Connector conformance suite must pass |

Every provider must be tested for authentication, model discovery, basic/streaming generation, structured output and tools where claimed, usage accounting, rate limiting, timeout, retry, failover, credential expiry/revocation, privacy policy enforcement and cost-limit behavior before its status can become Verified.

### Compatibility research references

Reviewed 2026-12-22. These sources establish design targets only and must be rechecked during implementation:

- [OpenAI Sign in with ChatGPT quickstart](https://developers.openai.com/siwc/quickstart)
- [OpenAI API and ChatGPT billing separation](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)
- [Anthropic authentication](https://platform.claude.com/docs/en/manage-claude/authentication)
- [Claude Agent SDK with a Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

