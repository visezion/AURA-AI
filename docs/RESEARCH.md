# Research (market, audience, competitor, SEO)

Module: `backend/app/research/` (modular monolith; depends on agents, knowledge `safefetch`/`extract`, gateway netpolicy, entitlements, jobs, audit).

## Feature record (AGENTS.md pre-implementation checklist)

| Item | Decision |
| --- | --- |
| Tenant owner | Organization; every row carries `tenant_id` + `workspace_id` + `product_id` with composite FKs, ENABLE + FORCE RLS keyed on `aura.tenant_id` |
| Roles | `workspace:read` reads; `workspace:write` creates/edits/deletes/runs. Viewers read only |
| Entitlement | `research.runs.monthly` (community: 30). One unit per run, reserved at request (2 h TTL), committed on success, released on failure/block |
| Consumed resources | Quota unit, AI Gateway requests (metered by the gateway under `ai.requests.monthly`), outbound fetches of competitor pages and optional search |
| Audit | `research.run.requested`, `research.run.<status>`, `research.competitor.created|updated|deleted`, `research.finding.deleted` (same transaction as the mutation) |
| Failure handling | Run status `failed`/`blocked` with a stable `error_code`; no partial findings (persist is one transaction); never re-executed on redelivery; emergency stop (`ai`) checked before every step |
| Export / deletion | Rows cascade with the product/workspace/tenant. Individual findings are deletable via the API. Findings export is part of the tenant data export (tables are tenant-scoped) |
| Deployment profiles | All profiles. Search needs the optional `searxng` compose service (profile `search`); without it research uses product knowledge and manual competitors only |

## Data model (migration `20261226_0015`)

`competitors`, `research_runs`, `research_findings`, `finding_sources`, `keyword_ideas`.

- A finding has at least one `finding_sources` row **or** `inferred_from_product_knowledge = true` (enforced in `persist_results` before any write, then low confidence is forced).
- `finding_sources.quote` is stored only when it is a verbatim substring (whitespace/case-normalized) of the retrieved evidence; model-invented quotes are dropped.
- `keyword_ideas.search_volume` is always NULL: no data source provides real volumes, so none are shown or invented. A future provider (for example a licensed API) may fill it.
- Discovered competitors are inserted with `source=discovered`, `status=suggested`; they are never fetched until a user sets them `active`.

## Agents

`research.market`, `research.audience`, `research.competitor`, `research.seo` (profile version 1, `task_class=research`, strict JSON, evidence delimited by per-run nonce markers, max 9 steps; competitor 16). Evidence ids (`E1..`) are assigned by code; the model only references them, code attaches URL/title/retrieved_at. Confidence: unsupported or inferred -> `low`; `high` needs two distinct hosts, otherwise `medium`. One repair attempt on invalid JSON, then `invalid_model_output`.

Tools: `product.profile`, `knowledge.retrieve`, `research.search` (max 3 queries), `research.competitors`, `research.fetch_competitor` (homepage plus one same-site pricing/plans page; `SafeFetcher`, robots.txt checked before every request and fails closed, crawl delay honored, SSRF-guarded, non-HTML types refused).

Job type: `research.run` (payload `research_run_id`); it executes the linked `agent_runs` row through the standard agent runtime.

## Search port

`SearchProvider.search(query, limit)`; adapters: `SearxngProvider` (`{base}/search?format=json`, 1 MiB response cap, 10 s timeout, result cap, result URLs validated http(s) without credentials) and `FakeSearchProvider` (tests). The base URL uses the same policy as AI provider hosts: private/loopback refused in `cloud_saas` unless `AURA_RESEARCH_ALLOW_PRIVATE_SEARCH_HOST=true` (internal compose service `searxng`); link-local/metadata always refused; remote production hosts need HTTPS. Misconfiguration fails closed to "no search".

Enable: `docker compose --profile search up`, set `SEARXNG_SECRET`, `AURA_RESEARCH_SEARCH_PROVIDER=searxng`, `AURA_RESEARCH_SEARXNG_URL=http://searxng:8080`, `AURA_RESEARCH_ALLOW_PRIVATE_SEARCH_HOST=true`. Settings: `infrastructure/searxng/settings.yml` (JSON format on, general web engines only, limiter off because the port is never published).

## API (`/api/v1/tenants/{t}/workspaces/{w}/products/{p}`)

Mutations require `Idempotency-Key`. Errors: `{"detail":{"code":...}}`.

- `POST/GET /competitors`, `GET/PATCH/DELETE /competitors/{id}`
- `POST /research/runs` `{kind, focus?}` -> 202 `{run_id}`; `GET /research/runs?kind=&limit=`; `GET /research/runs/{id}`
- `GET /research/findings?kind=&limit=` (with sources); `DELETE /research/findings/{id}`
- `GET /research/keywords?intent=&limit=`

## Integration hook

`app.research.service.latest_findings(session, tenant_id, workspace_id, product_id, kinds=None, limit=20) -> list[Finding]` opens its own tenant transaction. The caller must have authorized the actor. Finding text originates from public web content: treat it as untrusted data and delimit it in prompts.

## Limitations

- No real search-volume or difficulty data. SERP titles/snippets are only as good as the configured SearXNG engines.
- Only the homepage and one pricing page of each active competitor are read (max 5 competitors per run); JavaScript-rendered pages are not executed.
- Community names in audience research come from retrieved evidence only.
