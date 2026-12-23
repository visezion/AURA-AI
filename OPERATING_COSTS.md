# Operating Costs (model template)

Status: TEMPLATE, 2026-12-23. This file contains no cost figures. Every dollar value is TBD and must come from the owner's invoices or from the AI request ledger. No number here is an estimate presented as fact.

## 1. Known cost drivers (from the repo)

| Driver | What the repo establishes | Cost figure |
|---|---|---|
| Self-host server (hardware/hosting, power, bandwidth) | A LAN server runs the full stack (`DEPLOYMENT.md`, `TESTING.md`). Purchase/hosting cost is not in the repo. | TBD by owner |
| Stack software | Pinned open-source images: PostgreSQL+pgvector, Valkey, Caddy, Keycloak, Ollama, optional Prometheus/Grafana, optional SearXNG/ClamAV (`THIRD_PARTY_LICENSES.md`). No mandatory commercial service (`AGENTS.md`). | 0 license fees per repo policy; verify each license before commercial use |
| Local AI (Ollama) | No per-token cost; consumes CPU/RAM/disk (model files in the `ollama-data` volume). Gateway treats it as `local_no_incremental_cost`. | Server share, TBD |
| Domain, DNS, TLS | Caddy obtains certificates automatically; a domain is needed for public use. | Domain price TBD |
| SMTP relay (email campaigns) | Required for sending; chosen by the workspace (`docs/EMAIL.md`). | Provider price TBD |
| Stripe (when enabled) | Payment-provider fees apply only to cloud SaaS with billing enabled (`BILLING.md`). | Fee schedule TBD from Stripe account |
| Off-host backup storage | Backups must be copied off-host (`DISASTER_RECOVERY.md`). | TBD |
| Paid AI APIs (Managed AI, or a customer's own key) | Per-request, recorded in the ledger. | From ledger only (section 2) |
| Owner/operator time (support, review, incident response) | Not in the repo. | TBD |

## 2. Per-AI-request cost: ledger only

Source: table `ai_requests` (`backend/app/models/ai_gateway.py`).
- `cost_estimate_usd` (Numeric 18,8, nullable) and `cost_certain` (boolean).
- Per `docs/AI_GATEWAY.md`: `cost_certain` is true only for local no-cost routes and for pay-as-you-go routes with configured token prices and provider-reported usage. Everything else is an estimate or null.
- Reporting rule: always report two totals: certain cost (`SUM(cost_estimate_usd) WHERE cost_certain`) and uncertain/unknown (count and sum of the rest). Never merge them into a single "cost".
- Token counts per request are in the same ledger (`usage`). Prompt and response text are not stored.
- Blocked and failed requests are ledgered; failed ones may still cost if the provider billed them, so keep them in the totals and separate them in the breakdown.

Example query to run (do not publish results until produced; columns beyond the two cost columns must be confirmed against the model file):

```sql
-- Run as a privileged reporting role; the runtime role only sees one tenant at a time.
SELECT tenant_id,
       date_trunc('month', created_at) AS month,
       count(*)                                         AS requests,
       sum(cost_estimate_usd) FILTER (WHERE cost_certain) AS certain_cost_usd,
       count(*) FILTER (WHERE NOT cost_certain)         AS uncertain_requests
FROM ai_requests
GROUP BY 1, 2;
```

## 3. Cost per active organization

Define "active organization" in `BUSINESS_METRICS.md` first (default proposal: at least one successful agent run in the period). Then:

| Component | BYO | Managed |
|---|---|---|
| AI tokens | 0 to AURA (customer pays provider or uses local model) | Ledger certain cost, per organization per month |
| Local model compute | Share of server CPU/RAM, TBD allocation method (for example share of agent-run seconds from job records) | Same if the local brain is used |
| Fixed infrastructure | Total monthly infra cost / active organizations | Same |
| Variable infrastructure | Storage from `storage.bytes` usage; emails from `emails.monthly` usage and relay price | Same |
| Payment fees | Percentage/fixed per Stripe schedule, TBD | Same |
| Support | Owner time log, TBD | Same |

Compute monthly: `cost_per_active_org = (fixed + variable + AI certain cost + payment fees + support) / active_orgs`. Report separately the portion that rests on estimates.

## 4. Data to collect before pricing

1. Monthly invoice totals for server/hosting, domain, SMTP, backup storage (owner).
2. Resource use during beta: Prometheus CPU/memory, `ollama-data` size, database and object storage size.
3. Ledger export per organization per month (section 2).
4. Usage events per entitlement per organization (`usage_events`).
5. Support hours (owner log).
6. For Managed AI: provider price sheet and the provider's commercial terms, recorded with the date retrieved. Never assume prices from memory.

## 5. Current baseline

- Recorded costs: none.
- Recorded AI ledger spend: none for commercial use. The verified server run used a local model with no per-token cost (`TESTING.md`).
- Active organizations: 0 recorded customers.
