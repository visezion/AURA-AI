# Handover

Last updated: 2026-12-23

## Agent performance (2026-12-23)

`GET .../agent-performance` and Settings > AI workforce score each agent from recorded runs, `ai_requests` (via `agent_runs.gateway_request_ids`), content QA, approvals, publications and tracked clicks. Unrecorded data is `null` / "Not recorded". Suggestions are fixed rules in `backend/app/ops/performance.py` and are advisory text only. No migration was added (dismissal of suggestions was deliberately not built). Details: `AGENT_PERFORMANCE.md`.

## Current state

AURA AI now has a tested foundation API, validated deployment-profile settings, a buildable operator shell, pinned container definitions and verified tenancy, identity/RBAC, entitlement and product-registration kernels. Phase 5 is complete, so verified completion is 6%. AURA-007, AURA-012, AURA-013, AURA-014 and AURA-016 are complete; AURA-017 is in Testing and AURA-018 is in progress.

ADR-018 supersedes the earlier single-organization decision: organization is the tenant/billing boundary and workspace is its operational child. ADR-019's initial database foundation is verified: explicit tenant fields, composite constraints, forced PostgreSQL RLS and a non-owner `NOBYPASSRLS` runtime role passed all four live isolation tests in GitHub Actions run `51124680345`.

ADR-004 selects the modular-monolith stack. The backend health/configuration foundation, OIDC verification, baseline application authorization, entitlement/usage kernel and frontend shell are implemented; human login/session lifecycle, billing adapters, object storage, products, AI providers, agents and publishing are not.

The multi-provider AI Gateway is now a required architectural subsystem. No provider connector exists. OpenAI ChatGPT-plan and Claude-subscription support are conditional targets that must use official SDK/OAuth paths and be revalidated against current provider eligibility and terms. AEGIS is blocked on a documented, owner-approved API/authentication contract. Strict zero-additional-cost mode must fail closed and retain a local inference path.

## Resume instruction

> Read PROJECT.md, PROGRESS.md, TASKS.md, ARCHITECTURE.md and HANDOVER.md. Inspect the current codebase, verify the actual implementation status and continue from the last completed development milestone. Update all relevant project documentation before ending the session.

Also consult `DECISIONS.md`, `SECURITY.md`, `TESTING.md` and `ROADMAP.md` before making architectural or progress claims.

## Growth view (2026-12-23)

Analytics > Growth (`app/analytics/growth.py`, `app/api/routes/growth.py`, `features/analytics/GrowthPage.tsx`) and the platform "AURA business" tab (`admin_business_summary`, migration `20261231_0027` chained after `0025`; the integrator must re-chain if `0026` exists). Rule: a metric without a recorded source is `not_tracked`, never zero; rates need real numerator and denominator > 0. Revenue and trial/activated/paying/retained are not tracked because leads carry no value and the product's customers are not recorded beyond lead stage `won`. Details in `docs/ANALYTICS.md`.

## Worker-loss recovery (2026-12-23, ADR-055)

Migration `20261231_0030` (down_revision `20261231_0027`; re-chain if other branches also add 0026/0028/0029 heads). Retry/settle per handler: `research.run` retried once (fresh agent run `<orig>:retry1`), then `failed/interrupted`; `agent.run` (content generation, campaign strategy) never retried, settled `failed/interrupted`; `campaign.cycle` resumable and idempotent, no domain row; publishing/email/billing/knowledge handlers unchanged. New settings `AURA_JOBS_HEARTBEAT_SECONDS` (30) and `AURA_JOBS_RUNNING_STALE_SECONDS` (240); the latter replaces the slot TTL for running-job staleness. Integrator on the server: start a research run, `docker compose restart worker` 3 s later (should finish within the 300 s grace), then `docker kill worker` mid-run and expect the run to restart on a new agent run within about 5 minutes and succeed; kill twice and expect `failed/interrupted`. No UI change: the research panel's run button already lets users run again after a failure.

## Current focus (2026-12-23, latest)

`main` contains AI brains (`0020`), personal access tokens and the MCP server (`0021`, `docs/MCP.md`) and the liquid-glass console. The self-hosted stack runs on the LAN server with all drills recorded in `TESTING.md` (smoke, login with TOTP, real-model Content Agent and Marketing Director, MCP end to end, embeddings, backup-restore, load, monitoring). Local live suite: 564 passed / 5 skipped.

Next: owner decisions on `--grant-platform-admin` and `--lock-bootstrap`; run `scripts/ops/run-live-tests-docker.sh` on the server once approved; configure SearXNG and ClamAV if wanted; exercise real MCP clients (Claude Code, Codex, OpenClaw) against `/mcp`; Safari/Firefox and axe passes of the console; GitHub Actions run on the pushed `main`.

Ops notes: always call Compose with all three files (`-f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.selfhost.yml --env-file .env`); running plain `docker compose` uses only the base file and stops services. Monitoring: add `--profile monitoring`.

## Private beta program (2026-12-23)

Public `/beta` waitlist (platform table `beta_requests`, no tenant, SECURITY DEFINER access only), Platform Admin > Beta requests / Feedback tabs, and tenant-owned in-app feedback (`feedback_reports`, user menu and Settings > Feedback). Migration `20261231_0026` (re-chain if another migration landed first). Design record, roles, audit, export/erase and the approval gap: `docs/BETA.md`. Config: `AURA_PLATFORM_MAIL_HOST/FROM/PORT/SECURITY/USERNAME/PASSWORD` (optional; without it requests stay `unconfirmed`), `AURA_BETA_RATE_IP_PER_MINUTE`, `AURA_FEEDBACK_MAX_PER_USER_PER_HOUR`. Not verified: real SMTP delivery, the `/beta` route behind the production reverse proxy (the page is a console route, so the SPA fallback must serve it unauthenticated and `/api/v1/public/` must stay reachable without a session).
## Marketing experiments (2026-12-31)

`app/experiments/` (`stats.py` pure tests, `rules.py` metric catalog, stopping rules and verdicts, `measure.py` event queries, `service.py` CRUD, lifecycle and beat evaluation), route `app/api/routes/experiments.py`, migration `20261231_0028` (down revision `20261231_0025`; the integrator must re-chain against parallel `0026`/`0027`), beat `aura.sweep_experiments` every 15 minutes, console under Campaigns > Experiments. Full design, limits and the agent-proposal follow-up are in `docs/EXPERIMENTS.md`. Verify after merge: single Alembic head, `npm run check`, live suite. Next: Marketing Director proposal hook (drafts only, `origin = agent`), UI picker for publication and content-asset variants (API already accepts them).

## Zero-click local AI (2026-12-31)

Self-host organizations now get a "Local AI (Ollama)" provider with no clicks (`app/gateway/bundled.py`, ADR-052, migration `20261231_0025`). `deploy-selfhost.sh` runs `python -m app.cli provision-local-brain` after the stack is healthy (warns, never fails); beat retries every 10 minutes, so models still being pulled at deploy time are picked up later. Deleting the provider is respected (marker column). No routes are pinned. Not yet exercised against the real server Ollama: after deploying, check Settings > Connections shows the green brain and run one agent.

## Previous focus (2026-12-23)

All Round 1–2 modules, console screens, security review, AI pipeline verification and self-hosted deployment bundle are merged on `main`. Local evidence: live suite 463 passed / 5 skipped (head `20261227_0019`); unit 348 passed; console check, contract check, 35 tests and build pass. Next: deploy with `AURA_DOMAIN=<host> scripts/ops/deploy-selfhost.sh` on a Docker host (target 172.16.43.128 was unreachable on SSH port 22), then run `test_ai_pipeline_live.py` and the Keycloak/e2e tests on the server, and record results. Remaining security items are listed in `SECURITY.md`.

## Earlier focus (2026-12-23, later)

Rounds 1–2 merged locally. Run `scripts/dev/run-live-tests.ps1` (PostgreSQL 18.7 at C:/claude-tmp/aura-pg, Python 3.14 venv `.venv314`) for live evidence. Remaining before production: green live suite, Round 2 console, CI access, Round 3 (security review, load/restore tests, staging with TLS/monitoring, public website, onboarding wizard, MFA/social login).

## Next action

AURA-020: push the locally merged `main` and run GitHub Actions. Expect first-run failures in the new PostgreSQL SQL (lifecycle, AI gateway, platform) and in the `e2e-identity` job (Playwright pin and Keycloak form selectors are unverified). Fix, then mark features Verified with run IDs. Then AURA-021 knowledge ingestion, AURA-022 Content Agent, AURA-023 Mastodon/Bluesky publishing.

Merge facts: migration chain `0006 → 0007 → 0008 → 0009 → 0010`; shared route identity is `app.api.deps.request_identity`; self-hosted bootstrap is `AURA_BOOTSTRAP_ALLOWED=true` plus `python -m app.cli bootstrap-plan`; AI credentials are `env:AURA_AI_KEY_*` references only.

Local evidence from 2026-12-23 after the parallel merge: 117 backend tests pass and 41 live tests skip; earlier: offline Alembic SQL, Ruff, formatting, compileall and frontend checks pass. CI run `51273789295` passed all four jobs. Docker/PostgreSQL/Keycloak human login execution remains unavailable locally.

## Session close checklist

1. Inspect the final working tree and run relevant tests.
2. Update feature and task statuses using only actual evidence.
3. Record test commands, results and limitations in `TESTING.md`.
4. Update `PROGRESS.md`, `TASKS.md`, `CHANGELOG.md` and this file.
5. Report completion, partial work, remaining work, tests, bugs/security findings, modified files, blockers and the next recommended task.

