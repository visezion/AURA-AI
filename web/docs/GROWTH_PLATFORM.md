# AURA growth intelligence platform

How AURA researches a market, finds and scores opportunities, drafts strategies and turns them into
marketing work, with the rules that keep it honest. Status as of 2026-12-24 (all seven phases).

## 1. Audit: what existed before this phase

| Area | Before | Gap against the growth-platform spec |
|---|---|---|
| Research | Market agent read the product page and used the model's general knowledge (stored as *assumption*) | No live public evidence, no sources, no freshness |
| Competitors | Names from the model's knowledge | No discovery from evidence, no monitoring, no comparison |
| Customers | Lead scoring only | No pain/question/objection research |
| Opportunities | None | No scoring, no criteria, no prioritisation |
| Strategy | Per-cycle plan (angles, channels, posts) | No standalone strategies, no KPIs/risks/validation |
| Organic growth | Social posts only | No SEO, directories or community work |
| Governance | Modes, policy engine, AI budget, emergency stop | No autonomy levels, no zero-budget mode |
| Memory | `knowledge` table | No links between records |

Everything that existed is kept: the cycle (research → strategy → content → publishing → sales →
performance), policy engine, job queue, connectors and AI gateway.

## 2. Architecture

One web app, one PostgreSQL database and one job queue. The 32 roles in the spec are **logical
roles** that share 15 runtime agent kinds (see `src/lib/agent-roles.ts` and the AI Department page).
No extra services were created.

```
public sources ──► evidence ──► findings ──► opportunities ──► strategies ──► cycle plan ──► posts
 (official APIs)   (verbatim)   (fact/        (weighted        (draft →        (existing      (policy
                                inference/    scores)          approved by     strategy       decides)
                                hypothesis)                    a person)       agent)
                         └──────────── entity_links (knowledge graph) ────────────┘
```

| Layer | Code |
|---|---|
| Research sources | `src/server/research/sources/*` (Hacker News, Stack Exchange, GitHub, Mastodon, Product Hunt*, Reddit*, Bluesky*), `rss.ts`, `web.ts` (robots.txt + SSRF-safe fetch), `collect.ts` (40-request cap per run, politeness delay, per-source error isolation) |
| Evidence store | `src/server/research/store.ts` — deduplicated by canonical URL, contact data removed, always shown to models inside `<untrusted>` tags |
| Findings | `src/server/intel/findings.ts` — `recordFinding` is the only writer |
| Intelligence agents | `src/server/agents/intel/*` — market, customer, competitor discovery, competitor radar, comparison |
| Opportunities & strategy | `src/server/scoring.ts`, `src/server/agents/opportunity.ts`, `src/server/agents/strategy-studio.ts` |
| Organic growth | `src/server/agents/growth/*` — SEO keywords, directories, community |
| Jobs | `intel.run` (`src/server/intel/run.ts`, `tasks.ts`); cycles also run market research, competitor radar and opportunity scoring in their research stage |
| Planner link | `src/server/intel/context.ts` — the approved strategy and strongest findings go into each cycle plan |

\* needs credentials (see `/settings/research`).

### Data model (migration `0003_growth_intelligence`, additive only)

`evidence`, `findings`, `competitors`, `competitor_snapshots`, `opportunities`, `strategies`,
`keywords`, `listing_targets`, `experiments`, `entity_links`; organisations gain `autonomy_level`,
`zero_budget`, `scoring_weights`. Existing organisations in autonomous mode start at level 3 so
publishing they already allowed keeps working.

## 3. Research rules (enforced in code)

- **Facts must quote their source word for word.** A "fact" whose quote is not found in the cited
  evidence is stored as an *inference*; an inference without evidence becomes a *hypothesis*.
  Hypotheses are capped at 40% confidence, inferences at 80%.
- **Source URL and date come from stored evidence**, never from the model. Findings citing evidence
  that does not exist (or belongs to another organisation) are dropped.
- Every finding has a freshness date (default 30 days) and keeps a person's accept/dismiss decision on
  re-runs.
- Competitor candidates are kept only if their name appears in the cited evidence, and are **never
  confirmed automatically**. Competitor profile items need a quote found on the competitor's page;
  comparison cells are "yes" (with quote) or "unknown" — never "no" without a quote.
- Keyword "signals" are **observed counts** (matching questions, views, points, stars), labelled
  "demand signals (not search volume)". No invented search volumes.
- Community replies are drafts for a person to post; each must answer the question, disclose
  "I make <product>" and stay under 150 words. AURA never posts in communities.
- Directory listings use only product facts; AURA never submits or creates accounts.
- Expected outcomes and KPI targets are labelled **estimates**.

## 4. Governance

| Autonomy level | Effect |
|---|---|
| 1 Research only | Publishing and email denied |
| 2 Prepare | Anything policy would allow needs approval |
| 3 Execute within policy | Previous autonomous behaviour |
| 4–5 | As 3; experiments allowed from level 4 |

Consequential actions (purchases, contracts, pricing, data disclosure, paid promotion) need approval at
every level. **Zero-budget mode** (on by default) denies any post with a cost (X: $0.015/post, $0.20 with
a link), fails closed when a known-paid channel's cost is unknown, denies paid promotion and purchases,
and skips AI routes with unknown billing. Only an owner can change autonomy or zero-budget, and each
change is audited. Emergency stop and pause override everything, including `intel.run`.

Security: official APIs only (no cookies, no scraping of sites that forbid it), robots.txt respected,
SSRF-safe fetching (DNS checked on each redirect, private ranges blocked, size/time limits), credentials
only in server environment variables or encrypted connector rows, external text always treated as data.

## 5. Experiments, product intelligence, revenue (Phases 5–6)

- **Experiments** (`src/server/agents/experiments.ts`, `src/server/stats.ts`, `/experiments`): two variants
  defined by post attributes (angle, channel, with/without link, hour); posts are assigned by filter; the
  metric is engagement (only collected platform metrics), clicks or conversions. Welch's t-test; a result
  is "significant" only with p < 0.05 **and** the minimum sample in both variants — otherwise
  "insufficient data" or "no significant difference". Designing needs autonomy ≥ 4 and a person starts
  each experiment. Concluded results become verified lessons.
- **Feedback loop** (`src/server/intel/context.ts`, `src/server/kpi.ts`): every cycle plan receives the
  approved strategy, strongest findings, running experiments (so each variant gets posts), experiment
  lessons and KPI progress measured from real data ("not measurable yet" when AURA has no data for a KPI).
- **Product intelligence** (`/product-intel`): suggestions grouped from findings, each citing its
  findings and evidence count; confidence capped by the weakest support; Markdown export for the product
  team. Never changes code.
- **Revenue intelligence** (`/revenue`, `docs/REVENUE_API.md`): real conversions only — signed
  `POST /api/v1/conversions` (hashed API keys, scope `conversions:write`, idempotent `externalId`, rate
  limited), landing-page sign-ups, manual entry. Tracked links add missing UTM tags and `aura_ref`.
  Last-touch attribution by channel, post, campaign, UTM; refunds subtract; currencies never mixed.

## 6. Hardening (Phase 7)

- Two-factor sign-in (TOTP + one-time recovery codes; codes count toward lockout).
- Security headers: CSP (`script-src 'self' 'unsafe-inline'` because Next.js inline bootstrap scripts
  need it), frame-ancestors none, nosniff, referrer policy, permissions policy, HSTS when served over HTTPS.
- Prompt-injection: outside text can no longer close the `<untrusted>` wrapper (neutralised at ingestion).
- Tests: tenancy isolation across all 13 growth tables via the real server actions, SSRF, policy bypass
  attempts, OAuth state; 379 unit/integration tests; Playwright e2e (18 tests, installed Chrome, isolated
  copy on port 3100); GitHub Actions CI (type check, lint, tests, build, e2e).
- Operations: `.env.example` lists every variable; Dockerfile/compose reviewed (worker health check);
  `scripts/backup.sh`, `restore.sh`, `backup-pglite.sh`; `docs/OPERATIONS.md` (deploy, restore drill,
  key rotation, incidents).

## 6b. Autopilot (`src/server/agents/autopilot.ts`, hourly job `growth.autopilot`)

For every autonomous product of a running organisation:

| Runs on its own (any level) | Every |
|---|---|
| Competitor change check, experiment review | 1 day |
| Community questions | 3 days |
| Customer insight, product suggestions | 7 days |
| Competitor discovery, keyword research | 14 days |
| Directory scouting | 30 days |
| Market research, opportunity scoring (inside each marketing cycle) | cycle length |

At **autonomy level 5** the autopilot also makes the routine decisions a person makes at lower levels,
each one audited as actor `autopilot`: activate the drafted/approved strategy when none is active (and
complete it after 30 days so a fresh one is drafted), request a strategy from the top opportunity
(score ≥ 50), start planned experiments, confirm competitor candidates that have a website.

Always a person, at every level: posting community replies, submitting directory listings and creating
accounts, connecting accounts, anything that costs money, and changing autonomy, zero-budget or the
emergency stop. Pause and emergency stop halt the autopilot.

## 7. Roadmap

| Phase | Scope | Status |
|---|---|---|
| 1 | Audit, architecture, data model | Done |
| 2 | Market, competitor, customer intelligence | Done — verified live for MailBridge |
| 3 | Opportunity scoring, knowledge graph, strategy studio | Done — verified live |
| 4 | Zero-budget organic growth: SEO, directories, community | Done — verified live; a person posts/submits |
| 5 | Experiments lab, feedback loops | Done — review verified live; no experiment run yet (needs level 4 + a person to start one) |
| 6 | Product intelligence, revenue attribution | Done — product intelligence verified live; revenue needs your product to send real events |
| 7 | Hardening, e2e, CI, operations | Done locally — see limits below |

Remaining limits (honest):
- **Docker images have not been built** — Docker is not installed on this PC; the deployment files are reviewed only.
- **PostgreSQL row-level security is not enabled.** Tenant isolation is enforced in application code and tested
  across every org-scoped table; RLS would need per-request database sessions (a larger change).
- TOTP replay protection is kept in memory per process (one web replica is fine; several replicas share nothing).
- Bluesky search needs credentials; Product Hunt and Reddit need tokens and permission under their terms;
  unauthenticated GitHub search is rate limited.
- Strategy-level revenue attribution only works for posts inside experiments (posts carry no strategy link).

## 7. Phase 8: acquisition, publishing and production (2026-12-24)

- Tasks added to `intel.run`: `content`, `landing`, `site_maintenance` (seo/content agents), `business_discovery`, `outreach`, `inbox` (sales/outreach), `assets` (creative), `campaign_review` (orchestrator). Autopilot cadences: site maintenance and campaign review daily, inbox hourly, outreach daily, content/assets/discovery weekly, landing every 14 days. Recurring job `outreach.send` every 15 minutes (no-op until readiness passes).
- Every autonomous action goes through `authorize(db, org, category)` (`src/server/autonomy/authorize.ts`) and is written to `decisions` (`recordDecision`); see /decisions and /settings/policies.
- Pages are published only after `verifyPage` passes (facts, originality, quality, compliance) and policy allows or a person approves (`publishPage`).
- Public routes use `getSystemDb()` so PostgreSQL row-level security (`AURA_RLS=on`) keeps working for unauthenticated pages; signed-in requests run in their organization's context.
- Reports: `MAILBRIDGE_VALIDATION.md`, `PRODUCTION_READINESS.md`.
