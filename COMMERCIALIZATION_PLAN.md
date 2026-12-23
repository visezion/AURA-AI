# Commercialization Plan (90 days)

Status: DRAFT for owner review. Written 2026-12-23 from repository evidence (`FEATURES.md`, `TESTING.md`, `BILLING.md`, `docs/AI_GATEWAY.md`, `docs/MCP.md`, `docs/OPENCLAW_EVALUATION.md`).
Rule for this document: nothing here is a result. There are no recorded customers, revenue, campaigns or prices paid. Every number that is not in the repo is marked TBD or "assumption".

AURA is not built on OpenClaw (ADR-053, proposed, keeps AURA's own agent runtime and AI gateway).

## 1. Starting position (verified from the repo)

| Fact | Source |
|---|---|
| Multi-tenant platform, organization = tenant, workspace = child, forced RLS | `TENANCY.md`, `FEATURES.md` |
| Self-hosted LAN stack runs on the owner's server; smoke 12/12, backup-restore drill, load 425.8 rps / 0% errors | `FEATURES.md` (Operations row), `TESTING.md` |
| Real flow on the server with a local Ollama model: research, content, strategy, approvals, email, leads | `TESTING.md` (2026-12-23 MailBridge run) |
| Publishing to Mastodon and Bluesky implemented; not exercised with real accounts | `docs/PUBLISHING.md`, `TESTING.md` ("Not covered") |
| Stripe adapter implemented, no live Stripe test; Paddle is an unverified skeleton | `BILLING.md`, `FEATURES.md` |
| Single seeded plan `community` with fixed quotas (e.g. 1000 AI requests, 300 publications, 5000 emails per period) | `backend/app/cli.py` |
| Several rows are "awaiting first CI run" or "live tests in progress", so not Verified | `FEATURES.md` |
| Customers, revenue, campaigns published, feedback | None recorded |

Consequence: the first 90 days are about proving that the product works for real people, not about revenue.

## 2. Two commercial models

### 2.1 Bring Your Own AI (BYO)
The customer supplies the AI; AURA supplies orchestration, tenancy, policy, audit and publishing.
- Customer API keys (stored as encrypted references; AI keys are `env:` references or the sealed secret store; `docs/AI_GATEWAY.md`, `SECURITY.md`).
- Bundled local model on self-host: zero-click "Local AI (Ollama)" provider per organization (ADR-052). No per-token cost; costs CPU/RAM (see `OPERATING_COSTS.md`).
- MCP connection: the customer runs their own Claude Code, Codex or other MCP client with their own official sign-in; AURA only issues an AURA access token (`docs/MCP.md`). Real external clients are untested (`FEATURES.md`).
- Cost to AURA: infrastructure only. Pricing candidate: software/seat/organization subscription (TBD after section 5 measurements).

### 2.2 Managed AI
AURA supplies an included AI allowance.
- Funded only through official commercial provider API agreements (API keys under AURA's own commercial account, or provider-approved hosted programs).
- Never a shared personal subscription: no pooling of an individual's Claude/ChatGPT plan across customers. ADR-053 limits plan-funded "subscription workers" to self-hosted single-owner installs.
- Mechanisms that exist: `ai.requests.monthly` entitlement, per-tenant spend cap, fail-closed zero-cost mode, request ledger with `cost_estimate_usd` and `cost_certain` (`docs/AI_GATEWAY.md`).
- Not yet implemented/decided: a managed provider connection owned by the platform rather than the tenant, provider commercial terms, margin. Marked TBD.
- Cost to AURA: variable per request. Must be measured before any price (section 5).

Recommended sequencing: BYO first (no variable cost, matches the verified self-host path); Managed AI only after cost per active organization has real data and the owner approves a provider agreement.

## 3. Phases

Dates are relative to Day 0 = the day the owner approves this plan. Durations are targets, not commitments.

### Phase 1 - Validation (Days 0-14)
Goal: prove the product works on the owner's own products, with evidence, before inviting anyone.
- Activities: close "awaiting first CI run" rows (push, run CI, record run ids); run `scripts/ops/run-live-tests-docker.sh` on the server (needs owner approval per `HANDOVER.md`); connect a real Mastodon and Bluesky account; register MailBridge as the first customer product (`docs/marketing/AURA_AI_PROFILE.md`, `docs/marketing/PRODUCT_PORTFOLIO.md`); owner supplies product facts.
- Owners: Owner (accounts, facts, approvals). Engineering agents (CI fixes, tests, docs). Research agents (market and competitor findings into `MARKET_INTELLIGENCE.md`).
- Entry: owner approves this plan.
- Exit (all must be true and recorded in `TESTING.md` / `FEATURES.md`):
  1. CI green on the pushed main, run id recorded.
  2. Live suite passes on the server.
  3. At least one real post published to a real channel through AURA and its metrics read back (`metric_observations`).
  4. Owner supplied the facts listed in `docs/marketing/PRODUCT_PORTFOLIO.md` for at least one product.
- Decision point D1 (owner): which products are promoted first; whether to grant platform admin (`--grant-platform-admin`) and lock bootstrap.

### Phase 2 - Autonomous organic marketing (Days 15-45)
Goal: AURA markets itself and MailBridge with zero ad spend, under human approval, and produces measured data.
- Activities: execute `GROWTH_STRATEGY.md` channels that AURA can run today (Mastodon, Bluesky, consented email, cookieless analytics, tracked links). Start in `assisted` autonomy (humans approve); move a campaign to `autopilot` only with an allow-listed channel and daily cap (`docs/CAMPAIGNS.md`). Log every campaign in `CAMPAIGN_RESULTS.md` and every test in `EXPERIMENT_LOG.md`. Weekly report in `WEEKLY_GROWTH_REPORT.md`.
- Owners: AURA agents draft, QA, schedule and measure; Owner approves the first content, connects accounts, decides autopilot.
- Entry: Phase 1 exit met.
- Exit:
  1. At least 4 consecutive weekly reports recorded.
  2. Campaign and analytics data exist for at least 2 channels (visits from tracked links, signups from the consented form).
  3. Zero compliance incidents (no unconsented mail, no policy-blocked post bypassed). Blocked items are documented.
  4. A recorded list of what worked/failed in `EXPERIMENT_LOG.md`.
- Decision point D2 (owner): enable autopilot for any channel; any spend (domain, hosting, SMTP relay, directory listing fees). Default is no spend.

### Phase 3 - Private beta, 10-20 real users (Days 30-70, overlaps Phase 2)
Goal: learn from real people. Not a sales phase.
- Recruitment: only people who opted in (newsletter double opt-in, direct inbound, owner's personal network by personal invitation, community participation within rules). No purchased lists, no unsolicited bulk mail, no incentives that fake engagement.
- Activities: invite in small batches; onboarding via the console; collect structured feedback into `CUSTOMER_FEEDBACK.md`; track activation in `BUSINESS_METRICS.md`; run `LAUNCH_CHECKLIST.md` beta section first.
- Entry: Phase 1 exit plus `LAUNCH_CHECKLIST.md` "Private beta" items complete, legal drafts marked for lawyer review and beta terms shown to users.
- Exit:
  1. 10-20 users have signed up (counts from the platform, not estimates).
  2. At least N users reach the activation event defined in `BUSINESS_METRICS.md` (N set by the owner at D3).
  3. Feedback from at least 5 users recorded verbatim with consent to quote.
  4. No unresolved critical/high security finding; backup restore drill re-run.
- Decision point D3 (owner): beta invitation list, activation target N, whether beta is free, who answers support.

### Phase 4 - Commercial preparation (Days 45-80)
Goal: be able to charge safely; do not charge yet.
- Activities: set prices from section 5 data; define BYO and Managed plans as plan versions (`billing-price` CLI maps plan version to provider price); Stripe in TEST mode only; lawyer review of `docs/legal/*`; finish tax, refund, regional availability review (blocked per `BILLING.md`); status page and incident process; support channel.
- Owners: Owner (company entity, bank/Stripe account, lawyer, tax). Agents (plan definitions, checkout tests in test mode, docs).
- Entry: Phase 3 exit, or at minimum 10 beta users with feedback.
- Exit:
  1. Stripe test-mode lifecycle verified end to end (checkout, webhook, grace, suspend, recover) with recorded evidence.
  2. Legal documents reviewed by a qualified lawyer and approved by owner.
  3. Prices approved by owner with the cost data recorded in `OPERATING_COSTS.md`.
  4. `LAUNCH_CHECKLIST.md` "Public launch" items complete or explicitly waived by the owner.
- Decision point D4 (owner, required): approve live payments. AURA agents must never switch Stripe to live mode on their own.

### Phase 5 - Launch (Days 80-90)
- Activities: public announcement through approved organic channels; directory and community submissions; website live with accurate claims; monitor first-week metrics.
- Entry: D4 approved and D5 approved.
- Decision point D5 (owner, required): public launch go/no-go, including any announcement that makes claims about security or compliance (none may be made without evidence).
- Exit (day 90 review): all checklist items closed; `WEEKLY_GROWTH_REPORT.md` and `BUSINESS_METRICS.md` summarize actuals; owner decides the next 90 days.

## 4. Decisions that always require the owner

| Decision | Why |
|---|---|
| Any spend (hosting, domains, SMTP relay, directories, tools) | Zero-ad, zero-required-spend principle (`PROJECT.md`) |
| Live payments, prices, refund policy, taxes | `BILLING.md` blocks until owner/legal review |
| Public launch and public claims | Reputation and legal risk |
| Provider agreements for Managed AI | Terms and cost exposure |
| Enabling autopilot publishing per channel | Policy gates in `docs/CAMPAIGNS.md` |
| Granting platform admin / locking bootstrap | `HANDOVER.md` open items |
| Company entity, legal name, jurisdiction, contact | Placeholders in legal drafts |
| Whether to adopt ADR-053 subscription workers | ADR is proposed only |

## 5. What must be measured before setting prices

All values come from AURA's own data; none exist yet.

| Measure | Source |
|---|---|
| AI cost per request, per organization, per month (BYO: 0 to AURA; Managed: from ledger) | `ai_requests.cost_estimate_usd`, `cost_certain`; only sum rows with `cost_certain = true` and report the uncertain remainder separately |
| AI requests per active organization per month | `usage_events` for `ai.requests.monthly` |
| Content generations, publications, emails per active org | `usage_events` (`content.generations.monthly`, `publications.monthly`, `emails.monthly`) |
| Infrastructure cost per organization | Owner's hosting cost / active organizations (TBD input) and container resource use from Prometheus |
| Storage per organization | `storage.bytes` usage |
| Support time per organization | Owner log (TBD) |
| Activation rate and retention | `BUSINESS_METRICS.md` definitions |
| Willingness to pay | Direct beta interviews recorded in `CUSTOMER_FEEDBACK.md`; never assume |

Pricing rule: do not publish a price until at least the cost-per-active-organization figure for the chosen model is measured over a full billing period and the owner has approved it. Use the existing quotas in the `community` plan only as a starting point for limits, not as a price signal.

## 6. Risks to the plan

| Risk | Treatment |
|---|---|
| Features not Verified (`FEATURES.md` "awaiting first CI run") | Phase 1 exit criterion 1-2 |
| Local small model quality (the verified run used `qwen2.5:3b`) may be insufficient for customers | Measure in beta; BYO API keys remain available |
| Publishing never tested with real accounts | Phase 1 exit criterion 3 |
| Billing unverified live | Test mode first, D4 gate |
| Claims about compliance | No certification claims (`COMPLIANCE.md`) |
| Single server, single operator | DR drill, alerts route must be assigned (`OPERATIONS.md`) |
