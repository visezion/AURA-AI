# Campaigns and the Marketing Director cycle

Code: `backend/app/campaigns/` (`planning.py` pure logic, `service.py` CRUD/plan/performance, `director.py` agent, `cycle.py` autonomous cycle + sweeper), routes in `backend/app/api/routes/campaigns.py`. Migration `20261226_0014`.

## Feature contract

| Item | Value |
|---|---|
| Tenant owner | Organization; all four tables carry tenant_id + workspace_id, composite FKs, forced RLS. `campaigns` additionally has an owner-role policy used only by the `due_campaigns()` SECURITY DEFINER sweeper (returns ids only) |
| Roles | read `workspace:read`; write `workspace:write`; autonomy `autopilot` (set, or activate an autopilot campaign) needs `automation:manage` (owner, admin) |
| Entitlements | `campaigns.active` (community 5), checked on activate (stock check). Drafting consumes `content.generations.monthly` and `ai.requests.monthly` through the Content Agent / gateway; publishing consumes `publications.monthly` |
| Audit | `campaign.created/updated/activated/paused/archived/auto_paused/completed`, `campaign.automation.updated`, `campaign.strategy.generated`, `campaign.themes.adjusted`, `campaign.slot.*`, plus content `content.submitted/approved` |
| Failure handling | Per-slot compare-and-set transitions, max 2 draft attempts, bounded drafts per cycle, auto-pause on repeated failures, QA failures at the threshold, or a revoked accountable user |
| Export/deletion | Rows cascade with workspace/tenant; no secrets stored (only the accountable user's issuer/subject, as in `agent_runs`) |
| Profiles | All deployment profiles. Budget is fixed at zero (DB check); ad spend is out of scope |

## Model
- `campaigns`: objective, status, dates, channels, cadence (posts/week per channel), audience notes, key messages, themes (`[{name, weight}]`), success metrics (only `likes|reposts|replies`, what publishing collects), strategy proposal, version, accountable user, failure counters, lease (`next_cycle_at`).
- `campaign_plans`: slot = (campaign, channel, planned_at) unique; status `planned|drafted|approved|scheduled|published|skipped`; links to agent run, content asset, publication.
- `automation_policies` (one per campaign): `manual|assisted|autopilot` (default assisted), `daily_cap_per_channel`, `allowed_channels` (empty by default, so autopilot approves nothing until allow-listed), `qa_fail_threshold` (3), `max_consecutive_failures` (3), `lookahead_days` (7).
- `campaign_cycles`: one row per cycle key with outcome, summary counts and the evaluator reasoning.

## Marketing Director (`marketing.director` v1)
Tools: `product.profile`, `knowledge.retrieve`, `campaign.performance` (aggregates only). Strict JSON: `key_messages`, `themes`, `cadence`, `data_assessment`. Data sufficiency is computed from `metric_observations`, never trusted from the model; with no data the stored assessment says so. The result is stored in `campaigns.strategy`; messages, themes and cadence are applied only where the campaign has none (otherwise the user applies them with PATCH). Plan slots for the look-ahead window are generated.

## Cycle (`campaign.cycle`)
Beat `aura.sweep_campaigns` (every 300 s) calls `due_campaigns()` and enqueues one job per due campaign (idempotency key bucketed by the campaign interval). Each cycle claims a lease, checks emergency stops (`ai` gates drafting, `publishing` gates scheduling; unknown = stopped), re-authorizes the accountable user, then: evaluates themes, tops up slots, and advances each slot one stage:
1. `planned` -> Content Agent run through the existing generation service (key `campaign-slot:{slot}:{seq}`) -> `drafted`.
2. `drafted`: QA fail -> `skipped` (counts toward the threshold); assisted/autopilot submit the draft for review; autopilot approves as actor `system:autopilot` (accountable user recorded) only if QA=pass, all claims supported, channel allow-listed and the daily cap not reached, writing a `policy_decisions` allow or deny; otherwise a human approves and the slot follows.
3. `approved` -> publishing service (`create_publication`) to the active connection of the slot's provider -> `scheduled` (no connection, e.g. blog/email: waits, not a failure).
4. `scheduled` -> `published` / `skipped` from the publication result.
Evaluator: with at least 3 observed posts per theme, mean engagement below 0.5x the campaign mean halves the weight (floor 0.1), above 1.5x raises it 25% (cap 3); otherwise unchanged. Reasoning is stored in `campaign_cycles.reasoning`.

## Settings
`AURA_CAMPAIGN_CYCLE_INTERVAL_MINUTES` (informational default 60; per-campaign `cycle_interval_minutes` is used), `AURA_CAMPAIGN_MAX_DRAFTS_PER_CYCLE` (3), `AURA_CAMPAIGN_SWEEP_BATCH` (100).

## Limitations
Metric-driven adjustment is a simple deterministic evaluator; no ad spend, no signups/traffic metrics (not collected); Mastodon/Bluesky only for automated scheduling.
