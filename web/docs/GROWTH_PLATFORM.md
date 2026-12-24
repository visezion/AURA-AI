# AURA growth intelligence platform

How AURA researches a market, finds and scores opportunities, drafts strategies and turns them into
marketing work, with the rules that keep it honest. Status as of 2026-12-24.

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

## 5. Roadmap

| Phase | Scope | Status |
|---|---|---|
| 1 | Audit, architecture, data model | Done |
| 2 | Market, competitor, customer intelligence | Done — verified live for MailBridge |
| 3 | Opportunity scoring, knowledge graph, strategy studio | Done — scoring verified live; strategies need a person's approval |
| 4 | Zero-budget organic growth: SEO, directories, community | Done — drafts only, a person posts/submits |
| 5 | Experiments lab, feedback loops | Planned — `experiments` table exists; no runner yet |
| 6 | Product intelligence, revenue attribution | Planned — leads/pipeline exist; no revenue data source |
| 7 | Hardening: RLS, 2FA, Docker deployment, Playwright e2e | Planned |

Known limits: Bluesky search needs credentials; Product Hunt and Reddit are off until their tokens are
set and their API terms allow your use; unauthenticated GitHub search is heavily rate limited (set
`GITHUB_TOKEN`); competitor page discovery uses common paths (/pricing, /features, /changelog), not links.
