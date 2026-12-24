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
| 11 | Security, testing, Docker | Mostly done | 155 tests, lint, type check, production build pass. **Docker image not built here** (no Docker on this PC) |
| 12 | Full campaign in safe mode | Done | Verified in the browser on 2026-12-24 (see below) |

## Verified on 2026-12-24 (local, embedded PostgreSQL)

- `npx tsc --noEmit`: no errors · `npx eslint src`: 0 errors, 5 warnings · `npx vitest run`: **142/142 passed** · `pnpm build`: passed (30 routes).
- Migration 0001 applied to a copy of the existing data: 1 product, 4 posts, 1 campaign kept; all assigned to one organization; no orphans.
- In the browser: first-owner setup with the setup token → command center → "Run a cycle now" for MailBridge → all six stages succeeded (market agent read the GitHub page and README and stored 16 literal facts; content created 1 post and discarded 4 near-duplicates) → a due post was policy-checked and **simulated** (safe testing) → a landing-page sign-up was scored 70 with reasons and a welcome email simulated → emergency stop blocked everything; clearing needs the owner to type RESUME → resume. All 22 signed-in screens load without errors. Wrong-password change is refused.

## Re-test with a real AI model and real connections (2026-12-24, afternoon)

- Owner configured: Anthropic provider (key test passed), Mastodon (@victorsusi@mastodon.social) and SMTP (Gmail) — both connectors **Operational** on re-test. Added model claude-haiku-5-5 ($0.10 / $0.50 per 1M tokens, max output 8000), assigned to all six agents, budget $1/day, $5/month.
- **Bugs found by the live run and fixed:**
  1. Anthropic rejected `temperature` ("deprecated for this model") → every AI call failed and agents fell back to templates (safely, $0 spent). The Anthropic adapter no longer sends it; other providers retry once without it when refused.
  2. Haiku 5.5 thinks by default and thinking tokens count against `max_tokens` → AI posts were **cut off mid-sentence and saved**. Adapters now report truncation (Anthropic `stop_reason: max_tokens`, OpenAI `incomplete`, `finish_reason: length`, Ollama `done_reason: length`); the gateway never uses a cut-off answer; agent token limits raised to leave room for thinking.
  3. Sonnet 5.5 / Opus 5.5 refuse forced `tool_choice` → the Anthropic adapter retries with `tool_choice: auto`.
  4. A draft spoke as an outside reviewer ("I recently looked at…") → content prompt now requires writing as the product's maker.
- Live cycle for SENTRY-AI after the fixes: market extracted 10 verified facts (quote found verbatim) + 2 assumptions; strategy plan by AI; 4 of 5 posts AI-written, complete, using only README facts; performance and sales summaries complete. Cost of one full cycle ≈ **$0.01** (ledger on /costs matches).
- `tsc`: no errors · `eslint`: 0 errors · `vitest`: **148/148** · `pnpm build`: passed.
- Not yet done: a real Mastodon post and a real email (organization is still in safe-testing mode; needs the owner's go-ahead).

## Live promotion started (2026-12-24, 12:43)

- Owner asked to keep only MailBridge: DMS and SENTRY-AI deleted (with their posts, campaigns and runs). Two cut-off AI drafts from before the fix deleted.
- Organization mode **autonomous** (set by the owner), MailBridge autonomy **on** (cycle every 7 days, 5 posts).
- **First real post published** to Mastodon, confirmed through the public API: https://mastodon.social/@victorsusi/117840870791442935 (public, AI-written, facts from the README, direct GitHub link).
- Fixed before going live: tracking links pointed to `http://localhost:3000` (dead for readers). Without `AURA_PUBLIC_URL`, posts now use the product's own link; older posts are rewritten at publish time; policy **denies** any real post containing a link that only works on this computer; real emails are **blocked** while the unsubscribe link would be local.
- Strategy no longer discards a whole AI plan because one field is slightly too long (text is trimmed at a sentence end; lists keep the first N).
- Scheduled: Mastodon posts publish automatically while AURA is running; LinkedIn/X/blog are marked for manual posting when due.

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

1. A public address for AURA (server + `AURA_PUBLIC_URL`) so click tracking, the landing page, sign-ups and real emails (unsubscribe link) can work. Until then AURA must run on this PC for scheduled posts to go out.
2. Confirmed product facts: pricing, audiences and websites for MailBridge, DMS and SENTRY-AI are marked **unknown**.
3. A server with Docker to build and run the production images.

## Known limitations

- Live AI calls are verified with Anthropic (Haiku 5.5). Mastodon publishing is verified live. SMTP is verified for credentials only; real emails are blocked until AURA has a public address.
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
