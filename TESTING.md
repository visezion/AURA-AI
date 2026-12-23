# Testing

- Latest completed remote baseline: GitHub Actions run `51274879584` passed backend/PostgreSQL, live Keycloak identity, frontend and Compose jobs after workspace discovery and product listing.

Status date: 2026-12-23

## 2026-12-23 worker-loss recovery

- `backend/tests/test_job_recovery_unit.py` (4 unit tests: retry-key rule, handler attempt bounds, compose grace periods) and `backend/tests/integration/test_postgres_job_recovery.py` (5 live tests on local PostgreSQL 18, database `aura_test_recovery`, dropped afterwards): worker loss then sweeper then redelivery retries once and succeeds (new agent run `:retry1`, old run `failed/interrupted`, reservation committed, one gateway request); second loss dead-letters and settles `failed/interrupted` with reservation released and audit; legacy job (max_attempts 5) redelivered after the retry was used settles without executing; `agent.run` loss settles without retry; two tenants lost at once are each settled under their own tenant, a hook handed another tenant's run id is inert, RLS hides it, and the SQL function exposes identifiers only. Command: `AURA_TEST_ADMIN_DATABASE_URL=... AURA_TEST_APP_DATABASE_URL=... AURA_RATE_LIMIT_ENABLED=false "D:/AURA AI/.venv314/Scripts/python.exe" -m pytest -q` from `backend/` (full result in HANDOVER).
- Not run: a real `docker compose restart worker` drill (no Docker here); the integrator must repeat the reproduction on the LAN server.

## 2026-12-23 growth view

- `backend/tests/test_growth.py` (rate/untracked rules) and `backend/tests/integration/test_postgres_growth.py` (6 live tests against local PostgreSQL 18, database `aura_test_growth`, dropped afterwards): aggregation on seeded data, product filter, period filter (including denominator-zero rates), untracked workspace reports "not tracked" and no rates, viewer can read, org B (1000x data) never appears in org A, cross-tenant and cross-workspace requests denied, platform business summary works for a platform admin and is rejected for a tenant member. Command: `AURA_TEST_*_DATABASE_URL=... "D:/AURA AI/.venv314/Scripts/python.exe" -m pytest -q tests/integration/test_postgres_growth.py` (6 passed).
- Frontend: `npm run check` (contract and type shape OK), `npx vitest run` (growth.test.tsx: unavailable renders as "Not tracked", real zero as 0, rates hidden when the denominator is 0), `npm run build`.
- Not run: CI, the HTTP route layer end to end (service functions are tested directly), browser rendering.
## 2026-12-23 private beta program and feedback (migration 0026)

- `backend`: `ruff format` + `ruff check` clean. Unit: `tests/test_beta.py` 9 passed; full backend suite without live services (`"D:/AURA AI/.venv/Scripts/python.exe" -m pytest -q` from `backend/`): 498 passed, 179 skipped (live/Valkey/Keycloak/Ollama tests skip).
- Live PostgreSQL 18 (own database `aura_test_beta`, dropped afterwards; `AURA_TEST_ADMIN_DATABASE_URL`/`AURA_TEST_APP_DATABASE_URL` pointing at it, `AURA_RATE_LIMIT_ENABLED=false`, Python 3.14 venv): `tests/integration/test_postgres_beta.py` 13 passed (honeypot, Origin denial, consent errors, per-IP rate limit with a counting limiter, duplicate-email uniformity, double opt-in with in-memory fake transport, token expiry, erase by link and by admin, role boundaries readonly/support/tenant owner, audit rows, cross-tenant denial for feedback in API and RLS, support-grant gating of content, hourly limit, export bundle, cascade deletion, no direct runtime access to `beta_requests`). Regression run of the neighbouring live suites together with it (lifecycle, billing/admin, platform, tenant isolation, plus unit beta): 58 passed.
- Frontend: `npm run check` (188 API call variants, 88 types), `npx vitest run` 102 passed (5 new in `src/test/beta.test.tsx`), `npm run build` pass.
- Not verified: real SMTP delivery of the confirmation email (fake transport only); the real Valkey token bucket for `/public/beta` (counting stub only); the `/beta` route behind the production reverse proxy; browser/axe checks of the new pages.
## 2026-12-31 marketing experiments (migration 0028)

Local Windows host, PostgreSQL 18 without Docker (`aura_test_exp`, dropped afterward), Python 3.14 venv for live tests.

| Command (from `backend/` unless noted) | Result |
| --- | --- |
| `.venv/Scripts/python.exe -m pytest -q tests/test_experiments.py` | 17 passed (known-value z-tests, adjusted alpha, stopping rules, verdicts, transitions, definition and request validation) |
| `.venv/Scripts/python.exe -m pytest -q` (no live DB) | 506 passed, 176 skipped |
| `AURA_TEST_*_DATABASE_URL=...aura_test_exp AURA_RATE_LIMIT_ENABLED=false .venv314/Scripts/python.exe -m pytest -q tests/integration/test_postgres_experiments.py` | 10 passed: CRUD, idempotent create/replay/conflict, viewer read-only, draft freeze, seeded click/landing/email results, frozen decision after readiness, beat sweep, insufficient data, stopped-early, DB RLS and API cross-tenant denial, tenant export |
| same env, full `pytest -q` | 677 passed, 5 skipped |
| `ruff check .` and `ruff format --check .` | clean |
| `python scripts/export_openapi.py`; `npm run check` in `frontend/` | OpenAPI regenerated; contract 186 calls, 83 types OK |
| `npx vitest run` / `npm run build` in `frontend/` | 105 passed (8 new in `experiments.test.tsx`) / build OK |

Not verified: a real browser pass of the Experiments tab, the Celery beat schedule in a running worker (the sweep function is tested directly), experiments over real campaign data, and a single Alembic head after merging with parallel migrations (`0026`/`0027`).

## 2026-12-24 integration of the commercialization round (merged `main`)

Merged branches: zero-click local brain (0025), growth view (0027), private beta + feedback (0026), experiments (0028), agent performance (no migration), worker-loss recovery (0030), readiness audit and commercialization docs. Migrations re-chained to one head: 0025 → 0027 → 0026 → 0028 → 0030.

| Check | Result |
| --- | --- |
| Backend unit, `.venv`, `pytest -q` | 534 passed, 203 skipped |
| Backend live, `.venv314`, fresh DB `aura_test_merge` (dropped), full `tests` | 732 passed, 5 skipped (Valkey/Keycloak/Ollama/e2e), 9m22s |
| `ruff check` / `ruff format --check` | clean (254 files) |
| Frontend `npm run check` / `npx vitest run` / `npm run build` | 199 calls, 110 types OK / 119 passed / OK |

Server restart drill before the recovery fix (2026-12-23): research run started, `docker compose restart worker` 3 s later → run stayed `running` for 10+ minutes (Docker's 10 s stop timeout killed the task; the dead-lettered job never settled the run). Fixed by ADR-055. Server re-drill after deploying migration 0030 (2026-12-24, throwaway org, research run on the bundled local model):

| Drill | Result |
| --- | --- |
| `docker compose restart worker` 4 s into the run | run `succeeded` in 27 s (warm shutdown finished it inside the 300 s grace period) |
| `docker kill aura-ai-worker-1` 4 s into the run, then `up -d worker` | lost agent run settled `failed`/`interrupted`; job retried (attempts 2); fresh agent run `…:retry1` `succeeded`; research run `succeeded` after 4 m 37 s total |
 Zero-click brain on a brand-new organization: "Local AI (Ollama)" present 2 s after creation.

## 2026-12-23 real MailBridge flow on the LAN server (local Ollama brain)

Throwaway Keycloak user and `aura-e2e-*` org on https://172.16.43.152, driven through the public API with the same calls the console makes (script kept outside the repo; org and user deleted afterwards). Brain added exactly as the Connections "Use the free local model" button does it (catalog → probe → save discovered models → assign agents).

| Step | Result |
| --- | --- |
| Catalog Ollama URL / probe | `http://ollama:11434`, healthy; models `qwen2.5:3b` (16384 ctx), `nomic-embed-text` |
| Agents assigned | 8 (content writer/reviewer, marketing director, 4 research, embeddings) |
| Knowledge source → index → search | ready; search hit for "DMARC" |
| Research market / audience / competitor / SEO | succeeded in 24s / 32s / 76s / 52s; 1 / 3 / 2 / 2 findings; 4 keywords |
| Content generate → submit → approve | succeeded in 40s; approved |
| Campaign + Marketing Director strategy | succeeded in 24s; 3 planned slots |
| Email list + CSV import → contacts | 2 contacts |
| Lead create + stage move | contacted |

Before the fixes the same research run was `blocked` (`gateway_policy_blocked`): first no brain, then `context_window_exceeded` with the 4096-token discovery default. Not covered: publishing to Mastodon/Bluesky and SMTP sending (need the owner's real accounts).

Local: backend unit 481 passed / 159 skipped before the bundled-brain merge; `tests/integration/test_ai_pipeline_fake_ollama.py` 2 passed; frontend `npm run check` OK, vitest 97 passed, build OK.

## 2026-12-23 simpler console round (migrations 0022–0023)

| Scope | Command | Result |
|---|---|---|
| Backend unit | `..\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider` | 479 passed, 158 skipped |
| Backend live | full suite on fresh `aura_test_final2` (head `20261230_0023`) | 632 passed, 5 skipped |
| Frontend | `npm.cmd run check`; `npx.cmd vitest run`; `npm.cmd run build` | 180 calls / 77 types OK; 78 passed; build OK |
| Caddy | `caddy validate` in the server container; `/aura-root-ca.crt` | valid; 200 certificate; `/root.crt` 404; key never served |

| Zero-click bundled local brain (migration `20261231_0025`) | unit: `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider` (backend); live: `..\.venv314\Scripts\python.exe -m pytest -q -p no:cacheprovider tests/integration/test_postgres_bundled_brain.py tests/integration/test_ai_pipeline_fake_ollama.py tests/integration/test_postgres_lifecycle.py tests/integration/test_postgres_ai_gateway.py tests/test_bundled_brain.py` on fresh `aura_test_brain`; ruff check + format | unit 489 passed, 166 skipped; live 31 passed | New: provisioning with discovered models and capped context, skip when a provider exists, no re-add after deletion, Ollama down creates nothing, unset or cloud_saas no-op, cross-tenant denial (runtime role, RLS), unpinned content and embedding run routed to the bundled provider. Not verified: `deploy-selfhost.sh` step and the Celery enqueue against a real broker/real Ollama (no Docker here) |
| Server MCP + connection status | public-API script after deploy (head `20261231_0024`) | pass: initialize with clientInfo recorded `claude-code 2.1.0` on the token; full MCP flow incl. real-model run passed; smoke 12/12 |
| Real Claude Code via bridge | Windows PC: Connect dialog's download steps, then `claude mcp add -s local aura ... -- node ~/.aura/aura-mcp-bridge.mjs` with a throwaway token; `claude mcp list` | `aura ... √ Connected`; server recorded `claude-code 2.1.319` on the token (direct HTTP transport had failed with UNABLE_TO_GET_ISSUER_CERT_LOCALLY because Claude Code ignores NODE_EXTRA_CA_CERTS) |

Not verified: real Mastodon/Bluesky notification payloads, Celery beat running the new sync/purge/probe tasks end to end, live Claude Code/Codex connections.

## 2026-12-23 production verification (merged `main`, LAN self-host server)

Local (Windows, PostgreSQL 18.7 portable, `.venv314`):

| Scope | Command | Result |
|---|---|---|
| Backend unit | `..\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider` (backend) | 434 passed, 135 skipped |
| Backend live | same with `AURA_TEST_ADMIN_DATABASE_URL`/`AURA_TEST_APP_DATABASE_URL` on a fresh DB, `AURA_RATE_LIMIT_ENABLED=false`, `.venv314` | 564 passed, 5 skipped (Playwright, Keycloak live, Ollama live x2, pgvector) |
| Lint | `ruff check .`, `ruff format --check .` | pass |
| Frontend | `npm.cmd run check`, `npx.cmd vitest run`, `npm.cmd run build` | contract 162 calls / 65 types OK; 48 passed; build OK |

Server (Ubuntu 24.04, 6 CPU, 11 GB, Docker 29 / Compose v5; `deploy-selfhost.sh`):

| Scope | Method | Result |
|---|---|---|
| Deploy | `AURA_DOMAIN=<host> scripts/ops/deploy-selfhost.sh` | exit 0; all services healthy; Alembic `20261229_0021` |
| Smoke | `AURA_SMOKE_CACERT=<root.crt> scripts/ops/smoke-test.sh https://<host>` | 12/12 pass (health, SPA, denials of /docs, /openapi.json, /metrics; HSTS/CSP/nosniff) |
| Login | browser-flow script: password, forced TOTP enrolment, AURA session; second browser prompted for OTP | pass |
| Real AI | public API script: org, product, knowledge, Ollama brain, Content Agent, Marketing Director | pass: draft QA pass in 48 s; strategy succeeded, 3 planned slots |
| MCP | public API script: PAT issue, `/mcp` initialize, tools/list, tools/call | pass: 401 without/forged token; 17 tools for the scope set; `search_knowledge` hit; external draft QA pass; real-model `generate_content` succeeded; `approve_content` refused without scope; token refused on admin, foreign-tenant and token-minting routes; revoked token 401 |
| Embeddings | `knowledge_chunks.embedding` after ingestion | 768-d vectors stored via `nomic-embed-text` |
| Scheduler | beat and worker logs | sweep-jobs, campaign, billing-grace tasks succeed each minute |
| Backup/restore | `scripts/ops/backup-restore-drill.sh` | pass in 6 s; 71 forced-RLS tables, 98 policies restored |
| Load | `scripts/ops/load-test.sh` (50 workers, 60 s) | 25,588 requests, 425.8 rps, p50 87 ms, p95 322 ms, p99 486 ms, 0.00% errors; 429s on `/plans` from rate limiting |
| Monitoring | `--profile monitoring up -d --wait`; Prometheus targets API | backend, worker, readiness probe and Prometheus up; 11 alert rules loaded |

Defects found and fixed during these drills: Prometheus v3 rejected `--web.enable-lifecycle=false`; a replaced Caddyfile single-file bind mount was not picked up until Caddy restarted (deploy now restarts Caddy); smoke test could not trust a local CA; flaky token tamper test.

Not run: live pytest suite inside the server stack (`scripts/ops/run-live-tests-docker.sh`; needs operator approval to run a root test container), SearXNG research (provider `none`), ClamAV (scanner disabled), Stripe, real external MCP clients, Safari/Firefox and automated accessibility checks.

## Current evidence

Foundation code and tests now exist. Tenant isolation, OIDC verification, membership authorization and the entitlement/usage kernel are live-verified in CI. PostgreSQL, Docker and Keycloak execution remain unavailable locally. No marketing or AI-provider feature is verified.

| Date | Scope | Method | Result | Evidence/limitations |
|---|---|---|---|---|
| 2026-12-22 | Documentation baseline | File presence and internal consistency review | Pass | Does not verify any application behavior |
| 2026-12-22 | Backend unit/static suite | `.venv\\Scripts\\python.exe -m pytest -q -p no:cacheprovider` from `backend` | Pass: 11; skipped: 4 | Health/config plus tenant metadata, migration policy and role-provisioning checks; live PostgreSQL tests skipped; one upstream TestClient warning |
| 2026-12-22 | OIDC identity kernel | Same local pytest suite after AURA-013 implementation | Pass: 19 total; skipped: 5 | Includes cryptographic signature/audience/expiry checks, configuration fail-closed behavior and protected route; PostgreSQL plus live Keycloak tests skip locally |
| 2026-12-22 | Identity mapping and RBAC kernel | Same local pytest suite after AURA-016 implementation | Pass: 23 total; skipped: 8 | Schema, migration safety and role lattice pass locally; live PostgreSQL paths later passed in run `51145278902` |
| 2026-12-22 | Entitlement and usage kernel | Same local pytest suite after AURA-014 implementation | Pass: 26 total; skipped: 11 | Schema, limit semantics and decision reporting pass locally |
| 2026-12-23 | Entitlement tenant-isolation extension | `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider` from `backend` | Pass: 26; skipped: 12; one upstream warning | New live PostgreSQL case skips locally; Ruff and formatting checks pass |
| 2026-12-23 | GitHub Actions run `51269203467` | Backend/PostgreSQL, Keycloak identity, frontend and Compose workflow | Pass: all 4 jobs; backend 37 passed, 1 skipped | Verified quota idempotency, exhaustion, concurrency and cross-tenant subscription visibility/write denial |
| 2026-12-23 | Product registration vertical slice | `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider` from `backend` | Pass: 29; skipped: 14; one upstream warning | Schema, route authentication, feature contract and static RLS/audit checks pass; two product PostgreSQL paths await CI |
| 2026-12-23 | Product registration static checks | Ruff check/format, `compileall`, Alembic offline render; frontend `npm.cmd run check` and `npm.cmd run build` | Pass | Revision `20261223_0005` renders; frontend build transformed 1566 modules |
| 2026-12-23 | GitHub Actions run `51270758451` | Product migration and backend/PostgreSQL, Keycloak identity, frontend and Compose workflow | Pass: all 4 jobs; backend 42 passed, 1 skipped | Verified idempotent product creation, one usage event, one audit event, authorization denial and direct product-table RLS read/write denial |
| 2026-12-23 | Browser session implementation | `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider`; Ruff check/format; compileall; Alembic offline render; `npm.cmd run check` and `npm.cmd run build` | Local pass: 32 backend passed, 14 skipped; frontend build passed | State, PKCE, callback cookie and production URL tests pass; live human OIDC login and session mutation flow not tested |
| 2026-12-23 | GitHub Actions run `51272687003` | Foundation checks after browser session commit `6ff994f` | Pass: all 4 jobs | CI passes; human browser login was not part of this workflow |
| 2026-12-23 | Browser product registration path | Focused browser session/product tests; full `pytest -q -p no:cacheprovider`; Ruff check/format, compileall, Alembic offline render; frontend check/build | Pass: 33 backend, 14 skipped locally; frontend pass | Missing session, disallowed Origin and invalid CSRF deny; matching CSRF path passes. Human OIDC and interactive product creation remain unverified |
| 2026-12-23 | GitHub Actions run `51273789295` | Foundation checks for commit `e3db455` | Pass: all 4 jobs | The workflow validates code and live database baseline; it does not exercise human browser login or the form end to end |
| 2026-12-23 | Workspace discovery and product listing | Full backend Ruff/pytest, frontend check/build, offline migration render | Local: 33 passed, 15 skipped; frontend passed | Live PostgreSQL test was skipped locally and subsequently passed in CI |
| 2026-12-23 | GitHub Actions run `51274879584` | Foundation checks for commit `4ade642` | Pass: all 4 jobs | Live PostgreSQL path verified own workspace discovery, scoped empty product list and cross-tenant denial; human login still unverified |
| 2026-12-22 | GitHub Actions run `51145278902` | Expanded backend/PostgreSQL authorization, Keycloak identity, frontend and Compose workflow | Pass: all 4 jobs | Live database paths verified allowed operator access, denied ungranted membership management and denied cross-tenant membership access |
| 2026-12-22 | Python syntax | `python -m compileall -q app tests` | Pass | Does not execute PostgreSQL driver path |
| 2026-12-22 | Frontend types | `npm.cmd run check` | Pass | TypeScript only; no browser/accessibility test |
| 2026-12-22 | Frontend production build | `npm.cmd run build` | Pass | Vite 8.4.5; 1,566 modules transformed |
| 2026-12-22 | Frontend dependency install | `npm.cmd install --ignore-scripts` | Pass; installer reported 0 vulnerabilities | Lifecycle scripts intentionally disabled |
| 2026-12-22 | npm vulnerability audit | `npm.cmd audit --audit-level=high` | Pass: 0 vulnerabilities | Live registry advisory response |
| 2026-12-22 | Python lint | `.venv\\Scripts\\python.exe -m ruff check backend` | Pass | All checks passed |
| 2026-12-22 | Configuration syntax | PyYAML parse of four Compose files and CI workflow; JSON parse of `package.json` | Pass | Syntax only; Docker Compose semantic validation unavailable |
| 2026-12-22 | Container/Compose integration | Docker version/build/run | Blocked | Docker command is unavailable on this workstation |
| 2026-12-22 | PostgreSQL driver on host | Install asyncpg 0.31.0 under Python 3.15 | Blocked | No Windows wheel; source compile exhausted temporary disk. Runtime container is pinned to Python 3.14 |
| 2026-12-22 | SaaS architecture baseline | Cross-document review of tenancy, data, billing, infrastructure, API, compliance, operations, recovery and roadmap | Pass | Documentation-only evidence at the time; later implementation evidence is recorded below |
| 2026-12-22 | Alembic tenant migration | `python -m alembic -c alembic.ini upgrade head --sql` | Pass | PostgreSQL DDL renders with role, tables, composite constraints, grants, enabled/forced RLS and policies; offline only |
| 2026-12-22 | Tenant integration suite | 4 tests in `tests/integration/test_postgres_tenant_isolation.py` | Pass in CI; skipped locally | Run `51124680345` proves tenant read isolation, cross-tenant write denial, pool context reset and platform-user denial against PostgreSQL |
| 2026-12-22 | PostgreSQL availability | TCP `127.0.0.1:5432`; Docker/WSL inspection | Blocked | No listener, Windows Docker command absent and installed WSL distribution stopped without Docker evidence |
| 2026-12-22 | GitHub Actions run `51123499350` | PostgreSQL service plus full foundation workflow | Partial: frontend and Compose pass; backend 13 passed, 2 failed | Two isolation tests passed. Two failed because a module-scoped asyncpg engine crossed pytest event loops; fixture changed to function scope pending rerun |
| 2026-12-22 | GitHub Actions run `51124061721` | PostgreSQL service plus full foundation workflow | Partial: frontend and Compose pass; backend 14 passed, 1 failed | Fixture lifetime was corrected; remaining failure exposed PostgreSQL's empty-string reset behavior for transaction-local custom settings |
| 2026-12-22 | GitHub Actions run `51124680345` | PostgreSQL service plus full foundation workflow | Pass: backend 15 passed; frontend and Compose pass | Revision `20261222_0002` safely maps cleared tenant context to no visible rows; one upstream TestClient warning remains |
| 2026-12-22 | GitHub Actions run `51134699250` | Backend/PostgreSQL, frontend, Compose and disposable Keycloak 26.8.1 identity proof | Pass: all 4 jobs; 1 live Keycloak test passed | Identity job obtained a client-credentials token and verified it through live JWKS in 1m12s; inert CI-only secret, no password grant; not a production deployment test |

## 2026-12-23 parallel merge

| Date | Scope | Method | Result | Evidence/limitations |
|---|---|---|---|---|
| 2026-12-23 | Full backend after merging 5 branches | `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider`; `ruff check .`; `ruff format --check .`; `alembic upgrade head --sql` from `backend` | Pass: 117 passed, 41 skipped; lint, format and offline render pass | Skips are live PostgreSQL, Keycloak, e2e and Ollama tests; host is Python 3.15 without asyncpg or Docker |
| 2026-12-23 | Frontend console | `npm.cmd run check`; `npx.cmd vitest run`; `npm.cmd run build` | Pass: type check, 7 tests, build | No browser, accessibility or live-backend test |
| 2026-12-23 | New live suites | `test_security_events_postgres.py`, `test_postgres_lifecycle.py`, `test_postgres_ai_gateway.py`, `test_postgres_platform.py`, `tests/e2e/test_browser_login_flow.py` | Not run | Written by agents; first execution will be GitHub Actions |
| 2026-12-23 | Full live backend suite (Rounds 1–2 merged) | `scripts/dev/run-live-tests.ps1` equivalent from `backend`: Python 3.14 `.venv314`, local portable PostgreSQL 18.7, `AURA_TEST_ADMIN_DATABASE_URL`/`AURA_TEST_APP_DATABASE_URL` → `aura_test`, `AURA_RATE_LIMIT_ENABLED=false`, `pytest -q -p no:cacheprovider -rs` | Pass: 432 passed, 4 skipped (273 s) | Covers every module's PostgreSQL/RLS, cross-tenant denial and SECURITY DEFINER suites against a real migrated database. Skips: Playwright e2e, live Keycloak, live Ollama, pgvector. No Valkey (rate-limit middleware disabled; rate-limit tests use fakes). Local host verification, not CI. Last fix: `subscription_events.seq` identity column gives a deterministic transition order |
| 2026-12-23 | Full live suite after security review, AI pipeline and deploy merges | same command against a fresh `aura_test` | Pass: 458 passed, 5 skipped (289 s) | Adds fake-Ollama pipeline (2), security regressions. Extra skip: `test_ai_pipeline_live.py` needs a real Ollama model |
| 2026-12-23 | Full live suite after remaining security fixes (migration 0019) | same command against a fresh `aura_test` | Pass: 463 passed, 5 skipped (285 s) | Mastodon OAuth browser binding, presign checksum, scoped workspace reactivation, `/l/` throttle, timestamped email webhook, SearXNG pinning |
| 2026-12-23 | Unit suite after merges | `..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider`; ruff check/format | Pass: 348 passed, 115 skipped | Skips are live tests |
| 2026-12-23 | Console | `npm.cmd run check` (tsc + OpenAPI route/type contract), `npx.cmd vitest run`, `npm.cmd run build` | Pass: 151 calls / 49 types matched; 35 tests; build | No browser e2e locally (Playwright absent) |

## Required test layers

- Formatting, linting, type checking and dependency checks.
- Unit tests for domain logic and policy decisions.
- Integration tests for databases, queues, model providers and adapters.
- Connector conformance tests for capability declarations, normalized errors, health, usage and provider extensions.
- Routing tests covering per-agent pins, complexity bands, privacy blocks, failover, circuit breakers and deterministic audit explanations.
- Cost tests covering estimation, reservation, reconciliation, hard caps and strict zero-additional-cost fail-closed behavior.
- Authentication tests covering OAuth PKCE/state/nonce, renewal, expiry, revocation, API-key precedence and secret redaction.
- Contract tests for external integrations.
- End-to-end tests for critical operator and autonomous workflows.
- Security tests for authorization, product isolation, secrets and prompt injection.
- Accessibility and responsive-interface tests.
- Load, endurance and failure-recovery tests.
- Backup and restore drills.
- Human review of claims, consent, brand compliance and emergency stops.

## Verification rule

A feature may be marked Verified only when its acceptance criteria, environment, commands, results and known limitations are recorded here or linked to durable CI evidence.

An AI provider route additionally requires live verification against an authorized test account or endpoint. Documentation review alone can establish a compatibility target but cannot produce Implemented or Verified status.


### Local live tests without Docker

On a Windows host without Docker, extract the official EnterpriseDB PostgreSQL 18 Windows x64 binaries zip, run `initdb -U aura` (password `aura-test-admin`), create database `aura_test`, and create a Python 3.14 venv (the CI version; 3.15 has no asyncpg wheel and 3.13 lacks deferred annotations) with `backend/requirements-dev.txt`. Then run `powershell -File scripts/dev/run-live-tests.ps1 [pytest args]`. The script starts PostgreSQL if needed, sets `AURA_TEST_ADMIN_DATABASE_URL` and `AURA_TEST_APP_DATABASE_URL`, and runs `pytest -q` in `backend/`. Paths default to `C:\claude-tmp\aura-pg\...` and `D:\AURA AI\.venv314`; override with `AURA_PG_HOME`, `AURA_PG_DATA`, `AURA_PG_LOG`, `AURA_PYTHON`. The script sets `AURA_RATE_LIMIT_ENABLED=false` because the middleware blocks the Windows event loop when Valkey is absent. Valkey, Keycloak, e2e and Ollama tests still skip without those services.

### Agent performance (2026-12-23)

| Command | Result |
|---|---|
| `python -m pytest -q tests/test_agent_performance.py` (backend/, `.venv`) | 13 passed |
| live: `AURA_TEST_ADMIN_DATABASE_URL`/`AURA_TEST_APP_DATABASE_URL` on a scratch DB `aura_test_perf`, `AURA_RATE_LIMIT_ENABLED=false`, `.venv314 -m pytest -q tests/integration/test_postgres_agent_performance.py` | 3 passed (metrics, clicks via tracked link, cross-tenant denial and roles) |
| `npx vitest run src/test/aiWorkforce.test.tsx`; `npm run check`; `npm run build` (frontend/) | 4 passed; contract/type checks OK; build OK |
| `ruff check .` and `ruff format --check .` (backend/) | clean |
Full suites: backend `.venv` 502 passed, 169 skipped (no database); backend live `.venv314` on `aura_test_perf` 666 passed, 5 skipped (Valkey/Keycloak/Ollama/e2e), 9m03s; frontend Vitest 101 passed. The scorecards were verified on seeded rows only; no real agent history was reviewed.
