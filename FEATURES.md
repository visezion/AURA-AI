# Feature Inventory

Status date: 2026-12-22

The foundation shell is partially implemented. No marketing, agent, provider, authentication or publishing feature exists.

| Area | Feature group | Status | Verification evidence |
|---|---|---|---|
| Platform | Initial organization/workspace database isolation | Verified | CI run `51124680345`: migrations applied and all 4 live PostgreSQL isolation tests passed; non-database tenant scopes remain planned |
| Platform | OIDC identity verification | Verified | Strict local tests plus live Keycloak token/JWKS proof passed in CI run `51134699250` |
| Platform | Baseline RBAC and tenant authorization | Verified | Stable identity mapping plus allow, role-deny and cross-tenant-deny PostgreSQL paths passed in CI run `51145278902` |
| Platform | Plans, entitlements, quotas and usage metering | Verified | Versioned schema, overrides, atomic reservations, idempotent usage commits, exhaustion, concurrency and cross-tenant denial passed in CI run `51269203467` |
| Platform | Billing adapters and subscription lifecycle | Planned | Architecture documented; payment integration intentionally deferred |
| Products | Authenticated tenant/workspace product registration | Verified | Schema, route authentication, entitlement, audit, idempotent replay and application/database cross-tenant denial passed in CI run `51270758451` |
| Products | Brand and audience management | Planned | None |
| Identity | Browser OIDC login and session shell | Testing | PKCE/state/session and CSRF unit tests plus frontend build pass; live human login unverified |
| Products | Browser product registration form | Testing | Authorized workspace selection, session CSRF and entitlement-backed API wired; live interactive flow unverified |
| Products | Authorized workspace discovery and product listing | Verified | Identity-scoped discovery, `workspace:read`, bounded RLS list and cross-tenant denial passed in CI run `51274879584` |
| Knowledge | Authorized source ingestion and grounded retrieval | Planned | None |
| Agents | Specialized agent orchestration and permission boundaries | Planned | None |
| AI Gateway | Provider-neutral connectors, routing, failover and queues | Planned | Requirements documented; no implementation tests |
| AI Governance | Budgets, zero-cost mode, privacy routing and centralized usage audit | Planned | Requirements documented; no implementation tests |
| Intelligence | Market, audience and competitor research | Planned | None |
| Campaigns | Strategy, objectives, scheduling and lifecycle | Planned | None |
| Content | Text, SEO, graphics, audio and video workflows | Planned | None |
| Publishing | Policy-controlled channel integrations | Planned | None |
| Email | Consent-based newsletters and suppression handling | Planned | None |
| Leads | Legitimate lead lifecycle and customer records | Planned | None |
| Analytics | Metrics, attribution and optimization recommendations | Planned | None |
| Safety | QA, claims validation, approvals and emergency stop | Planned | None |
| Operations | API liveness/readiness and Compose service health | Implemented | 3 API tests pass; container execution unavailable |
| Operations | Audit logs, monitoring, backups and recovery | Planned | None |
| Operations | Tenant-scoped object storage and malware scanning | Planned | Adapter requirements documented; no implementation |
| Operations | SaaS/self-hosted/enterprise deployment profile configuration | Implemented | Configuration tests pass; feature-flag service not implemented |
| Operations | Alembic migration and separated database roles | Testing | Offline SQL render and static role tests pass; live Compose run unavailable |
| Interface | Responsive operator-console foundation shell | Implemented | TypeScript check and production build pass; no browser accessibility review |
| Interface | Full accessible light/dark operator console | Planned | None |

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

