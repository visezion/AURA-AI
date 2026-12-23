# Architecture Decisions

Status date: 2026-12-22

## Accepted

### ADR-001 — Documentation is the durable project memory

- Status: Accepted
- Date: 2026-12-22
- Context: Work may move between assistants, computers and development environments.
- Decision: Repository documentation and code/test evidence, not conversation memory, define project state. Every session begins by inspecting both and ends by updating the continuity documents.
- Consequences: Handoffs are reproducible, but documentation updates are part of the definition of done.

### ADR-002 — Verification is evidence-based

- Status: Accepted
- Date: 2026-12-22
- Context: Proposed features and technologies must not be confused with working software.
- Decision: Only successful documented tests can produce Verified status or contribute to the verified completion percentage.
- Consequences: Progress reporting remains conservative and auditable.

### ADR-003 — Initial tenancy is one organization with product isolation

- Status: Superseded by ADR-018 on 2026-12-22
- Previous decision: Deploy one organization per instance initially.
- Reason: The approved SaaS requirements mandate multi-tenancy from the first database and application design.

### ADR-004 — Modular monolith with FastAPI, React and PostgreSQL

- Status: Accepted
- Decision: Use Python 3.14/FastAPI, React/TypeScript/Vite, SQLAlchemy/Alembic and PostgreSQL/pgvector. Use ports/adapters and separate workers without premature microservices.
- Consequence: The required stack remains container-portable and dependencies are pinned.

### ADR-005 — Celery and Valkey begin as task execution, not proof of workflow durability

- Status: Accepted with validation gate
- Decision: Use Celery/Valkey for queued work and Celery Beat for schedules. Persist business workflow state and idempotency in PostgreSQL. Do not claim durable orchestration until crash/restart behavior is tested.
- Consequence: LangGraph may coordinate agent state, but neither LangGraph nor Celery is the system of record.

### ADR-006 — Provenance-first hybrid knowledge model

- Status: Accepted for initial design
- Decision: Store source metadata, revisions, chunks and claim links relationally; use PostgreSQL full-text search plus pgvector under mandatory organization/product filters.

### ADR-007 — Environment secrets locally, pluggable secret broker in production

- Status: Accepted with production gate
- Decision: Local development may inject secrets from an ignored `.env`. Application records store opaque references. Production requires an encrypted secret backend before live credentials are allowed.

### ADR-008 — Single-host Compose is the initial deployment profile

- Status: Accepted and extended by ADR-018
- Decision: Support Ubuntu 24.04 LTS with Docker Compose first for SaaS, self-hosted and dedicated-enterprise profiles. Keep internal services private; terminate TLS at a reverse proxy; scale only from measured need.

### ADR-009 — Typed, versioned agent tool contracts

- Status: Accepted in principle
- Decision: Agents receive schemas and scoped tool grants, never arbitrary host access or raw credentials. External content is always untrusted data.

### ADR-010 — AI Gateway is the exclusive provider boundary

- Status: Accepted in principle
- Decision: All model calls use a versioned connector contract with capability declarations, normalized errors, health and usage evidence. Provider extensions are explicit.

### ADR-011 — Routing uses mandatory gates before deterministic scoring

- Status: Accepted in principle
- Decision: Security, classification, residency, capability and spending eligibility are filters. Eligible routes are scored by versioned policy with an auditable explanation.

### ADR-012 — Zero-additional-cost mode fails closed

- Status: Accepted
- Decision: Any route with unknown allowance, possible overage or pay-as-you-go billing is ineligible. Approved local/private capacity is the terminal fallback.

### ADR-013 — Provider identities and billing routes remain distinct

- Status: Accepted
- Decision: OAuth subscription access, API credentials and workload identities are separate connector modes with separate telemetry and revocation. Browser sessions are never collected.

### ADR-017 — Exact AI Gateway schemas and score weights

- Status: Accepted (contract version 1.0, routing policy version `2026.12-v1`)
- Decision: The normative schemas, error taxonomy, gate order, scoring weights and connector conformance checklist are defined in `docs/AI_GATEWAY.md` and implemented in `backend/app/gateway/`. Weight sets and the contract are versioned; any change bumps `ROUTING_POLICY_VERSION` or `CONTRACT_VERSION` and is recorded in the route explanation of every request.
- Consequence: Subscription-OAuth routes (ChatGPT/Claude plans) and AEGIS remain unimplemented extension points; zero-additional-cost mode admits only local capacity or freshly verified prepaid allowance.

### ADR-018 — SaaS-first multi-tenancy

- Status: Accepted
- Decision: Organization is the tenant, isolation, customer and billing boundary. Workspaces are tenant-owned operational subdivisions. The initial shared database uses mandatory tenant identifiers and defense-in-depth isolation; self-hosted and private-enterprise profiles use the same core contracts.
- Consequence: Tenant isolation, entitlement and metering concerns precede product and AI feature implementation.

### ADR-019 — PostgreSQL RLS is a mandatory secondary isolation control

- Status: Accepted; initial organization/workspace/membership boundary verified
- Decision: Tenant tables use explicit predicates plus enabled/forced RLS. The runtime role is a non-owner `NOBYPASSRLS` role. Tenant context is transaction-local and missing context denies access.
- Consequence: Migrations require policy and cross-tenant conformance tests, including connection-pool reuse and constraint leakage.

### ADR-020 — Authentication is externalized; authorization remains in AURA

- Status: Accepted; verification kernel implemented
- Decision: Use standards-based OIDC for authentication and Keycloak 26.8.1 as the pinned default self-hosted proof target. Other deployment profiles may use an approved OIDC provider. AURA owns memberships, roles, permissions, tenant/workspace context, entitlements and audit decisions.
- Consequence: Identity-provider groups or claims cannot directly replace application authorization.

### ADR-021 — Plans, entitlements and metering are provider-neutral domain services

- Status: Accepted
- Decision: Versioned plans and tenant overrides drive backend entitlement decisions. Usage enters an idempotent ledger. Payment collection is a later adapter using provider identifiers and verified webhooks; card data is never stored.

### ADR-022 — Object storage is an abstract tenant-scoped port

- Status: Accepted in principle
- Decision: Use local filesystem only for development and an S3-compatible adapter in production. Tenant paths/policies, signed operations, retention, metering, malware scanning and backup are mandatory capabilities.

### ADR-023 — Deployment capabilities use server-side configuration and feature flags

- Status: Accepted
- Decision: Cloud SaaS, self-hosted and private enterprise share artifacts. Registration, billing, platform administration, domains and integrations are selected by validated server configuration and audited feature flags; security controls are not client-toggleable.

### ADR-015 — SeaweedFS is the default self-hosted S3 backend; the port stays provider-neutral

- Status: Accepted (2026-12-24); runtime verification pending
- Decision: Production-capable deployments use the S3 adapter of the ADR-022 storage port against any S3-compatible service. The Compose `storage` profile ships SeaweedFS (Apache-2.0) as the recommended self-hosted default. MinIO (AGPLv3, community edition feature-reduced) and Garage (AGPLv3) are not bundled: they are used only over the network API and are not linked, but AGPL network-service obligations complicate redistribution of a commercial image set. Managed S3 or Ceph RGW remain valid. The local filesystem adapter is for development and single-host self-hosted use; cloud SaaS refuses it.
- Consequence: Keys are server generated as `t/{tenant}/w/{workspace}/o/{random}`; objects are unservable until a malware verdict of `clean`; presigned URLs live at most 15 minutes. boto3 is pinned. Bucket policy must deny public access; backups use `infrastructure/backup/objects_backup.sh`.

### ADR-016 — Caddy terminates TLS with automatic certificates

- Status: Accepted (2026-12-24); not yet exercised against a public domain
- Decision: Use Caddy 2 (Apache-2.0) in `docker-compose.prod.yml` for TLS, HTTP/3, request-body limits and header hygiene. It overwrites `X-Forwarded-For`, hides `/metrics` and `/docs`, and is the only published service. Traefik/nginx remain replaceable because the API trusts only the rightmost forwarded address and only when `AURA_RATE_LIMIT_TRUST_FORWARDED_FOR` is set.
- Consequence: Per-tenant custom domains need a later on-demand TLS design with ownership verification.

### ADR-025 — Feature flags are config defaults plus audited database rows

- Status: Accepted (2026-12-24); minimal implementation
- Decision: A `feature_flags` table holds platform rows (null tenant, owner-role written) and tenant overrides. Resolution is tenant row, platform row, `AURA_FEATURE_FLAG_DEFAULTS`, then off; any evaluation error returns off. Tenant changes write audit events. Flags never gate security controls (authentication, RLS, rate limits, emergency stops). No external flag service is required.

### ADR-026 — Durable jobs use a PostgreSQL outbox with Celery as transport

- Status: Accepted (2026-12-24); crash/restart validation pending (ADR-005 gate remains)
- Decision: The `jobs` table is the system of record; Celery messages carry only identifiers. Rows commit before publishing; a Beat sweeper re-publishes stale queued jobs and recovers jobs stuck running after a worker loss. Execution claims the row atomically, honors emergency stops (fail closed), enforces a per-tenant Valkey concurrency cap, and retries with bounded exponential backoff before dead-lettering.

### ADR-014 — Interim secret store: envelope encryption in PostgreSQL (AURA-023)

- Decision: Integration credentials (channel tokens, OAuth client secrets) are stored in the tenant-scoped, forced-RLS `encrypted_secrets` table using envelope encryption: a random AES-256-GCM data key per secret, wrapped by an AES-256-GCM master key chosen by `key_id` from `AURA_SECRETS_MASTER_KEYS` / `AURA_SECRETS_ACTIVE_KEY_ID`. AAD binds tenant id, secret id and purpose. Rotation is `python -m app.cli rotate-secrets` (re-wraps data keys only). Production fails closed without keys; development uses a loud ephemeral key. Secrets are internal-only and never returned over HTTP, logged or audited.
- Consequence: no mandatory commercial service. The `KeyWrapper` port (see `app/core/secrets.py`) allows a later Vault Transit or cloud KMS adapter without schema change. Master keys live in the deployment environment, so compromise of the app host exposes them; Vault/KMS remains the recommended upgrade for regulated deployments.

### ADR-027 — Tenant-owned AI provider keys use `secret:<uuid>` references on the envelope secret store

- Decision: The console may send a provider API key once (write-only). It is sealed with the ADR-014 store (purpose `ai_provider_api_key`, AAD binds tenant and secret ids) in the same transaction as the provider row; `credential_ref` becomes `secret:<uuid>`. Clients can never supply a `secret:` reference. Keys are decrypted just before a gateway call inside a tenant-scoped transaction and exposed to connectors only through a per-call context scope. `env:` references stay for self-hosted operators with the existing SaaS namespace rule. Deleting a provider deletes its secret; rotation re-seals in place.
- Consequence: no commercial service or restart is needed to add Claude or OpenAI. A compromised app host still exposes master keys (ADR-014 limitation). Per-agent assignments (primary plus up to three fallbacks) and a monthly spend cap are routing inputs only: every policy gate still applies.

### ADR-052 — Zero-click bundled local brain, provisioned once per organization

- Decision: When `AURA_AI_BUNDLED_LOCAL_BRAIN_URL` is set (self-host compose sets `http://ollama:11434`) and the host passes the provider network policy (never on `cloud_saas`), every organization with no AI provider gets a "Local AI (Ollama)" provider (preset `ollama`, `local_no_incremental_cost`, locality `local`, idempotency key `bundled-local-brain`) with models and real context windows discovered from the runtime. New organizations are enqueued from `create_organization` (best effort, 2 s bound); a 10-minute beat sweep and `python -m app.cli provision-local-brain` (run by `deploy-selfhost.sh`) cover existing organizations and lost hints. An unreachable or empty runtime creates nothing and is retried later.
- "Provisioned once" is recorded in `organizations.ai_bundled_brain_provisioned_at` (migration `20261231_0025`), set in the same transaction as the provider insert via an atomic `UPDATE ... WHERE ... IS NULL`, so concurrent callers cannot duplicate it and a provider an admin later deletes is never re-added. An audit event was rejected as the marker because audit rows are purged by retention; a separate table was rejected as heavier than one nullable column. Organizations that already hold any provider are marked and left untouched. Discovery of candidates uses the SECURITY DEFINER function `orgs_awaiting_bundled_brain` (identifiers only); each insert runs in `tenant_transaction` under the runtime role and writes an `ai_provider.bundled_provisioned` audit event (actor: the organization's creator, else an active owner).
- Consequence: no agent routes are pinned; the router uses every eligible provider when an agent has no pin (verified by test). Tenant export is unchanged (the marker is operational, not tenant content) and it is removed with the organization.

### ADR-053 — Do not rebuild on OpenClaw; reach subscriptions through official CLIs behind AURA's gateway (proposed)

- Status: proposed, awaiting the owner (2026-12-23). Full evaluation: `docs/OPENCLAW_EVALUATION.md`.
- Decision: AURA keeps its own agent runtime and AI gateway. Plan-funded AI is added as a "subscription worker" provider: an isolated container running the provider's official headless CLI (Claude Code `claude -p`, Codex CLI), signed in once by the owner, self-hosted single-owner installs only, tools disabled, fail-closed at the plan limit and never switching to paid billing without consent. OpenClaw may later be an optional connector behind the same interface.
- Rationale: Claude plan OAuth no longer covers third-party harnesses such as OpenClaw (April 2026), while Anthropic documents that its own Agent SDK and `claude -p` draw from plan limits; OpenAI plan usage is available directly (Codex CLI; Sign in with ChatGPT for open-source/local apps, interest form for hosted). OpenClaw's Gateway is a single trust boundary, so a multi-tenant SaaS would need one Gateway per customer, duplicating AURA's tested tenancy, policy and audit layers.
- Consequence: no migration of working functionality; hosted SaaS customers keep API keys, the bundled local brain and MCP until a provider approves hosted plan usage.

### ADR-054 — Beta waitlist is platform data; approval records a decision, it does not create accounts

- Status: accepted (2026-12-23).
- Decision: `beta_requests` has no tenant owner (applicants are not members of any organization) and follows the `platform_admins` pattern: no runtime-role grant, SECURITY DEFINER functions that re-check the platform role and write `platform_audit_events`. Public functions can only insert, confirm with a token hash, or erase with a token hash. In-app feedback is tenant-owned with forced RLS; platform admins get metadata via a definer function and content only through an active support-access grant. Approval of an applicant records status, reviewer and note only because the existing invitation path is tenant-scoped and registration is Keycloak-driven. Confirmation email uses an optional platform SMTP sender; tenant SMTP settings are never reused.
- Consequence: the feature works without any mail server (requests stay `unconfirmed`, stated in the UI). Follow-up: invite-on-approval once a platform onboarding organization exists. Detail: `docs/BETA.md`.
### ADR-055 — Worker-loss recovery: heartbeat, one safe retry, settle everything else

- Status: Accepted (2026-12-23); live-tested on PostgreSQL, restart drill on the LAN server pending. Amends ADR-005.
- Problem: a worker SIGKILLed mid-run (Docker's 10 s stop timeout) left `research_runs`/`agent_runs` `running` forever, because the AI handlers are `max_attempts=1`, the sweeper only dead-lettered the job, and handlers refuse to re-execute a run found `running`.
- Decision: (1) `worker` gets `stop_grace_period: 300s` (warm shutdown; bounded runs are 2-16 steps with 120-180 s step timeouts, typically well under 5 minutes; `beat` 15 s). (2) While a handler runs, `execute_job` touches `jobs.updated_at` every `jobs_heartbeat_seconds` (30); the sweeper treats a running job as worker-lost after `jobs_running_stale_seconds` (240, was the 900 s slot TTL), so detection no longer depends on the longest legitimate run. (3) `sweep_stale_jobs` (migration `20261231_0030`) now returns identifiers, type, identifier-only payload, attempts and an outcome (`queued`/`requeued`/`dead_lettered`); requeued jobs are re-published at once. The function never writes domain tables. (4) Handlers may register `on_dead_letter`; the worker runs it per job under that job's tenant/workspace (RLS applies) after either the sweeper or `execute_job` dead-letters it. (5) `research.run` has `max_attempts=2`: on redelivery of a `running` run it settles the interrupted agent run as `failed/interrupted`, creates a fresh agent run with key `<orig>:retry1` (so gateway keys `agent:{run}:{step}` are new, nothing is replayed or double-charged), repoints the research run and executes. If `:retry1` is already used it settles `failed/interrupted`, releases the reservation and audits. `agent.run` stays `max_attempts=1`: callers hold the run id and implementations persist outputs keyed by it, so loss settles `failed/interrupted` (campaign slots then use their own bounded re-request; the console offers a new run). `campaign.cycle` (max 2) is idempotent per cycle key and owns no `running` domain row. Publishing/email handlers are untouched and are never auto-retried by this mechanism.
- Residual risk: if the worker dies between the sweeper's dead-letter update and the settlement, the domain row stays `running` (the job is already terminal); the next run of that job is not redelivered. Detection of a blocked event loop longer than 240 s would cause a false worker-lost; the retry path is safe against that (old run is marked failed).

## Open decisions

| ID | Decision needed | Key questions |
|---|---|---|
| ADR-014b | Vault/KMS key-wrapping adapter | Implement the `KeyWrapper` port for hardened/enterprise profiles |

