# Product readiness and commercialization gap audit

Audit date: 2026-12-23. Branch `worktree-agent-a466d5693f35e2ebf` (base `a4138dd`). Scope: repository and local test evidence only. The production/LAN server and any third-party account were not accessed.

Status legend: **Verified** (recorded passing test or command, cited), **Implemented-unverified** (code exists, no passing test against the real dependency), **Partial**, **Missing** (no code), **Blocked** (needs an owner account or server).

## 1. Checks run in this audit

| Check | Command (from repo root) | Result |
|---|---|---|
| Backend unit | `backend`: `.venv\Scripts\python.exe -m pytest -q` | 489 passed, 166 skipped (live PostgreSQL, Keycloak, Ollama, e2e skip without services), 190 s |
| Lint / format | `ruff check .`; `ruff format --check .` | All checks passed; 256 files already formatted |
| Backend live (PostgreSQL 18, fresh DB, aura_test_app role, RLS forced) | `.venv314` pytest -q tests with the two `AURA_TEST_*_DATABASE_URL` vars and `AURA_RATE_LIMIT_ENABLED=false` | 650 passed, 5 skipped, 2 warnings in 531.7 s (Python 3.14; skips are Keycloak/Ollama/Valkey/e2e needing services; rate limiting disabled as documented). Note: this run includes the unit tests, so it supersedes the 489/166 count for the live-capable modules |
| Frontend types + API contract | `npm run check` | Pass: 178 API call variants matched OpenAPI; 77 types compared with backend schemas |
| Frontend tests | `npx vitest run` (from `frontend/`) | 11 files, 97 tests passed |
| Frontend build | `npm run build` | Pass (one rolldown "module level directive" warning, harmless) |
| Unauthenticated route probe | TestClient over every OpenAPI path with no credentials | 184 operations return 401, 2 return 403; only public-by-design routes answer otherwise (see 3.8) |

Note: docs claim "48 Vitest tests" and "434 unit passed"; current counts are 97 and 489 and the docs are stale (P2).

## 2. Brief vs reality

| # | Brief item | Status | Evidence | Fix needed |
|---|---|---|---|---|
| 1 | All AI agents work | Partial | Agents implemented: content, marketing director, research (market/audience/competitor/SEO). Live suite covers them with the fake/Ollama gateway; real `qwen2.5:3b` run on the server (TESTING.md L22 "Real-model E2E"); research blocked then fixed. `FEATURES.md` still lists "Specialized agent orchestration" as Planned | Run each agent against the real model on the server after the latest build and record it; reconcile the stale FEATURES.md rows |
| 2 | Subscription AI via official methods | Missing (designed) | ADR-053 is "proposed"; `backend/app/gateway/connectors/anthropic.py:4` states subscription access is NOT implemented. Today plan-funded AI only works through the user's own Claude/ChatGPT client calling AURA's MCP server (real Claude Code bridge connected, TESTING.md L37) | Owner decision on ADR-053; then build the isolated "subscription worker" (self-host single owner only) |
| 3 | Local + API providers | Verified (local/OpenAI-compatible/Anthropic via mocks) | Ollama discovery, bundled local brain (7 unit + 7 live tests); catalog in `gateway/catalog.py`; OpenAI, Anthropic, Azure connectors tested with mocked HTTP only | Real-key smoke for OpenAI and Anthropic -> Blocked: needs owner API keys |
| 4 | Agents research / plan / execute | Implemented-unverified end to end | Campaign autonomous cycle (manual/assisted/autopilot) passes live tests with fake gateway; no recorded real-model autopilot cycle to a real publish | Server run: real brain + autopilot + test Mastodon/Bluesky account |
| 5 | Mastodon / Bluesky publishing | Blocked on external account | `publishing/providers.py` plain-httpx clients with OAuth/app-password, SSRF guard (`publishing/netguard.py`), idempotent executor; 39 unit + live tests use fakes. TESTING.md L22: "Not covered: publishing to Mastodon/Bluesky" | Owner supplies a throwaway Mastodon/Bluesky account; run one connect + publish + metrics sync and record it |
| 6 | SMTP email | Blocked on external account | `email/transport.py` smtplib with STARTTLS/SSL (security `none` also accepted, L26), double opt-in, suppression, RFC 8058 unsubscribe; unit + live tests with fake transport | Send one real campaign through an owner SMTP relay (or Mailpit in compose) and record it; consider rejecting `security=none` outside dev |
| 7 | Analytics | Partial | First-party cookieless `aura.js`, tracked links, rollups (live tests pass). No GA/Plausible/search-console import; UI states "nothing is estimated" (`CampaignDetailPage.tsx:348`) | Acceptable for beta; add external analytics only if sold |
| 8 | Campaigns collect real performance data | Implemented-unverified | Metrics sweep every 900 s and engagement sync (`worker/celery_app.py:28-31`) against fake platform payloads. TESTING.md L39: "Not verified: real Mastodon/Bluesky notification payloads, Celery beat running the new sync/purge/probe tasks end to end" | Same real-account run as #5; confirm beat tasks fire on the server |
| 9 | Background automation survives restarts | Partial | Durable outbox + Celery with late acks; server beat/worker logs show sweeps succeeding each minute (TESTING.md L62). No recorded restart/kill drill | Add a drill: queue a job, `docker restart worker beat`, assert completion and no double-publish |
| 10 | GUI reflects real state | Verified (static) | `npm run check` contract: 178 calls match OpenAPI; grep of `frontend/src` (non-test) finds no TODO/coming-soon/lorem, no empty `onClick`, no `href="#"`, no hard-coded KPI numbers; unavailable features show explicit "honest" states | Cross-browser and axe pass still missing (P2) |
| 11 | Tenant isolation | Verified (live) | Forced RLS; per-module cross-tenant denial tests in `tests/integration/test_postgres_*.py`; server restore drill shows 71 forced-RLS tables / 98 policies (TESTING.md L63). Caveat: cache, object storage, worker and search cross-tenant tests are not all separate | Add cross-tenant denial tests for object storage and cache keys explicitly if not present (AGENTS.md requires them) |
| 12 | Security | Partial | Secrets envelope-encrypted (AESGCM `core/secrets.py`); CSRF + Origin checks on browser sessions; SSRF guard documented with a rebinding window (`netguard.py` docstring); deps pinned with `==`; images pinned by tag (not digest); AURA-032 fixed 18 findings. No external pen test; Valkey/ClamAV/SearXNG not exercised in CI locally | Pin images by digest; run `pip-audit`/`npm audit`; egress proxy for SSRF rebinding; independent review |
| 13 | Backups / DR tested | Partial | `scripts/ops/backup-restore-drill.sh` passed on the server in 6 s (TESTING.md L63). DISASTER_RECOVERY.md header still reads "no recovery drill completed"; no off-host copy, object-store restore or timed RTO | Add scheduled off-host encrypted backup, object restore drill, update DR doc |

## 3. Commercialization needs

| # | Item | Status | Evidence | Fix needed |
|---|---|---|---|---|
| 3.1 | Billing, subscriptions, trials, quotas (test mode) | Implemented-unverified; Blocked for Stripe | Stripe adapter (httpx), webhook signature check, trial/grace/suspend sweeper (`billing/`), quotas are Verified (CI run 51269203467). `FEATURES.md`: "no live Stripe test". Paddle is a skeleton (`billing/paddle.py:5`) | Owner Stripe test keys: checkout, webhook, grace, portal; record in TESTING.md |
| 3.2 | Cancellation | Partial | Only via Stripe Customer Portal (`POST /billing/portal`); `cancel_at_period_end` is read. No in-app cancel route | Acceptable if portal enabled for cancel; document it |
| 3.3 | Data export | Partial | `GET /tenants/{id}/export` (`routes/organizations.py:60`), contact export. No object-storage/file export, no async large export | Test export size/limits; include stored files |
| 3.4 | Data deletion / privacy controls | Partial | Contact erasure and suppression exist; no organization/account deletion or retention-purge request flow (grep of routes) | Org deletion request with grace + backup-expiry note (COMPLIANCE.md) |
| 3.5 | Support | Partial | Owner-approved support access and announcements exist; no ticket/contact channel in the console | Add a mailto/support link and status page for beta |
| 3.6 | ToS / AUP / privacy policy | Missing | No acceptance flow, versioned consent or policy pages (grep of frontend/backend); `website/` is separate | Legal text (owner), `terms_accepted_version` on membership, block sign-up until accepted |
| 3.7 | BYO-AI vs Managed-AI models | Partial | BYO keys and bundled local brain with spend cap exist (ADR-027). No managed-AI plan, margin or per-plan token meter beyond `ai.requests.monthly` | Decide commercial model; add plan entitlements for managed tokens |
| 3.8 | Public surface | Verified | Unauthenticated probe: public by design only: health, `/plans`, `/announcements/active`, `aura.js`, collect, unsubscribe/confirm, form subscribe, email webhook, Stripe webhook, OAuth callbacks. Without a DB these return 500 instead of 503 (cosmetic) | Optional: map DB-down to 503 |
| 3.9 | Beta program | Missing | No waitlist, invite-code, feedback or NPS code. Org invitations exist; `registration_disabled` flag gates sign-up | Waitlist + invite-only registration + in-app feedback form |
| 3.10 | Acquisition funnel tracking | Missing (for AURA's own funnel) | Customer-facing analytics exist; none instrument AURA's own landing -> signup -> activation | Use AURA's own `aura.js` on the website and add signup/first-publish events |
| 3.11 | Experimentation | Missing | No A/B or variant code | Defer (P2); campaign UTM comparison is the stopgap |
| 3.12 | Agent performance evaluation | Partial | Agent runs and steps recorded, run reasons in console (`oversight/AgentRuns.tsx`); no quality scoring, acceptance rate or cost-per-outcome | Add approval/edit/reject rates per agent from `approvals` |
| 3.13 | Executive growth dashboard | Missing | Platform admin shows tenants/health/audit (`admin.py`); no MRR, activation, retention, trial conversion | Admin metrics endpoint from `subscriptions`/`usage` + funnel events |

## 4. Static audit findings

- Stubs: no `NotImplementedError` or TODO in `backend/app`; "not implemented" text exists only in connector docstrings (`gateway/connectors/anthropic.py:4`, `gateway/contracts.py:48`) and the Paddle skeleton (`billing/paddle.py:5`).
- Fixed in this audit: a stale "Placeholder" comment in `worker/celery_app.py` beat schedule (the schedules are real).
- Frontend: zero dead handlers, `alert(`/`console.log` or hard-coded stats found in non-test source.
- Dependencies: `backend/requirements.txt`, dev requirements and `package.json` use exact pins; compose images pinned by tag but not digest.
- Fixed in this audit: a `SyntaxWarning` (invalid `"\e"` escape) in `backend/tests/test_browser_session.py:486`; behaviour unchanged (value was already a backslash).

## 5. Prioritized gap list

### P0 - blocks a private beta (10-20 real users)

1. Real-account verification not done: publish to a throwaway Mastodon and Bluesky account, send one SMTP campaign, collect real metrics (needs owner accounts). Action: run the owner-guided script once and record in TESTING.md.
2. Restart-survival drill missing. Action: script `docker restart` of worker/beat mid-job on the server; assert no lost or duplicated publish.
3. Terms of Service / AUP / privacy acceptance missing. Action: owner supplies text; add versioned acceptance at sign-up and onboarding.
4. Invite-only beta gate and feedback path missing. Action: keep `registration_disabled`, issue invitations; add a feedback form and support email link.
5. CI has never run on pushed `main` (PROGRESS.md "Open before calling production verified"). Action: push and fix first-run failures (AURA-020).
6. Off-host encrypted backup and DR doc update. Action: schedule `pg_backup.sh` with off-host copy; correct DISASTER_RECOVERY.md status.
7. Owner platform-admin grant and bootstrap lock still pending (PROGRESS.md). Action: complete per OPERATIONS.md.

### P1 - blocks paid launch

1. Stripe test-mode end-to-end (checkout, webhook, trial expiry, grace, portal cancel) - needs Stripe test keys.
2. Organization/account deletion and retention flow; export including stored files.
3. Managed-AI vs BYO commercial model and per-plan token metering; ADR-053 decision and subscription worker if self-host only.
4. Executive growth dashboard and AURA's own acquisition funnel events.
5. Agent evaluation metrics (approval/edit/reject rate, cost per approved item).
6. Image digest pinning, `pip-audit`/`npm audit` in CI, independent security review, SSRF egress proxy.
7. Real-key OpenAI/Anthropic smoke tests; real Claude Code/Codex MCP client verification.

### P2 - later

Experimentation framework; cross-browser and axe accessibility pass; Paddle adapter; external analytics imports; refresh stale counts in PROGRESS.md/FEATURES.md (many rows still say "Planned" for features that exist); map DB-down errors to 503; reject SMTP `security=none` in production profile.
