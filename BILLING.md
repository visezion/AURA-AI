# Billing and Entitlements

Status: Entitlement and usage kernel verified
Last updated: 2026-12-23

## Principles

- Organization is the customer and subscription boundary.
- Plans are versioned data, not hard-coded conditionals.
- Authorization and entitlement decisions are separate: a permitted user can still be blocked by a tenant quota.
- The backend is authoritative for quotas and usage; the frontend only explains decisions.
- Payment-card data is never stored by AURA AI.
- Stripe, Paddle and future processors are adapters behind a provider-neutral billing port, subject to eligibility and regional review.

## Subscription lifecycle

Supported domain states will cover trial, active, past-due/grace, suspended, canceled and expired. Transitions require a source event, effective time, actor/provider reference and audit record. Provider events are verified, stored with a deduplication key and processed idempotently. Out-of-order delivery must reconcile against provider event time and current provider state.

## Entitlement decision

An entitlement check resolves: plan version + tenant overrides + feature flags + current usage + reserved usage. The result records allow/deny, limit, observed/reserved amount, policy version and reason code. Concurrent scarce-resource creation uses database constraints or reservations so two requests cannot both consume the last unit.

Metering begins as an append-only usage ledger with idempotent rollups. Billable units, rounding, late events, corrections and retention must be defined before usage-based invoices are enabled.

## Current implementation

- Plans and immutable numbered plan versions are platform-owned records.
- Entitlement definitions use explicit units; plan values and tenant overrides distinguish finite from unlimited limits.
- Each tenant has at most one current subscription record with an explicit lifecycle state and usage period.
- Quota reservations serialize on the tenant subscription row before reading usage and active reservations, preventing two transactions from consuming the same final capacity.
- Reservation idempotency is scoped by tenant, entitlement and caller key. Reusing a key with different request parameters fails closed.
- Committing a reservation appends one usage event and is replay-safe through a deterministic reservation-derived idempotency key.
- Missing entitlements, inactive subscriptions, expired reservations and exceeded finite quotas deny by default.
- Live PostgreSQL tests verify replay safety, quota exhaustion, serialized last-capacity allocation and cross-tenant RLS denial in GitHub Actions run `51269203467`.

Payment-provider adapters, invoices, taxes, trials beyond the lifecycle state, grace-policy automation and usage rollups remain unimplemented.

## Security gates

- Verify webhook signatures against the raw request body and enforce replay tolerance.
- Keep webhook receipt separate from asynchronous processing.
- Store provider customer/subscription/invoice identifiers, not card details.
- Restrict refunds, credits and plan overrides to finance permissions with dual confirmation where appropriate.
- Reconcile provider state; never treat a browser redirect as payment proof.

Payment integration remains blocked until tax, refund, regional availability, terms, privacy and accounting requirements receive owner/legal review.


## Provider adapters and subscription lifecycle (Round 2; unverified against live providers)

Availability: only when `AURA_BILLING_ENABLED=true` and `AURA_DEPLOYMENT_MODEL=cloud_saas`; otherwise every billing route returns 404 `billing_disabled`. Self-hosted and private-enterprise deployments never need a payment provider.

- Port: `app/billing/provider.py` (`BillingProvider`). Stripe adapter (`stripe.py`) uses plain httpx for customers, Checkout Sessions (subscription mode), Customer Portal and webhook verification (`Stripe-Signature`, HMAC-SHA256 over `t.rawbody`, 300 s tolerance, multiple `v1` candidates). Paddle Billing (`paddle.py`) is an UNVERIFIED skeleton: signature verification and minimal API calls exist; events are recorded as ignored because no event mapping or webhook route exists.
- Secrets: `AURA_STRIPE_SECRET_KEY`, `AURA_STRIPE_WEBHOOK_SECRET` (and `AURA_PADDLE_*`) are `SecretStr`, never logged or returned; provider error bodies are never surfaced.
- Plan to price: platform-scoped `billing_prices` maps a plan version to a provider price id (`python -m app.cli billing-price <plan_code> <price_id>`).
- Receipt vs processing: `POST /api/v1/billing/webhooks/stripe` verifies the raw body, resolves the tenant (customer mapping, else `tenant_id` metadata set at checkout), stores a minimal redacted payload in `billing_events` (unique per provider event id) and enqueues the durable job `billing.process_event`. Unknown tenants and unhandled event types are acknowledged and ignored.
- Events handled: `checkout.session.completed` (links customer/subscription only; a redirect is never payment proof), `customer.subscription.created|updated|deleted`, `invoice.paid`, `invoice.payment_failed`.
- State machine: trialing -> `trial`; active -> `active`; past_due or failed invoice -> `grace` (entitlements kept, `AURA_BILLING_GRACE_DAYS`, default 7); grace elapsed -> `suspended` by the sweeper (`aura.billing_grace_sweep`, every 5 min): quota-bound writes fail closed with `subscription_inactive`, reads and data are retained; unpaid -> `suspended`; `invoice.paid` recovers grace/suspended to `active`; subscription deleted/canceled (provider ends it at period end) -> downgrade to the default plan. Events older than the last applied provider state are recorded but ignored (out-of-order safe). Every transition appends `subscription_events` (source event, from/to status and plan).
- Trials: `AURA_TRIAL_DAYS` (default 0) makes new organizations start in `trial` on the default plan; an unconverted trial becomes `expired` (writes denied) via the sweeper.
- Invoices: references only (provider id, amounts, currency, status, hosted URL, period); no card data is stored or handled.
- Limitation: suspended-write denial relies on the entitlement kernel (`reserve_quota`); other write paths must reserve quota or check subscription state. Taxes, refunds, proration and regional availability remain gated on legal review.
