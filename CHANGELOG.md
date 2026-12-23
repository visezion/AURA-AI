# Changelog

All notable project changes are recorded here. The project has not yet published a release.

## 2026-12-23 — worker-loss recovery (ADR-055)

### Fixed
- Background agent work now survives a worker restart. `docker compose restart worker` no longer strands research runs in `running`: `worker` has a 300 s `stop_grace_period` (beat 15 s), running jobs heartbeat so a lost worker is detected in about 4 minutes instead of 15, a lost `research.run` is retried once on a fresh agent run (`<key>:retry1`), and a second loss, or any lost `agent.run`, settles the run as `failed` / `interrupted` with its quota reservation released and an audit event. Migration `20261231_0030` extends `sweep_stale_jobs`.

## 2026-12-23 — executive growth view

### Added
- Analytics > Growth (`/analytics/growth`): acquisition funnel and business metrics for the current workspace with a product filter and a 7/30/90-day period, from `GET /tenants/{t}/workspaces/{w}/growth/summary` (viewer role can read). Computed only from recorded events (website visitors, tracked-link clicks, signup-form prospects, lead stages, campaigns, posts, channels, AI usage, agent runs). Trial, activated, paying, retained customers and revenue are explicitly "Not tracked" with a how-to; rates appear only when both sides are real and the denominator is above zero.
- Platform admin "AURA business" tab (`GET /admin/business-summary`, migration `20261231_0027`): organization, workspace, member and subscription-state counts via a SECURITY DEFINER function; beta requests, revenue and per-organization activity are listed as not tracked.
## 2026-12-23 — private beta program

### Added
- Public private-beta waitlist: `/beta` page and `POST /api/v1/public/beta` (name, work email, company, website, interest, versioned consent text, honeypot, per-IP rate limit, Origin allow-list, one row per email). Platform-level table `beta_requests` (no tenant, no runtime grant; SECURITY DEFINER functions only), migration `20261231_0026`. Double opt-in email when `AURA_PLATFORM_MAIL_*` is configured; otherwise requests are stored `unconfirmed` and the form says so. Applicant self-erasure link; admin export and erase.
- Platform Admin > Beta requests (approve/decline with note, erase) and Feedback tabs. Approval records the decision only (no invitation flow invented; see `docs/BETA.md`).
- In-app feedback and issue reports: user menu "Send feedback" dialog and Settings > Feedback; types feedback/bug/feature_request, optional severity and page; tenant-owned (`feedback_reports`, forced RLS), included in the tenant export; status new > triaged > resolved with tenant and platform audit events. Platform admins see metadata only unless a support-access grant is approved.
## 2026-12-23 — agent performance scorecards

### Added
- Per-agent scorecards for the AI workforce: `GET /tenants/{t}/workspaces/{w}/agent-performance?days=&product_id=` (viewer and above) and Settings > AI workforce. Completion, failure and blocked rates, run time median/p90, steps, tokens, cost (with estimate flag), model mix, content QA outcomes, human approvals, published assets and tracked clicks, each "Not recorded" when the data is not recorded, with a previous-period trend and deterministic advisory suggestions that never change policy, credentials, billing, routing or prompts. No migration. See `AGENT_PERFORMANCE.md`.
## 2026-12-31 — marketing experiments

### Added
- Experiments (migration `20261231_0028`, `docs/EXPERIMENTS.md`): compare 2 to 4 variants, each linked to a real tracked link, publication, content asset or email campaign, on a metric AURA records (tracked-link clicks, landing conversion on a goal event, email click rate, email open rate). Pooled two-proportion z-test or an equal-exposure count test, Bonferroni-adjusted against the control, confidence intervals shown, "insufficient data" below the minimum sample. A winner is declared only when the stopping condition (end date, or minimum sample with the end date as cap) is met; the beat task `aura.sweep_experiments` marks running experiments `ready_to_conclude` and freezes the result without applying any change. Concluding records a documented decision only. Included in tenant export and cascade deletion.
- Console: Campaigns > Experiments tab with list, create dialog, and detail with live results and frozen decisions.

## 2026-12-23 — zero-click local AI, working local brain

### Added
- Self-hosted deployments give every organization without an AI provider a "Local AI (Ollama)" provider automatically, with models and context windows discovered from the bundled Ollama (`AURA_AI_BUNDLED_LOCAL_BRAIN_URL`, migration `20261231_0025`, ADR-052). New organizations are provisioned by a Celery task, existing ones by `python -m app.cli provision-local-brain` (run by `deploy-selfhost.sh`, non-fatal) and a 10-minute sweep. Organizations that already have or once had a provider are never touched.

### Fixed
- The free local brain works on the self-hosted server: the Ollama preset defaults to the bundled container (`http://ollama:11434`) when it is an internal host instead of `localhost` (the backend itself), and the Connections "Use the free local model" button saves the models the probe found installed (the preset lists none).
- Ollama discovery reads each chat model's real context window from `/api/show`, capped at 16K (Ollama allocates `num_ctx` up front), instead of 4096 for every model; research prompts were refused with `context_window_exceeded`.

## 2026-12-23 — simpler console, connections, oversight, social inbox

### Added
- Settings > Connections: one-click "Connect Claude" / "Connect ChatGPT (Codex)" that issues a scoped access token and shows ready-to-paste MCP setup for Claude Code, Claude Desktop and Codex; one-field dialogs to add a Claude or OpenAI API key (optionally allowing paid use with a monthly limit) or the local Ollama model; the Caddy self-host route `/aura-root-ca.crt` serves the public local CA certificate.
- Social engagement inbox (migration `20261230_0022`): Mastodon and Bluesky mentions and replies synced via official APIs, triage, and reply drafts that go through the normal approval pipeline (publications carry the reply reference).
- Oversight (migration `20261230_0023`): agent run list and stats, tenant audit trail with CSV export and retention policy (owner-only, SECURITY DEFINER purge), workspace health with scheduled provider health probes and history.
- Command Center cards: recent agent runs, needs-your-approval, inbox; header health flag only when something needs attention. Campaign autopilot reduced to one switch plus "ask me before publishing" / "publish within limits", with a run log.

- Settings > Connections shows live status per connection (Connected / Set up, idle / Not connected yet) from the MCP client's self-reported name, recorded on the token at `initialize` (migration `20261231_0024`); the setup dialog turns green when the client connects.

### Changed
- Connect Claude setup can no longer be half-run: copied multi-line snippets end with a newline so the last command runs on paste, Claude Code's remove-and-add is a single line followed by `claude mcp list` as a visible check, and creating a new connection retires your earlier tokens of the same kind that never connected.
- Home shows only the AURA Core dashboard; the Workspace details, At a glance and Getting started sections were removed (the Core activity panel, next steps and module nodes cover them). Icon-rail tooltips stay fully hidden until hover.
- Navigation reduced to eight entries (Home, Products, Research, Campaigns, Content, Audience, Analytics, Settings); related pages are tabs; all "Not available yet" placeholder modules removed.
- Mastodon connections request `read:notifications`; existing connections must be reconnected for the inbox.

## 2026-12-23 — AI brains, MCP, liquid-glass console, server drills

### Added
- AI brains (migration `20261228_0020`, ADR-027): encrypted tenant API keys (`secret:<uuid>` references), a provider catalog (Anthropic, OpenAI, Gemini, Mistral, Groq, DeepSeek, xAI, OpenRouter, Together, Fireworks, Perplexity, Azure OpenAI, Ollama, LM Studio, vLLM and any OpenAI-compatible endpoint), per-agent primary/fallback brains and a monthly spend cap.
- Personal access tokens and the AURA MCP server (migration `20261229_0021`, `docs/MCP.md`): `aura_pat_…` workspace tokens (HMAC-hashed, role-capped, scoped, default-deny route policy, audited with `via_token_id`), and `POST /mcp` (stateless Streamable HTTP) with 23 tools. Claude Code, Claude Desktop (via `mcp-remote`), Codex and OpenClaw can now drive AURA using their own official sign-in. AURA never handles Claude or ChatGPT subscription credentials.
- Liquid-glass operator console: design tokens, glass primitives, floating sidebar and header, command palette (Ctrl/Cmd+K), mobile dock, redesigned Command Center, and light and dark themes with measured contrast.
- Cursor pagination with `X-Next-Cursor`, invite `return_to`, CSRF retry; MFA (TOTP required) in the Keycloak browser flow; backup-restore drill and load-test scripts.

### Fixed
- Real local models: agents send a JSON schema for constrained decoding (Ollama `format`), and the output is normalized to the declared model before strict validation.
- Content QA fails any model-written link not found in the product profile or retrieved evidence.
- Access logs and metrics carry the route template instead of `unmatched`.
- Deployment: PG18 data path, Compose v5 `pids` limit, Valkey user, missing `packaging` dependency, bare-IP TLS (`default_sni`), ordered Caddy `route` block so deny rules win, Keycloak script without `awk`, load-test CA permissions.

## 2026-12-23 — production hardening

### Added
- Self-hosted LAN deployment: `docker-compose.selfhost.yml` (Keycloak 26.8.1, Ollama 0.40.24, model pull), production realm template, Caddy `tls internal`, `scripts/ops/deploy-selfhost.sh`.
- Live real-model AI pipeline test (`test_ai_pipeline_live.py`) plus a strict fake-Ollama run of the same scenario.
- OpenAPI export and console route/type contract checks; CI fails on a stale snapshot.

### Fixed
- Agents crashed on any retrieved knowledge chunk (string sanitizer); Ollama `num_ctx` now sent; Content Agent output budget fits small local context windows.
- Security: connect-time SSRF pinning for Mastodon/Bluesky/AI providers/SMTP/embedding, NAT64 guard bypass, SaaS credential-ref confinement, request body limit, invitation binding to verified email, unverified-email squatting, upload authorization order, public email throttling, Stripe signature 500.
- Console contract mismatches (provider health, error codes, idempotency-key rotation, invitation/emergency-stop shapes, content/campaign/product/email edge cases).
- Security round 2 (migration `20261227_0019`): Mastodon OAuth state bound to the initiating browser, presigned upload checksum and short TTL, reactivation restores only platform-suspended workspaces, per-IP `/l/` throttle, timestamped replay-proof email webhook signatures (breaking for webhook senders: sign `timestamp.body`), SearXNG connect-time pinning.
- Deterministic `subscription_events` order; campaign end date and audience notes can be cleared.

## 2026-12-23 — Rounds 1–2 (knowledge → billing)

### Added

- Knowledge ingestion and hybrid retrieval (`20261225_0011`), agent runtime + Content Agent + QA/approvals (`0012`), encrypted secret store + Mastodon/Bluesky publishing + metrics (`0013`), campaigns + Marketing Director cycle (`20261226_0014`), research agents + SearXNG profile (`0015`), consent-based email and leads (`0016`), first-party analytics and tracked links (`0017`), billing lifecycle + platform admin (`0018`).
- Console: Knowledge tab, Content Studio, Publishing Calendar, Channels, Analytics.
- Local live PostgreSQL testing without Docker (`scripts/dev/run-live-tests.ps1`).

### Fixed

- Publishing imported the content module from the wrong path (every publish would fail closed) and omitted audited `mark_*` arguments.

## 2026-12-23 — parallel delivery (merged locally, awaiting CI)

### Added

- AURA-017: Valkey sessions with idle/absolute timeouts, rotation, per-identity cap, revoke-all, nonce check, `__Host-` cookie in production, login rate limiting, platform `security_events` log, first-login `provision_platform_user`, and an `e2e-identity` Playwright/Keycloak CI job (migration `20261224_0007`).
- AURA-018: shared `request_identity` dependency; organization onboarding with first-owner bootstrap; workspace, member and invitation lifecycle; product get/update/archive/restore with optimistic versions; product profiles; owner-only tenant export; `app.cli bootstrap-plan` community plan (migration `20261224_0008`).
- AURA-008/010: `app/gateway` contracts, Ollama/OpenAI-compatible/Anthropic/fake connectors, gated deterministic router, fail-closed zero-cost mode, redaction, `env:AURA_AI_KEY_*` credential broker, retries, circuit breaker, failover, `ai.requests.monthly` metering and metadata-only request ledger; `docs/AI_GATEWAY.md` (migration `20261224_0009`).
- Platform runtime: outbox jobs with Celery worker/beat, emergency stops, feature flags, tenant-scoped cache keys, local/S3 storage with ClamAV scanning, JSON logs, request IDs, Prometheus metrics, rate limiting, security headers, Caddy TLS overlay and backup/restore scripts (migration `20261224_0010`). ADR-015, -016, -017, -025 and -026 recorded.
- Operator console: router, React Query, design system, light/dark theme, accessible dialogs/toasts, onboarding, products, settings (workspaces, members, invitations, AI providers/policy, emergency stop) and invitation acceptance.

### Fixed

- Corrected stale status statements in README, ARCHITECTURE, ROADMAP, PROJECT and HANDOVER.
- Aligned console enums and AI/emergency-stop calls with the backend; every console mutation now sends an `Idempotency-Key`; updating a provider without a credential reference keeps the stored one.
- `npm run check` now type-checks the app (`tsconfig.app.json`); the previous command checked no files.

## 2026-12-22

### Added

- Added SQLAlchemy tenant models and the initial Alembic organization/workspace/membership migration.
- Added a restricted `aura_runtime` role, separate `aura_app` login provisioning and enabled/forced tenant RLS policies.
- Added transaction-local tenant/workspace context and composite tenant/workspace constraints.
- Added four PostgreSQL isolation integration tests and a PostgreSQL CI service.
- Added a one-shot Compose migration service so the long-running backend does not receive the database owner URL.
- Corrected the PostgreSQL integration fixture lifetime after CI detected asyncpg engine reuse across pytest event loops.
- Verified the initial tenant database-isolation boundary with all 15 backend tests passing against PostgreSQL in GitHub Actions run `51124680345`.
- Added a provider-neutral OIDC verification kernel, protected identity endpoint, fail-closed configuration and a pinned Keycloak 26.8.1 CI proof.
- Documented the separation between external identity proof and AURA-owned membership/RBAC authorization.
- Verified the pinned Keycloak 26.8.1 token and JWKS integration in GitHub Actions run `51134699250`.
- Added stable OIDC issuer/subject mapping, baseline membership roles and a default-deny tenant authorization evaluator.
- Verified baseline membership authorization, permission denial and cross-tenant denial in GitHub Actions run `51145278902`.
- Added versioned plans and entitlements, tenant overrides, atomic quota reservations and an idempotent append-only usage ledger.
- Verified the entitlement/usage kernel, including cross-tenant denial and concurrent last-capacity allocation, in GitHub Actions run `51269203467`.
- Added the first authenticated product-registration slice with workspace ownership, RLS, idempotent entitlement metering and append-only audit events.
- Verified product registration and its application/database cross-tenant denial paths in GitHub Actions run `51270758451`.
- Added a server managed browser OIDC session shell with PKCE, one-use state, HTTP-only cookie and GUI sign-in/out controls; live human flow remains in testing.
- Connected product registration to browser sessions with Origin and CSRF enforcement, and added an explicit tenant/workspace registration form.
- Added authorized workspace discovery and a tenant-scoped product list to the Products GUI.

- Rebaselined AURA AI as a SaaS-first multi-tenant platform supporting cloud SaaS, self-hosted and private-enterprise profiles.
- Added permanent tenancy, data-model, billing, infrastructure, API, compliance, operations, disaster-recovery and release documents.
- Added validated deployment-profile configuration with public registration and billing disabled by default.
- Added organization/workspace ownership, forced-RLS, entitlement, usage-metering, object-storage and webhook security requirements.
- Recalculated the roadmap as 16 weighted SaaS phases totaling 100%.

### Changed

- Added a follow-up tenant RLS migration so an unset transaction-local tenant setting is treated as no tenant context instead of an invalid UUID.

- Superseded ADR-003's single-organization MVP with ADR-018 SaaS-first multi-tenancy.
- Reordered immediate implementation work so tenant isolation, identity and entitlements precede product and AI-provider features.

- Added the FastAPI foundation with liveness/readiness endpoints and automated health tests.
- Added the responsive React/TypeScript Command Center foundation shell.
- Added pinned Dockerfiles and Compose overlays for PostgreSQL/pgvector, Valkey, backend and frontend services.
- Added GitHub Actions checks, repository instructions, quick-start documentation and a third-party license inventory.
- Added the system context, trust boundaries, domain model, measurable requirements, data classification and initial threat model.
- Accepted the initial tenancy, core stack, workflow, knowledge, deployment and AI governance decisions with explicit production gates.

- Established the AURA AI project vision and continuity instructions.
- Added roadmap, progress, architecture, feature, task, security, testing, decision, handover and deployment documentation.
- Defined verified-only progress accounting; current verified completion is 0%.
- Added multi-provider AI Gateway requirements, intelligent model routing, automatic failover, provider health, queues and evaluation.
- Added official subscription/API authentication separation, privacy-aware routing and strict zero-additional-cost requirements.
- Added a provider compatibility baseline for OpenAI, Anthropic, Gemini, Ollama, AEGIS/private servers and OpenAI-compatible endpoints.

