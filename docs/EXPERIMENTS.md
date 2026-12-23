# Marketing experiments

Compare marketing variants honestly: results come from events AURA already recorded, a stated statistical
test, and a stopping condition fixed before the experiment starts. An experiment never changes anything
elsewhere; concluding records a decision and a note only.

## Feature record

| Item | Value |
| --- | --- |
| Tenant owner | Organization (tenant); an experiment belongs to one workspace and optionally one product |
| Roles | read `workspace:read` (viewer and up); create, edit draft, start, stop, conclude, delete draft `workspace:write` (default deny) |
| Entitlements | none new: experiments consume database rows and a bounded beat evaluation (at most 25 running per workspace, 500 evaluated per sweep) |
| Consumed resources | `experiments`, `experiment_variants` rows; read queries over tracked-link clicks, analytics events, email messages and events |
| Metering | none (no billable external resource); evaluation cost is bounded by the caps above |
| Audit | `experiment.create`, `.update`, `.delete`, `.start`, `.stop`, `.conclude` by the acting user, `.ready_to_conclude` by the beat (recorded under the creator's id; the action name marks it as system-made), all in the mutating transaction |
| Failure handling | an unmeasurable variant (missing artifact, no tracked links, email tracking off) is reported as unavailable, never as zero; one failing experiment never stops the beat sweep; lifecycle calls are idempotent per `Idempotency-Key` |
| Export / deletion | tenant export includes `experiments` and `experiment_variants`; deleting a workspace or tenant cascades both tables; only drafts are deletable individually (started experiments are evidence) |
| Profiles | all deployment profiles (self-hosted, cloud) |

## Measurable metrics

Only metrics AURA actually records are offered (`GET .../experiments/metrics`):

| Metric | Variant artifact | Measured as |
| --- | --- | --- |
| `link_clicks` | tracked link, or a publication / content asset (their tracked links are summed) | clicks recorded on `/l/{slug}` in the window; compared as counts |
| `landing_conversion_rate` | same artifacts; needs a goal event name | of visitor-days that landed through the variant's link (`utm_id` = slug on a pageview), the share that fired the goal event later the same UTC day |
| `email_click_rate` | email campaign | sent messages (sent in the window) with at least one recorded click |
| `email_open_rate` | email campaign | same with opens; unreliable (image blocking, mail-privacy proxies), prefer clicks |

Not offered, deliberately: publication engagement (likes/reposts/replies). Providers return no reach or
impressions to use as a denominator, and one post per variant gives no variance to test. Revenue, ad spend
and anything not stored are not available.

Limits that the console states next to each result: click counts assume similar audience sizes per variant
(no exposure denominator is recorded); landing conversion counts visitor-days because visitor hashes rotate
daily and requires aura.js plus a goal event; email rates need email tracking enabled; raw clicks are kept
90 days and raw analytics events for the site's retention, so results are frozen when they become ready.

## Statistics

* Proportions: pooled two-proportion z-test, two-sided, with a confidence interval for the difference in
  rates (unpooled standard error).
* Counts: equal-exposure conditional test `z = (b - a) / sqrt(a + b)` with a confidence interval for the rate
  ratio `b / a`.
* Every variant is compared with the control. With `k` comparisons the threshold is Bonferroni-adjusted:
  `alpha / k`; confidence intervals use the same adjusted level. Default alpha 0.05 (0.01 to 0.2 allowed).
* The normal approximation is trusted only with at least 5 events and 5 non-events per arm (counts: at least
  10 events across both arms). Otherwise the comparison is "insufficient data" with the reason.
* Minimum sample per variant: clicks for count metrics, trials (recipients or landing visitor-days) for rate
  metrics; at least 20 and set by the author.

## Stopping rules and verdicts

The author chooses a rule at creation; it cannot be edited after start.

* `end_date`: ready when the end date is reached.
* `min_sample`: ready when every variant reaches the minimum sample, or the end date, whichever is first.
  Significance is evaluated once, at that stopping point, and is not a stopping trigger: stopping the moment
  a test turns significant would inflate false positives (peeking).

Verdict, computed only from the recorded events in `[starts_at, min(now, ends_at, stop point)]`:

| Verdict | Meaning |
| --- | --- |
| `in_progress` | stopping condition not met; live numbers are a preview, no winner can be declared |
| `stopped_early` | a human stopped it before the condition was met; no winner |
| `insufficient_data` | condition met but a variant is below the minimum sample, has too few events or is unmeasurable; no winner |
| `winner` | condition met, all comparisons reliable, at least one variant significantly better than the control; the best estimate is the winner |
| `control_better` | a variant is significantly worse and none better; no winner |
| `no_significant_difference` | condition met, nothing significant |

## Lifecycle

`draft` -> `running` -> (`ready_to_conclude`) -> `stopped` -> `concluded`.

* Draft: editable (variants 2 to 4, exactly one control, each linked to a real artifact verified in the same
  workspace), deletable. Starting freezes the definition so a result cannot be tuned.
* `ready_to_conclude` is set only by the beat task `aura.sweep_experiments` (every 15 minutes; discovery via
  the SECURITY DEFINER `due_experiments(limit)`, identifiers only). It freezes the result snapshot at that
  moment, writes an audit event and never applies a change. A human can `stop` (from running or ready) or
  `conclude` (from ready or stopped).
* Conclude records `decision` (`adopt_winner`, `keep_control`, `inconclusive`) and a note of at least 10
  characters. `adopt_winner` is rejected unless the frozen verdict is `winner`. It records only: no content,
  link or campaign is modified.
* A manual stop before the condition is met freezes a `stopped_early` result.

## API

All under `/api/v1/tenants/{tenant_id}/workspaces/{workspace_id}/experiments`: `GET /metrics`,
`POST` (create draft with variants, `Idempotency-Key`; same key and body replays with 200, different body is
409), `GET` (cursor list, `status`, `product_id`), `GET /{id}`, `PATCH /{id}` (draft only, `version`),
`DELETE /{id}` (draft only), `POST /{id}/start|stop|conclude`, `GET /{id}/results` (live, or the frozen
snapshot once ready or stopped).

## Agent proposals (follow-up)

The model records `origin` (`human` | `agent`; agents are not wired yet). A Marketing Director proposal hook
is a follow-up: it must create a draft only (`origin = agent`), never start it, and the start and conclude
steps stay human-approved. Not implemented in this slice because it needs a tool grant, an approval surface
and prompt-injection review of the experiment text; there is no autonomous path.

## Operations

* Migration `20261231_0028` (down revision `20261231_0025`; re-chain when merging with parallel migrations).
* Forced RLS on both tables; the runtime role is tenant-bound. Artifact references have no foreign keys so
  deleting a link or campaign never destroys experiment evidence; a missing artifact shows as unavailable.
* Console: Campaigns > Experiments (`/experiments`, `/experiments/:id`).
