# AURA AI — progress

Last updated: 2026-12-24. The app lives in [`web/`](web/). Rollback point before this work: tag `checkpoint-simple-app`.

## Status by roadmap phase

| # | Phase | Status | Evidence |
|---|---|---|---|
| 1 | Audit existing app | Done | Existing products, campaigns, posts and leads preserved; migration tested on a copy of real data first |
| 2 | Auth and database foundations | Done | Owner setup with one-time token, scrypt passwords, DB sessions, roles, lockout, rate limits, org tenancy on every table; tests `auth`, `tenancy`, `rate-limit` |
| 3 | AI provider layer | Done (mock-tested) | OpenAI (Responses API), Anthropic (Messages), Ollama, OpenAI-compatible; per-agent primary/fallback; budgets; tests `adapters`, `budget`. **Not yet run against a live provider** |
| 4 | Workers and orchestration | Done | PostgreSQL job queue with leases, heartbeats, backoff, dead-letter, cancellation, crash recovery, idempotency; tests `jobs`; observed running in the browser test |
| 5 | Five agents | Done (template mode verified live; AI mode mock-tested) | Full cycle research → strategy → content → publishing → sales → performance ran end to end |
| 6 | Knowledge and memory | Done | `knowledge` table with verified / assumption / recommendation / unknown, sources, confidence, expiry, full-text search |
| 7 | Content generation and scheduling | Done | Plans become scheduled posts; due posts are policy-checked at publish time |
| 8 | One real publishing integration | Built, **not verified with a real account** | Mastodon connector (idempotency key + reconciliation); needs the owner's Mastodon token to prove |
| 9 | Lead discovery and approved communication | Done (safe mode verified) | Evidence-scored leads, consented emails only, max 2 contacts, unsubscribe links; SMTP needs real credentials to prove sending |
| 10 | Analytics and optimisation | Done | Cookieless landing views, tracked links, sign-ups, platform metrics; lessons only with enough evidence |
| 11 | Security, testing, Docker | Mostly done | 142 tests, lint, type check, production build pass. **Docker image not built here** (no Docker on this PC) |
| 12 | Full campaign in safe mode | Done | Verified in the browser on 2026-12-24 (see below) |

## Verified on 2026-12-24 (local, embedded PostgreSQL)

- `npx tsc --noEmit`: no errors · `npx eslint src`: 0 errors, 5 warnings · `npx vitest run`: **142/142 passed** · `pnpm build`: passed (30 routes).
- Migration 0001 applied to a copy of the existing data: 1 product, 4 posts, 1 campaign kept; all assigned to one organization; no orphans.
- In the browser: first-owner setup with the setup token → command center → "Run a cycle now" for MailBridge → all six stages succeeded (market agent read the GitHub page and README and stored 16 literal facts; content created 1 post and discarded 4 near-duplicates) → a due post was policy-checked and **simulated** (safe testing) → a landing-page sign-up was scored 70 with reasons and a welcome email simulated → emergency stop blocked everything; clearing needs the owner to type RESUME → resume. All 22 signed-in screens load without errors. Wrong-password change is refused.

## Architecture (short)

- `src/app` UI and server actions · `src/server/auth*` identity · `src/server/ai` providers + budget gateway · `src/server/jobs` durable queue + worker · `src/server/agents` the five agents, orchestrator, publishing executor · `src/server/policy.ts` deterministic rules · `src/server/connectors` Mastodon, SMTP · `src/db` schema, migrations, seed.
- Agents **propose** (Zod-validated output) → `policy.ts` **decides** (allow / needs approval / deny / simulate / manual) → executors **act** with idempotency keys. No model output can change policy, budgets or permissions.
- Production: `docker compose up -d` runs PostgreSQL, web, a separate worker and Caddy (HTTPS). Development: one process with embedded PostgreSQL and an in-process worker.

## Decisions

- **Custom PostgreSQL queue instead of pg-boss**: works identically on embedded PGlite (dev/tests) and PostgreSQL, keeps one dependency fewer, gives full control over leases and reconciliation.
- **Direct HTTPS calls to providers instead of SDKs**: one adapter interface, consistent timeouts/retries/usage accounting.
- **App-level tenant isolation** (every query filtered by organization, tested) rather than PostgreSQL row-level security for now. RLS is a planned hardening step.
- **Default mode is safe testing** and the default AI budget is $0 (only free providers are used).
- **Paid models without configured prices are never called** — cost must be controllable.
- Mastodon chosen as the first live connector: official API, free, no app review.

## Blocked on the owner

1. A Mastodon account access token (Settings › Connections) to prove real publishing.
2. SMTP credentials to prove real email sending.
3. An AI provider: an OpenAI or Anthropic API key with prices and a budget, or a local Ollama install (free).
4. Confirmed product facts: pricing, audiences and websites for MailBridge, DMS and SENTRY-AI are marked **unknown**.
5. A server with Docker to build and run the production images.

## Known limitations

- Live AI calls, Mastodon publishing and SMTP sending are unit-tested against mocked providers only.
- X, LinkedIn, Facebook, Instagram and YouTube are **manual publishing** (honestly labelled); their APIs need paid access or platform review.
- Competitor and trend research uses the model's general knowledge (stored as *assumption*), not live web search.
- Prospect discovery suggests organisation types only; it never invents contacts.
- No two-factor sign-in yet; no billing (intentionally).
- Template-only mode produces few distinct posts (duplicates are discarded); an AI model gives full variety.
- SMTP cannot be made perfectly idempotent: a crash between the provider accepting a message and the database update could resend once.

## Next steps

1. Connect a free local Ollama model or an API key; run a cycle with AI and review quality.
2. Connect Mastodon; switch one product to assisted mode; approve the first real post.
3. Build and run the Docker deployment on the Ubuntu server; restore drill for backups.
4. Add PostgreSQL row-level security, two-factor sign-in and a Playwright end-to-end suite.
