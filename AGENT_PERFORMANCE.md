# Agent performance (AI workforce scorecards)

Code: `backend/app/ops/performance.py`, route `GET /api/v1/tenants/{t}/workspaces/{w}/agent-performance?days=30&product_id=`, console Settings > AI workforce (`frontend/src/features/oversight/AiWorkforceSettings.tsx`). No migration and no new storage: everything is computed on read from rows the platform already records.

## Governance record

| Item | Decision |
|---|---|
| Tenant owner | Organization (tenant); every query is filtered by `tenant_id` and `workspace_id` inside `tenant_transaction` under forced RLS |
| Roles | Any workspace member can read (`Permission.WORKSPACE_READ`: viewer and above); there is no write path |
| Entitlements / metering | None consumed; read-only aggregate queries over bounded windows (at most 180 days) |
| Audit | Reads are not audited (same as `agent-runs`); nothing is mutated |
| Failure handling | Authorization failure is 403; a database error is a 5xx with no partial data |
| Export / deletion | No stored data. The source rows (`agent_runs`, `ai_requests`, content, approvals) already follow the lifecycle export and deletion |
| Deployment profiles | Available in every profile that has the oversight module |

## Period and trend

`days` is 1-90 (the console offers 7, 30 and 90). The current period is `[now - days, now)` and the previous period is the equal-length window before it. A trend is `current - previous` in rate points (0.10 = ten points) or in the metric's own unit; it is `null` when either side has no data.

## Metrics and definitions

All counts use runs created in the period. A run is "finished" when its status is `succeeded`, `failed` or `blocked`; `queued`, `running` and `cancelled` runs are shown but are not in any rate.

| Metric | Definition | Not recorded when |
|---|---|---|
| Completion rate | succeeded / finished | no finished runs |
| Failure rate, blocked rate | failed / finished, blocked / finished | no finished runs |
| Top error codes | `agent_runs.error_code` of failed and blocked runs, up to 5 | (empty list) |
| Median and p90 run time | `finished_at - started_at` (PostgreSQL `percentile_cont`) over runs with both timestamps | no run has both timestamps |
| Average steps | mean `step_count` of finished runs | no finished runs |
| Tokens, cost, model mix | `ai_requests` joined through `agent_runs.gateway_request_ids` (same tenant and workspace); cost is the sum of recorded `cost_estimate_usd` and is marked an estimate unless every linked request has a cost and `cost_certain` | no run has a linked request; cost: no linked request recorded a cost |
| QA outcomes | `content_qa_results` for the agent-authored versions (`author_type = 'agent'`) of assets whose `created_by_run` is one of the agent's runs; reasons are the checks that warned or failed | the agent created no assets (for example research and strategy agents) |
| Human outcomes | the latest `approvals` decision per asset the agent created: approved, rejected, awaiting decision | the agent created no assets |
| Published | assets created by the agent with `published_at` set or a `published` publication | the agent created no assets |
| Tracked clicks | clicks on `tracked_links` whose `publication_id` is a published publication of those assets | no tracked link is attached to those publications |

Only agents that ran in the period get a scorecard. A figure is `null` (the console prints "Not recorded") whenever its basis was not recorded; it is never shown as zero or estimated. A human edit followed by approval is still attributed to the agent that created the asset; edits are not scored.

## Improvement suggestions

Suggestions are produced by fixed rules over the metrics above (`suggest()` in `performance.py`). Each carries a stable `id`, the `agent_key`, the `rule`, a `severity` (`attention` or `info`), advisory text and the numbers that triggered it. Samples below the minimum never trigger a rule.

| Rule | Fires when | Advice |
|---|---|---|
| `repeated_error` | one error code on 3 or more failed or blocked runs | text mapped from the code (context window, output limit, missing capability, emergency stop, tool grants, provider unavailable, transient, rate limit, quota, auth, policy), otherwise "review the failed runs" |
| `low_completion` | at least 5 finished runs and completion below 70% | review the most common error codes |
| `qa_failures` | at least 5 evaluated drafts and at least 30% failed QA | advice by the most flagged check (for example `claims_evidence`: add knowledge sources) |
| `frequent_rejection` | at least 4 decided drafts and at least 50% rejected | read the rejection notes, refine the profile or brief |
| `declining_completion` | completion fell 15 points or more versus the previous period, at least 5 finished runs | check what changed (model, provider, knowledge sources) |
| `slow_runs` | p90 run time of 120 s or more, at least 5 finished runs | consider a faster model |

Thresholds are constants at the top of `performance.py`; changing them is a code change with tests.

## No autonomous change

Suggestions are advisory text only. The module has no write path, no job and no call into policy, credentials, billing, routing or prompt code, and a unit test pins the suggestion model to text fields. A person must make any change through the existing settings and their audit trail. Dismissing a suggestion is not implemented, so no storage or migration was added.

## Tests

`backend/tests/test_agent_performance.py` (metric math, rules, cost flags, auth/role/validation) and `backend/tests/integration/test_postgres_agent_performance.py` (seeded runs, requests, QA, approvals, publications and clicks; cross-tenant denial including a run that references another tenant's request id; role checks). Frontend: `frontend/src/test/aiWorkforce.test.tsx` ("Not recorded" states). Counts are recorded in `TESTING.md`.
