# First-party analytics, tracked links and attribution

Privacy-friendly website analytics owned by the platform: no cookies, no fingerprinting, no raw
IP storage, no third-party processor. Only observed data is stored or reported.

## Feature record

| Item | Value |
| --- | --- |
| Tenant owner | Organization (tenant); sites and links belong to a workspace and optionally a product |
| Roles | read `workspace:read`; write `workspace:write` (default deny); collector and redirect are public |
| Entitlement | `analytics.events.monthly` (community: 100000 per billing period) |
| Consumed resources | database rows, Valkey counters, hourly worker job |
| Metering | accepted events are metered into `usage_events` by the hourly rollup; the collector gate keeps a Valkey counter seeded from durable usage |
| Audit | `analytics.site.create/update/delete`, `analytics.link.create/update/delete` in the mutating transaction |
| Failure handling | collector never errors to visitors (202); every uncertainty (Valkey, DB, entitlement) drops the event |
| Export / deletion | deleting a site cascades its events and rollups; deleting a link cascades its clicks; tenant deletion cascades everything |
| Profiles | all deployment profiles (self-hosted, cloud) |

## Privacy design

* Visitor id: `sha256(salt_day | site_id | ip_prefix | ua_family)` truncated to 128 bits. IP is cut to
  /24 (IPv4) or /48 (IPv6) in memory and never stored or logged; only a coarse UA family is used.
* `salt_day` is a random value in Valkey (`SET NX`, 48 h TTL), created per UTC day. It is discarded
  after expiry, so hashes cannot be rebuilt, linked across days or (via `site_id`) across sites.
* Stored per event: timestamp (server clock), type, name, path (no query string or fragment),
  referrer host, UTM fields, allow-listed small props, visitor hash.
* `DNT: 1` or `Sec-GPC: 1` drops the event; the script also does nothing under those signals.
* Bots (UA heuristic, empty UA) are dropped. Redirect clicks from DNT/GPC visitors are counted
  anonymously (no hash, no referrer).
* Visitors per range are the sum of daily uniques (no cross-day dedupe by design).

## Collector

`POST /api/v1/public/collect` (unauthenticated), body at most 4096 bytes, any content type (the
script sends `text/plain` so no CORS preflight is needed):

```json
{"site_key":"ak_...","type":"pageview|event","url":"https://example.com/p?utm_source=x",
 "referrer":"https://other.test/","name":"signup","props":{"plan":"pro"},
 "utm_source":"..","utm_medium":"..","utm_campaign":"..","utm_content":"..","utm_term":"..","utm_id":".."}
```

Responses: `202 {"status":"accepted"|"dropped"}` (dropped: DNT/GPC, bot, unknown or paused site,
domain mismatch, quota exhausted, dependency outage), `413`, `422 {"detail":{"code"}}` for malformed
bodies, `429` with `Retry-After` when the salted per-IP, per-IP-and-site or per-site bucket is
empty. The URL host and the `Origin` header (when present) must match the site's `domains`
(`example.com` exact, `*.example.com` subdomains only). UTM values default to the URL query.

`GET /api/v1/public/aura.js` serves the tracking script (under 2 KB, `sendBeacon`, SPA `pushState`
and `popstate`, `window.aura(name, props)` for custom events).

```html
<script defer data-site="ak_YOUR_SITE_KEY" src="https://AURA_HOST/api/v1/public/aura.js"></script>
```

Set `AURA_PUBLIC_BASE_URL` so the snippet returned by the API contains the public host.

## Tracked links

`GET /l/{slug}` (root, not /api/v1) returns `302` to the destination with the link's UTM
parameters plus `utm_id=<slug>` appended (parameters already on the destination win). Only http(s)
destinations without credentials are accepted. The click is recorded after the redirect is sent and
never delays or blocks it; bots are not counted. `campaign_id`, `publication_id`, `content_id` are
opaque UUIDs owned by the campaign, publishing and content modules (no foreign keys).

Wiring in `app/main.py`:

```python
from app.api.routes.analytics_public import redirect_router
app.include_router(redirect_router)
```

## Rollups, retention and metering

Beat `aura.sweep_analytics` (hourly) enqueues `analytics.rollup` once per workspace per hour
(idempotent key). The job recomputes today and the two previous UTC days (or since the site's
watermark after an outage), writes `analytics_daily` (pageviews, visitors, events, dropped events,
top pages/referrers/utm sources/campaigns) and `analytics_attribution_daily`
(clicks and visits by `campaign`, `source` and `link`, with product), meters new events, and purges
raw events older than the site's `retention_days` (7-730, default 90) and raw clicks older than
90 days. Aggregates survive the purge. Summaries read rolled-up days and compute the days at or
after the watermark live from raw events.

Attribution convention: use lowercase provider names as `utm_source` (`mastodon`, `bluesky`) so
visits map to channels; tracked links attribute to a channel through `publication_id`.

## Insights (Analytics Agent v0, deterministic)

`GET .../analytics/insights` compares channels (engagement per post from the latest
`metric_observations`, tracked clicks, attributed visits) and campaigns. Minimums: 3 posts with
metrics per channel, 20 clicks, 30 visits (and two or more channels or campaigns). Below them an
`insufficient_data` item states what is missing. Each item lists its `numbers`. Publications are not
product-scoped, so engagement stays workspace-wide when `product_id` is given. Code entry point:
`app.analytics.insights.channel_performance(session, tenant_id, workspace_id, product_id, since)`.

## Growth summary (executive view)

`GET /api/v1/tenants/{t}/workspaces/{w}/growth/summary?product_id&from&to` (role `workspace:read`, so
viewers can read; no new table, audit or metering: it is a read of existing tenant-scoped rows under
forced RLS). Tenant owner: organization; export/deletion follow the source tables. All profiles.
UI: Analytics > Growth. Every metric returns `status` (`ok`, `not_tracked`, `unavailable`), `source`,
period or `snapshot`, `scope` (`product` or `workspace`) and, when not tracked, a `how_to`.

| Metric | Source | Notes |
| --- | --- | --- |
| Website visitors, pageviews | `analytics_daily` + live `analytics_events` | not tracked without a site; visitors are summed daily uniques |
| Tracked-link clicks | `analytics_attribution_daily` (kind link) | not tracked without a link; hourly rollup |
| Interested prospects | `contacts` (source `signup_form`) with a granted consent in the period | product filter via the signup form of the confirm token |
| Leads, qualified, customers won | `leads` created in the period, by current stage | qualified = qualified, contacted or won; won is the only customer signal |
| Active campaigns | `campaigns` status active, as of now | |
| Posts published, channel performance | `publications`, latest `metric_observations` | workspace-wide (publications have no product) |
| AI requests, tokens, cost estimate | `ai_requests` | workspace-wide; `certain=false` when any request is unpriced or an estimate |
| Agent runs succeeded/failed/blocked | `agent_runs` | product filter applies |
| Trial, activated, paying, retained, revenue | none | always "Not tracked": leads carry no value, product customers are not recorded |

Rates (visitors to signups, qualification, win) are returned `unavailable` unless numerator and
denominator are `ok` and the denominator is above zero. The tenant's own AURA billing subscription
is not a signal about its product's customers and is not used.

Platform admins also get `GET /api/v1/admin/business-summary?days=` (`admin_business_summary`,
migration `20261231_0027`): organization, workspace, member and subscription-state counts only.
Beta requests, revenue and per-organization activity are not recorded and are listed as not tracked.

## Operations

* Migration `20261226_0017`; SECURITY DEFINER lookups: `analytics_resolve_site`,
  `analytics_resolve_link`, `due_analytics_workspaces` (identifiers only, EXECUTE for `aura_runtime`).
* `analytics_events` and `tracked_link_clicks` have primary keys that include the time column so they
  can be range-partitioned later.
* Settings: `AURA_PUBLIC_BASE_URL`, `AURA_ANALYTICS_MAX_BODY_BYTES`, `AURA_ANALYTICS_RATE_IP_PER_MINUTE`,
  `AURA_ANALYTICS_RATE_IP_SITE_PER_MINUTE`, `AURA_ANALYTICS_RATE_SITE_PER_MINUTE`,
  `AURA_ANALYTICS_LINK_RATE_PER_MINUTE`. Metric: `aura_analytics_events_total{outcome}`.
* The global per-IP rate limiter exempts `/api/v1/public/` and `/l/`; the endpoints apply their own.
