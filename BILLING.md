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

