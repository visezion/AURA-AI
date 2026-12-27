# AURA AI — progress

Last updated: 2026-12-27 (production on the Ubuntu server, self-update, daily social cadence, brands from product websites, ad videos that learn which opening works). The app lives in [`web/`](web/). Rollback point before this work: tag `checkpoint-simple-app`.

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

## Growth intelligence platform (2026-12-24, afternoon)

Built with five parallel agents on a shared foundation (schema, evidence store, `recordFinding`, `intel.run` job). Design, rules and roadmap: [`web/docs/GROWTH_PLATFORM.md`](web/docs/GROWTH_PLATFORM.md).

- **New pages:** Market Radar, Competitor Radar, Opportunity Center, Strategy Studio, Growth Lab (keywords, directories, community), AI Marketing Department (32 roles: 18 active, 10 partial, 4 planned), Knowledge Center (search + entity links), Research sources; Settings › Organization gains autonomy level 1–5, zero-budget mode and scoring weights.
- **Migration 0003** (additive) tested on a copy of the live data first: 1 org, 1 product, 12 posts kept; the autonomous org starts at level 3 so MailBridge publishing continues. Zero-budget mode is on.
- **Checks:** `tsc` clean · `vitest` **274/274** · `eslint` 0 errors · `pnpm build` passed (41 routes).
- **Live MailBridge validation** (real public APIs + Claude Haiku 5.5, total AI cost ≈ $0.02):
  - Market research: 10 findings from 30 evidence items. It reported honestly that the first evidence did **not** show Outlook→Thunderbird demand.
  - Customer insight (after adding an AI search-query planner): on-topic findings such as worry that converted mail loses folders/metadata, citing PST→MBOX discussions.
  - Competitor discovery: 4 candidates awaiting review — including **mailbridge.app**, a different product with the same name (possible brand conflict), and mailrefresh, which describes itself as an open-source alternative to mailbridge.
  - Opportunity scoring: "Verification-first messaging for Outlook-to-Thunderbird migration", 60/100, $0 estimated cost, with evidence/confidence computed from the findings.
  - SEO: keywords with observed demand signals only (e.g. "migrate emails from outlook to another email": 3 discussions, 2,065 Stack Exchange views).
  - Directories: curated free/freemium targets with listing drafts made of product facts only.
  - Community: 0 suggestions from 30 recent discussions (none was a genuine fit — nothing forced).
- **Fixed during validation:** GitHub's HTTP 403 rate limit now stops further queries to that source; searches are planned from the problem the product solves instead of its slogan.

## Phases 5–7 (2026-12-24, evening)

Five more parallel agents; details in [`web/docs/GROWTH_PLATFORM.md`](web/docs/GROWTH_PLATFORM.md), [`web/docs/OPERATIONS.md`](web/docs/OPERATIONS.md), [`web/docs/REVENUE_API.md`](web/docs/REVENUE_API.md).

- **Phase 5:** Experiments lab (Welch t-test, winner only at p < 0.05 with enough samples), KPI progress from real data, feedback of experiments/lessons/KPIs into every cycle plan.
- **Phase 6:** Product Intelligence (suggestions traced to findings, Markdown export); Revenue Intelligence (signed conversions API with hashed keys, landing sign-ups, manual entry, UTM + `aura_ref` on tracked links, last-touch attribution).
- **Phase 7:** two-factor sign-in, security headers/CSP, prompt-injection wrapper fix, tenancy tests for all growth tables, SSRF/policy/OAuth security tests, Playwright e2e (18/18 passed on the installed Chrome), GitHub Actions CI, backup/restore scripts, operations guide, `.env.example`.
- **Migration 0004** (additive). **Checks:** `tsc` clean · `vitest` **379/379** · `eslint` 0 errors · `pnpm build` passed · e2e 18/18.
- **Live:** product intelligence produced 3 evidence-linked suggestions ($0.0015); experiment review ran (no design at autonomy level 3, as intended); conversions API rejects calls without a key (401); all new pages render with the CSP active.
- **Not done:** Docker images not built (no Docker here); PostgreSQL row-level security not enabled (app-level isolation, tested).

## Phase 8: customer acquisition and production deployment (2026-12-24, night)

Eight parallel agents plus a TikTok agent on a shared foundation (migration 0005, decision log, policy authorization engine). Details: [`web/docs/MAILBRIDGE_VALIDATION.md`](web/docs/MAILBRIDGE_VALIDATION.md), [`web/docs/PRODUCTION_READINESS.md`](web/docs/PRODUCTION_READINESS.md), [`web/docs/DEPLOY.md`](web/docs/DEPLOY.md), [`web/docs/TENANCY.md`](web/docs/TENANCY.md), [`web/docs/SDK.md`](web/docs/SDK.md), [`web/docs/CREATIVE.md`](web/docs/CREATIVE.md).

- **New pages:** Publishing Studio, SEO Intelligence Center, Customer Acquisition Center, Customer Journey, Creative Studio, Decision Timeline, Policies, System Health Center (extended), active sessions (Settings › Account).
- **Content/SEO engine:** articles, tutorials, FAQs, comparison/alternative pages (only with quoted competitor facts), landing pages; every page passes fact, originality (8-word shingles ≤ 15%), quality and compliance checks before it can be approved; JSON-LD without ratings; internal links; freshness and broken-link maintenance; publishing to the AURA-hosted site, WordPress, GitHub (contents API), signed webhook or static HTML/tar; Google Search Console connector (OAuth).
- **Public site** `/p/<product>/<page>`: safe Markdown, canonical/OG tags, sitemaps, robots.txt, cookieless visit counting, landing-page A/B variants, sign-ups linked to the page.
- **Acquisition:** business discovery from Wikidata, GitHub, collected evidence and robots-aware company sites (role addresses only); 9-criterion qualification; outreach readiness gate (sender, postal address, legal checklist, SPF/DKIM/DMARC, public unsubscribe URL); suppression lists, daily limits, max 2 steps, one-click unsubscribe; IMAP inbox classification. **Outreach is off** until the owner completes the gate.
- **Journey/revenue:** `/api/v1/events` (batches, HMAC-signed webhooks), `/api/v1/collect` (publishable keys), browser snippet and Node SDK, verified vs attributed revenue, funnel with "not enough data" rules, CAC labelled "operating cost only", data retention per org; experiments with baseline, success criteria, budget (0 in zero-budget mode) and continue/modify/stop recommendations.
- **Autonomy:** policy engine with owner overrides and locked hard rules; level 5 creates campaigns, publishes verified pages, pauses ineffective campaigns (only with enough data); every decision recorded; emergency stop cancels queued and running jobs. Organization stays at **level 3**.
- **Creative Studio:** brand settings; OG/square/story/banner images; SVG infographics; FFmpeg explainer videos with SRT/VTT subtitles; public `/media` route.
- **Connectors:** GitHub, webhook, IMAP, Search Console, **TikTok** (official Content Posting API: inbox upload by default; direct post private until TikTok's audit); honest status matrix (live / tested / awaiting configuration / draft only / credentials expired / unsupported).
- **Security:** PostgreSQL row-level security (migration 0006, role `aura_app`, fail-closed tenant setting) enabled with `AURA_RLS=on`; tenant context per request and per job; session rotation, idle timeout, session list/revoke; tests can no longer open the real database.
- **Ops:** production compose (db, web, worker, Caddy, backup service, resource limits, FFmpeg, shared data volume, Docker secrets), `/api/health` with worker/queue checks, token-protected `/api/metrics`, deploy script, rollback by image tag, `pnpm audit` (no known vulnerabilities) in CI, Dependabot.
- **Checks:** `tsc` clean · `vitest` **541 passed, 1 skipped** (35 files) · `eslint` 0 errors · `pnpm build` passed · e2e **18/18**.
- **Live (local):** 5 MailBridge pages written; 2 passed every check and were published on the AURA-hosted site (render verified, JSON-LD, sitemap); 3 held as drafts by the strict fact check; creative kit generated (4 images, 2 infographics, 1 video with subtitles); business discovery returned low-scored universities with "no evidence of need" stated. AI cost ≈ $0.08.
- **Incident:** a unit-test run opened the real dev database while the dev server had it open and corrupted its checkpoint. Recovered by pointing the control file at the last valid checkpoint (all 41 tables read back intact; at most ~1 hour of autopilot activity lost). Guard added: tests now refuse to open the real database.

## Production (2026-12-25 to 2026-12-27)

- **Running on the Ubuntu server** (Docker Compose in `/opt/aura/web`: db, web, worker, Caddy HTTPS on port 9443, backup). PostgreSQL 18 with row-level security on (`AURA_RLS=on`). Current release **v1.0.104** (bug-fix pass, 2026-12-28).
- **Self-update:** every push to `main` that passes CI becomes a GitHub release `v1.0.<run>`. Settings › Updates shows it (checked every 15 minutes; falls back to the public releases feed when the GitHub API rate-limits) and installs it with one button: backup first, health check, automatic rollback on failure. Verified by clicking the button for v1.0.88 → v1.0.97.
- **Live publishing:** Mastodon, Bluesky and LinkedIn publish for real; SMTP is connected. Organization: autonomous mode, autonomy level 5, zero-budget mode on (blocks paid actions such as X API posts, not AI).
- **Products:** MailBridge (its address is the GitHub repository, which has no homepage) and YAVUKO (yavuko.com).
- **Daily social cadence:** for each connected channel, a daily number of posts at spread-out times (Bluesky and Mastodon 4, LinkedIn 1), angles rotated; the first Mastodon post of the day carries the latest ad video; drafts over the length limit are shortened once instead of dropped.
- **Brand from the product's website:** logo, main image, colours and Google Fonts are read from the site (monthly, or with "Import from website" in Creative Studio) and used in every image and ad video. Colours set by hand are kept.
- **Ad videos:** AI-scripted per product (hook → problem → solution → features → call to action) from verified facts only, rendered in the brand with transitions and subtitles, 16:9 / 9:16 / 1:1. The cadence makes a fresh ad every 2 days.
- **Ad openings learn from results:** five openings (problem, outcome, curiosity, how it works, who it is for). Each is tried on 2 measured posts; after that the best score (reactions + 2 × link clicks per post, last 60 days) is used and one ad in five re-tests another. Creative Studio shows the table and the reason for the next pick.
- **Best local times and a Claude editor (v1.0.99):** each product has an audience region; posts go out at each platform's local peak hours with weekend rules, outreach only in the recipient's business hours, and a senior-editor review (8-point checklist) rewrites weak drafts and drops very weak ones.
- **14 automatic channels (2026-12-27):** new official-API connections for Instagram (Reels uploaded from storage; pictures need a public address), Threads, YouTube Shorts (Google keeps uploads of unaudited API projects private and AURA says so), Pinterest (pictures sent as bytes), Telegram channels, Hashnode (blog), Reddit (only in a subreddit the account moderates) and Google Business Profile (Google approves API access). Every connection can be shared or belong to one product: a product uses its own account first, else a shared one, never another product's. Each product can send outreach and lead emails from its own mailbox on its own domain; readiness (SPF, DKIM, DMARC) is checked per product. Questions found in public communities become articles; published articles are republished once on DEV, Hashnode or WordPress with the original as canonical link. AURA never replies in other people's communities and never submits directory listings (platform rules); there is no browser-clicking automation by design.
- **Backups:** nightly at 03:00 UTC (database dump + media archive, 14 kept) in the `backups` volume on the same server. **Restore drill passed on 2026-12-27:** the 2026-12-26 dump restored into a scratch database with no errors, all 52 tables present, row counts equal to the live database for everything created before the backup; scratch database dropped afterwards.
- **Backup & move (v1.0.103):** Settings › Backup & move (server owner only). **Make backup** has the host dump the database; **Download** streams one `.aura` file, encrypted with the owner's passphrase, holding the database, all generated pictures and videos and the server's secret key, with an option to pause this server afterwards. On a new server (for example the live one with a public domain), **Restore** uploads the file. AURA checks the passphrase and every part, unpacks the media, saves a safety copy, replaces the database, adopts the old key, restarts and waits for health. If anything fails, the previous data and settings are put back. Backups from a newer AURA are refused.
- **Bug-fix pass (v1.0.104):** zero-budget mode no longer schedules X posts (X charges per post); posting hours east of UTC (Sydney, Tokyo) keep to the audience's local weekdays; outreach and follow-ups waiting for business hours no longer block the ones behind them; an article published to WordPress is not copied back onto the same site; a long media unpack during a restore is no longer mistaken for an interrupted one.

## Architecture (short)

- `src/app` UI and server actions · `src/server/auth*` identity · `src/server/ai` providers + budget gateway · `src/server/jobs` durable queue + worker · `src/server/agents` the five agents, orchestrator, publishing executor · `src/server/policy.ts` deterministic rules · `src/server/connectors` Mastodon, SMTP · `src/db` schema, migrations, seed.
- Agents **propose** (Zod-validated output) → `policy.ts` **decides** (allow / needs approval / deny / simulate / manual) → executors **act** with idempotency keys. No model output can change policy, budgets or permissions.
- Production: `docker compose up -d` runs PostgreSQL, web, a separate worker and Caddy (HTTPS). Development: one process with embedded PostgreSQL and an in-process worker.

## Decisions

- **Custom PostgreSQL queue instead of pg-boss**: works identically on embedded PGlite (dev/tests) and PostgreSQL, keeps one dependency fewer, gives full control over leases and reconciliation.
- **Direct HTTPS calls to providers instead of SDKs**: one adapter interface, consistent timeouts/retries/usage accounting.
- **Tenant isolation in two layers:** every query is filtered by organization (tested), and PostgreSQL row-level security (Phase 8, `AURA_RLS=on`) enforces it in the database. Dev (PGlite) uses the app layer only.
- **Default mode is safe testing** and the default AI budget is $0 (only free providers are used).
- **Paid models without configured prices are never called** — cost must be controllable.
- Mastodon chosen as the first live connector: official API, free, no app review.

## Blocked on the owner

1. **A public address.** `AURA_PUBLIC_URL` is the server's local-network address (`https://172.16.43.152:9443`), so tracking links, the hosted pages, sign-ups and email unsubscribe links do not work for outside readers. Planned: a Cloudflare tunnel (needs the tunnel token).
2. **Outreach details for Vicezion Technologies:** legal name and postal address, a Zoho mailbox and app password, DKIM selector plus DKIM and DMARC records in Cloudflare, and the owner legal checklist. Outreach stays off until then.
3. **Confirmed product facts:** pricing and audience for MailBridge and YAVUKO; a website (homepage) for MailBridge so its brand can be read.
4. **Off-site backups:** backups are kept only on the same server. Set `BACKUP_UPLOAD_CMD` (for example an rclone copy to another machine or bucket).
5. Optional: `AURA_UPDATE_TOKEN` / `GITHUB_TOKEN` on the server (higher GitHub limits for update checks and research); Reddit and Product Hunt tokens (their terms restrict commercial use).

## Known limitations

- X, Facebook, Instagram and YouTube are manual or blocked: X posts cost money per post, so zero-budget mode fails them (4 X posts are still scheduled and will fail the same way unless X is allowed a budget or removed from plans).
- Ad videos are silent (subtitles only).
- Prospect discovery suggests organisation types and role addresses only; it never invents contacts.
- No billing (intentionally).
- SMTP cannot be made perfectly idempotent: a crash between the provider accepting a message and the database update could resend once.

## Next steps

1. Public address (Cloudflare tunnel) so link clicks are measured; ad openings are then scored on clicks as well as reactions.
2. Complete the outreach gate (item 2 above) and send the first proposals.
3. Fill in product facts and MailBridge's homepage.
4. Off-site backup upload; repeat the restore drill monthly.
