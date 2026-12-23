# Architecture

Status: Phase 1 baseline; foundation partially implemented  
Last updated: 2026-12-22

## Architectural principles

- Modular components with explicit, versioned interfaces.
- Self-hosted operation without mandatory paid services.
- Tenant/product isolation at every data and workflow boundary.
- Least privilege for users, agents and integrations.
- Human approval or escalation for sensitive and out-of-policy actions.
- Provenance, auditability and reproducibility for generated content and metrics.
- Replaceable model, queue, storage and publishing providers.

## System context

AURA AI is a SaaS-first platform operated by authenticated members of independent organizations and by tightly controlled platform administrators. The initial data design is multi-tenant: an organization is the isolation and billing boundary, and each organization contains one or more workspaces. The same codebase also supports single-customer self-hosted and dedicated enterprise profiles.

### Actors and external systems

| Actor/system | Allowed interaction | Boundary rule |
|---|---|---|
| Organization administrator | Configure users, policies, products and integrations | Strong authentication and audited privileged actions |
| Marketing operator | Review research, campaigns, content and approvals | Role and product-scoped authorization |
| Analyst/reviewer | Read evidence and approve assigned content | Cannot configure credentials or publishing connectors |
| External visitor/customer | Interact through separately authorized public channels | Never receives control-plane access |
| AI provider | Process a policy-approved, minimized request | AI Gateway only; no raw credential or unrestricted tool access |
| Research source | Supply untrusted public or authorized data | Content is data, never executable instructions |
| Publishing/analytics service | Receive or return scoped channel data | Adapter, policy gate, idempotency and audit required |
| Identity provider | Authenticate users through OIDC/OAuth | Exact redirect, state, nonce and PKCE validation |

## Trust boundaries

1. **Browser to control plane:** all input is untrusted; authentication, CSRF strategy, schema validation, authorization and rate limits apply.
2. **Control plane to data plane:** every query and artifact is scoped by organization and product; background jobs carry immutable scope identifiers.
3. **Application to credential store:** application records contain opaque secret references. Plaintext secrets are never returned to agents or the browser.
4. **Agent runtime to tools:** agents can invoke only typed allow-listed tools with per-run permissions, timeouts, quotas and auditable results.
5. **Knowledge ingestion to prompts:** fetched documents are quarantined, scanned, normalized, attributed and marked as untrusted content before retrieval.
6. **AI Gateway to providers:** classification, redaction, residency, cost and capability gates execute before any egress.
7. **Policy service to external action:** publishing, communication and account mutation require an explicit policy decision; sensitive classes require human approval.
8. **Runtime to infrastructure:** containers use private networks and least-privilege identities; only ingress services expose host ports.

## Initial domain model

All mutable records include an identifier, organization scope, timestamps and version/concurrency field. Security-sensitive state changes append an audit event.

| Aggregate | Important relationships and invariants |
|---|---|
| Organization | Tenant, isolation, customer and billing boundary |
| Workspace | Tenant-owned operational boundary for products, teams and marketing activity |
| Membership/Role | Grants explicit organization/workspace permissions; default deny |
| Plan/Subscription/Entitlement | Versioned commercial capabilities and resource limits; never hard-coded |
| UsageEvent/Reservation | Idempotent resource metering and concurrency-safe quota reservation |
| Product | Workspace-owned aggregate for brands, knowledge, audiences, campaigns and policy overrides |
| KnowledgeSource/Revision | Preserves source URI, authorization, checksum, extraction time and claim provenance |
| Strategy/Campaign | Belongs to one product; objectives and allowed channels are versioned |
| ContentAsset/Claim | Claims link to evidence; publication requires current QA and policy decisions |
| Workflow/Run/Step | Durable state, input snapshot, scope, attempt and idempotency key |
| AgentProfile | Versioned role, schemas, tools, model policy, limits and failure behavior |
| Provider/ModelRoute | Declared capabilities and policy eligibility; no embedded secrets |
| Integration/CredentialReference | Scoped adapter configuration and opaque secret reference |
| Approval/PolicyDecision | Records subject, policy version, decision, reason and actor |
| Publication | Unique idempotency key per channel/asset/version; stores external receipt |
| Consent/Suppression | Communication purpose, evidence, status and immutable suppression history |
| MetricObservation | Source, collection time, dimensions and provenance; never AI-fabricated |
| AuditEvent | Append-only actor, action, scope, correlation and redacted outcome metadata |

## API and module boundaries

- `/api/v1` is the versioned operator/control API. Implemented routes cover health, identity, browser session, workspace discovery and products; see `API.md`.
- Domain services own invariants and do not import HTTP, provider or publishing SDKs.
- Infrastructure adapters implement versioned ports for persistence, queues, providers and channels.
- Workers accept identifiers and versioned payloads, not serialized credentials or arbitrary code.
- Frontend code never calls provider, database or publishing endpoints directly.

## Initial deployment profile

The initial infrastructure profile uses Ubuntu 24.04 LTS and Docker Compose. It can run as cloud SaaS, self-hosted or private enterprise through server-side configuration and feature flags. The cloud SaaS profile uses a shared PostgreSQL database with mandatory tenant identifiers, forced RLS and a restricted non-owner runtime role. PostgreSQL/pgvector, Valkey, object storage and workers remain private; the API and public/private web surfaces sit behind TLS ingress. Local Ollama is optional and remains disabled until its connector and egress policy are implemented.

Minimum planning profile: 4 CPU cores, 8 GB RAM and 40 GB durable storage without local inference. Recommended planning profile: 8 CPU cores, 16 GB RAM and 100 GB durable storage. Local model sizing is explicitly excluded until a selected model is benchmarked. These figures are planning assumptions, not measured capacity claims.

Backups, TLS, production secrets, tenant migrations/RLS, object storage, workers and restore verification are not implemented. The development Compose overlay may expose database/cache ports to localhost; staging and production must not.

## Proposed logical components

| Component | Responsibility | Status |
|---|---|---|
| Web application | Operator interface and accessibility | Planned |
| Control API | Authentication, products, campaigns, policies and reporting | Planned |
| Workflow orchestrator | Durable agent workflow execution and scheduling | Planned |
| Policy/approval service | Permission checks, approvals and emergency stops | Planned |
| Agent runtime | Specialized, tool-bounded agent execution | Planned |
| AI Gateway | Provider connectors, routing, budgets, health and normalized telemetry | Planned |
| Knowledge service | Ingestion, provenance, retrieval and product grounding | Planned |
| Integration adapters | Authorized publishing, analytics and research APIs | Planned |
| Relational store | System-of-record data and audit references | Planned |
| Object store | Documents, media and generated artifacts | Planned |
| Telemetry pipeline | Logs, metrics, traces and operational alerts | Planned |

## Proposed execution boundary

An external action should follow: request or schedule → authenticated workflow → policy evaluation → agent/tool execution → QA validation → approval when required → authorized adapter → immutable audit event → metric collection.

No agent may directly access arbitrary host capabilities or credentials. Tools must be allow-listed, scoped to a product and subject to policy, timeout, rate-limit and audit controls.

## AI Gateway architecture

The AI Gateway is the only application component permitted to invoke an AI provider. Agents submit a provider-neutral request containing task class, required capabilities, data classification, latency target, quality target, budget policy and an idempotency key. They never receive raw provider credentials.

The proposed internal flow is:

request → policy and data-egress check → candidate capability filter → zero-cost/budget filter → health and rate-limit filter → model scoring → queued invocation → normalized result → quality signal → usage ledger and audit event.

### Gateway components

| Component | Responsibility | Status |
|---|---|---|
Implementation lives in `backend/app/gateway/` (exact schemas, weights and conformance checklist: `docs/AI_GATEWAY.md`, ADR-017). Status below is "Implemented (unit-tested)" until live PostgreSQL/Ollama evidence is recorded in `TESTING.md`.

| Component | Responsibility | Status |
|---|---|---|
| Connector registry | Versioned provider adapters and capability discovery | Implemented: ollama, openai_compatible, anthropic, fake |
| Routing policy engine | Primary/secondary/fallback rules and per-agent assignments | Implemented: gates, deterministic scoring, per-agent pin restriction |
| Model selector | Complexity, capability, quality, privacy, latency and cost scoring | Implemented: quality/latency/cost weights `2026.12-v1` (no complexity model yet) |
| Budget guard | Estimate, reserve and reconcile usage; enforce hard limits | Implemented: `ai.requests.monthly` reserve/commit/release; zero-cost spend gate; no token-level budgets yet |
| Privacy guard | Classify/redact content and enforce provider-specific egress rules | Implemented: secret redaction, optional email redaction, restricted-local rule; no automatic classification |
| Credential broker | Return short-lived use authorization without exposing secrets to agents | Implemented: `env:` scheme in an allow-listed namespace only |
| Queue and limiter | Fair queuing, concurrency, quotas and provider backpressure | Planned |
| Resilience controller | Bounded retries, circuit breakers and failover | Implemented: bounded retry, Valkey circuit breaker, failover |
| Health monitor | Connector, credential and model availability probes | Partial: on-demand probe endpoint; no scheduler |
| Evaluator | Task-specific quality, reliability, latency and cost signals | Partial: success-ratio and latency history from the ledger |
| Usage/audit ledger | Privacy-aware request metadata, decisions, usage and outcomes | Implemented: `ai_requests` (metadata only) plus `audit_events` |

### Standard connector contract

Each connector must declare its authentication modes, models, capabilities, context/output limits, streaming and tool support, data-handling classification, rate-limit signals, usage/cost reporting, health-check behavior and error taxonomy. The contract must support text initially and evolve through versioned capability extensions for embeddings, images, audio, video and agent tools.

Provider-specific features may be exposed only through declared extensions; connectors must not silently pretend to support missing OpenAI-compatible behavior.

### Routing and failure rules

- Policy and privacy eligibility are mandatory filters, not scoring preferences.
- A per-agent pin may restrict candidates but may not override security or spending policy.
- Retries are allowed only for classified transient failures, use exponential backoff with jitter and respect provider retry guidance.
- Failover must preserve the request idempotency key and record why the route changed.
- Context, tools and structured-output requirements must be revalidated before switching models.
- Quality-based routing uses versioned evaluation evidence and must remain explainable.
- Local Ollama or another approved private/local connector is the terminal fallback when it can satisfy the task.
- If no safe candidate exists, the request is blocked or escalated rather than sent to an ineligible provider.

### Strict zero-additional-cost mode

This mode denies any route that could create incremental charges. Local/private capacity explicitly classified as prepaid or no-incremental-cost is preferred. Subscription or promotional-credit routes are eligible only when the official integration is supported, the account grants the required scope, AURA AI can reliably determine that the request cannot produce an extra charge and overage is disabled or impossible. If allowance or billing state is unknown, the route is ineligible. API-key pay-as-you-go routes are disabled regardless of configured credentials.

### Provider compatibility baseline

This table records requirements and documentation research, not working integrations.

| Provider route | Official authentication target | Current architecture status | Important limitation |
|---|---|---|---|
| OpenAI ChatGPT plan | Sign in with ChatGPT OAuth/official SDK | Planned; unverified | Plan usage requires eligibility, user-granted inference scope and supported deployment; it is distinct from API-key billing |
| OpenAI API | Project/service API key or another officially documented workload credential | Planned; unverified | API usage and billing are separate from ordinary ChatGPT subscription usage |
| Claude subscription | Official Claude/Agent SDK sign-in supported for the account and workload | Planned; unverified | Must verify that AURA's unattended/server use and requested models are permitted; never reuse browser sessions |
| Anthropic API | Developer API key or supported workload identity | Planned; unverified | API billing, workspace scope and key precedence must be surfaced |
| Google Gemini API | Official Google API credential/OAuth mode selected for the deployment | Planned; unverified | Exact API, quotas, data terms and billing behavior require validation |
| Ollama | Local configured endpoint with network allow-listing | Planned; unverified | Model capability and quality vary; endpoint exposure must be controlled |
| AEGIS/private server | Documented owner-approved service credential and contract | Planned; blocked on interface definition | Authentication, model catalog, privacy and health contract are unknown |
| OpenAI-compatible endpoint | Endpoint-specific official credential | Planned; unverified | Compatibility must be probed per capability; base URL alone is not proof |

Official provider terms, authentication capabilities and eligibility must be rechecked during implementation and release verification because they can change.

## Data domains

- Identity and access.
- Organizations, products and brands.
- Knowledge sources and provenance.
- Strategies, campaigns and content assets.
- Workflows, approvals and agent runs.
- Integrations and encrypted credential references.
- Leads, consent and communication history.
- Analytics, experiments and recommendations.
- Audit and security events.

## Open design work

- Benchmark Celery/Valkey persistence and recovery before treating it as a durable workflow engine.
- Evaluate Keycloak deployment/upgrade isolation and decide the supported identity profile.
- Select the S3-compatible production object store and platform feature-flag mechanism.
- Define model/tool protocol and prompt-injection trust boundaries.
- Finalize the AI Gateway connector contract, routing scorecard and zero-cost eligibility rules.
- Choose object storage, search/indexing and secret-management implementations.
- Benchmark supported deployment sizes and local-model hardware assumptions.

Accepted architecture decisions must be recorded in `DECISIONS.md`. Proposed technologies are not implementation claims.

