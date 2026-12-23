# Business Metrics

Status: TEMPLATE with honest baseline, 2026-12-23.

## Purpose
One place for the numbers the owner uses to decide spending, pricing and launch. Definitions come first so numbers stay comparable.

## Definitions (proposed; owner approves at decision D3)
- Signup: an organization created (`organizations`).
- Activated organization: first successful agent run or first approved content item.
- Active organization: at least one successful agent run in the last 30 days.
- Paying organization: subscription state `active` on a non-default plan (only possible after billing is live).

## Data sources in AURA
| Metric | Source |
|---|---|
| Signups, workspaces, members | `organizations`, `workspaces`, `memberships`; platform admin tenant list (`docs/PLATFORM_ADMIN.md`) |
| Usage per entitlement | `usage_events` and the subscription usage period (`BILLING.md`) |
| AI requests and cost | `ai_requests` (see `OPERATING_COSTS.md`) |
| Traffic and conversion | first-party analytics and tracked links (`docs/ANALYTICS.md`) |
| Newsletter subscribers | confirmed consents (`docs/EMAIL.md`) |
| Subscription lifecycle and invoices | `subscriptions`, `subscription_events`, invoice references (`BILLING.md`); revenue amounts come from the payment provider |
| Reliability | Prometheus (`OPERATIONS.md`) |
| Support load, feedback | `CUSTOMER_FEEDBACK.md` |

## Update cadence
Weekly snapshot during beta; monthly after launch. Record the date and the query or export used.

## Current baseline
| Metric | Value |
|---|---|
| Customers | 0 recorded |
| Beta users | 0 invited |
| Revenue | 0 recorded (billing not live; no live Stripe test) |
| Newsletter subscribers | 0 recorded |
| Website traffic | not measured; no deployed site with `aura.js` recorded |
| Commercial AI cost | none recorded |
