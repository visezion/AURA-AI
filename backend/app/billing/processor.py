"""``billing.process_event``: applies stored provider events to the subscription lifecycle.

State machine (provider status -> AURA subscription status):

- trialing -> trial; active -> active
- past_due (or a failed invoice) -> grace for ``AURA_BILLING_GRACE_DAYS`` with entitlements kept;
  the grace sweeper then moves the subscription to suspended (writes fail closed with
  ``subscription_inactive``, reads and data are retained)
- unpaid -> suspended
- deleted/canceled (the provider ends the subscription at period end) -> downgrade to the
  default community plan

Events older than the last applied provider state are recorded but do not move state, so
out-of-order delivery cannot resurrect an old status. Every transition appends a
``subscription_events`` row naming its source event.
"""

import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.jobs import JobContext, JobPermanentError, register_handler
from app.core.tenancy import tenant_transaction

logger = logging.getLogger("aura.billing.processor")

STATUS_MAP = {"trialing": "trial", "active": "active", "past_due": "grace", "unpaid": "suspended"}
INVOICE_STATUS = {
    "draft": "draft",
    "open": "open",
    "paid": "paid",
    "uncollectible": "uncollectible",
    "void": "void",
}


def _ts(value: object) -> datetime | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        try:
            return datetime.fromtimestamp(value, UTC)
        except (OverflowError, OSError, ValueError):
            return None
    return None


@register_handler("billing.process_event")
async def process_billing_event(context: JobContext) -> None:
    try:
        event_id = UUID(str(context.payload["billing_event_id"]))
    except (KeyError, ValueError) as exc:
        raise JobPermanentError("invalid_payload") from exc
    settings = get_settings()
    failure: JobPermanentError | None = None
    async with context.session_factory() as session:
        try:
            async with tenant_transaction(session, context.tenant_id, context.workspace_id):
                event = (
                    await session.execute(
                        text(
                            "SELECT id, provider, provider_event_id, event_type, "
                            "provider_created_at, payload, status FROM billing_events "
                            "WHERE id = :id FOR UPDATE"
                        ),
                        {"id": event_id},
                    )
                ).one_or_none()
                if event is None:
                    raise JobPermanentError("event_not_found")
                if event.status != "received":
                    return
                payload = (
                    event.payload if isinstance(event.payload, dict) else json.loads(event.payload)
                )
                status, code = await apply_event(
                    session,
                    context.tenant_id,
                    settings.default_plan_code,
                    settings.billing_grace_days,
                    provider=event.provider,
                    provider_event_id=event.provider_event_id,
                    event_type=event.event_type,
                    created_at=event.provider_created_at,
                    payload=payload,
                )
                await _finish_event(session, event_id, status, code)
        except JobPermanentError as exc:
            failure = exc
        if failure is not None:
            # The failed attempt rolled back; record the terminal failure on the event itself.
            async with tenant_transaction(session, context.tenant_id, context.workspace_id):
                await _finish_event(session, event_id, "failed", failure.code)
            raise failure


async def _finish_event(
    session: AsyncSession, event_id: UUID, status: str, code: str | None
) -> None:
    await session.execute(
        text(
            "UPDATE billing_events SET status = :status, failure_code = :code, "
            "processed_at = now(), updated_at = now() WHERE id = :id"
        ),
        {"status": status, "code": code, "id": event_id},
    )


async def apply_event(
    session: AsyncSession,
    tenant_id: UUID,
    default_plan_code: str,
    grace_days: int,
    *,
    provider: str,
    provider_event_id: str,
    event_type: str,
    created_at: datetime,
    payload: dict[str, Any],
) -> tuple[str, str | None]:
    """Apply one event inside an open tenant transaction; returns (status, failure_code)."""
    source = f"{provider}:{provider_event_id}"[:160]
    customer = (
        await session.execute(
            text(
                "SELECT id, provider_customer_id, provider_state_at, grace_until "
                "FROM billing_customers WHERE tenant_id = :t AND provider = :p FOR UPDATE"
            ),
            {"t": tenant_id, "p": provider},
        )
    ).one_or_none()
    customer_id = payload.get("customer")

    if event_type == "checkout.session.completed":
        if payload.get("mode") not in (None, "subscription") or not customer_id:
            return "ignored", "not_subscription_checkout"
        await _link_customer(session, tenant_id, provider, customer_id, payload.get("subscription"))
        return "processed", None

    if customer is None:
        if not customer_id:
            return "ignored", "unknown_customer"
        await _link_customer(session, tenant_id, provider, customer_id, payload.get("subscription"))
        customer = (
            await session.execute(
                text(
                    "SELECT id, provider_customer_id, provider_state_at, grace_until "
                    "FROM billing_customers WHERE tenant_id = :t AND provider = :p FOR UPDATE"
                ),
                {"t": tenant_id, "p": provider},
            )
        ).one()
    if customer.provider_customer_id != customer_id:
        return "ignored", "customer_mismatch"

    if event_type.startswith("invoice."):
        await _upsert_invoice(session, tenant_id, customer.id, provider, event_type, payload)
    stale = customer.provider_state_at is not None and created_at < customer.provider_state_at
    if stale:
        return "ignored", "stale_event"

    now = datetime.now(UTC)
    if event_type == "customer.subscription.deleted" or payload.get("status") in (
        "canceled",
        "incomplete_expired",
    ):
        await _downgrade(session, tenant_id, default_plan_code, source, customer.id, created_at)
    elif event_type.startswith("customer.subscription."):
        target = STATUS_MAP.get(str(payload.get("status")))
        if target is None:
            return "ignored", "status_not_actionable"
        plan_version_id = await _plan_for_price(session, provider, payload.get("price_id"))
        grace_until = None
        if target == "grace":
            grace_until = customer.grace_until or now + timedelta(days=grace_days)
        await _transition(
            session,
            tenant_id,
            source=source,
            to_status=target,
            plan_version_id=plan_version_id,
            period=(_ts(payload.get("period_start")), _ts(payload.get("period_end"))),
            grace_until=grace_until,
            reason=f"provider status {payload.get('status')}",
        )
        await session.execute(
            text(
                "UPDATE billing_customers SET provider_subscription_id = :sub, "
                "cancel_at_period_end = :cancel, grace_until = :grace, provider_state_at = :at, "
                "updated_at = now() WHERE id = :id"
            ),
            {
                "sub": payload.get("subscription"),
                "cancel": bool(payload.get("cancel_at_period_end")),
                "grace": grace_until,
                "at": created_at,
                "id": customer.id,
            },
        )
    elif event_type == "invoice.paid":
        period_end = _ts(payload.get("period_end"))
        await _transition(
            session,
            tenant_id,
            source=source,
            to_status="active",
            only_from=("grace", "suspended", "expired"),
            period=(_ts(payload.get("period_start")), period_end),
            grace_until=None,
            reason="invoice paid",
        )
        await _touch_state(session, customer.id, created_at, clear_grace=True)
    elif event_type == "invoice.payment_failed":
        await _transition(
            session,
            tenant_id,
            source=source,
            to_status="grace",
            only_from=("active", "trial"),
            grace_until=customer.grace_until or now + timedelta(days=grace_days),
            reason="invoice payment failed",
        )
        await session.execute(
            text(
                "UPDATE billing_customers SET grace_until = COALESCE(grace_until, :grace), "
                "provider_state_at = :at, updated_at = now() WHERE id = :id"
            ),
            {"grace": now + timedelta(days=grace_days), "at": created_at, "id": customer.id},
        )
    else:
        return "ignored", "unhandled_type"
    return "processed", None


async def _link_customer(
    session: AsyncSession, tenant_id: UUID, provider: str, customer: str, subscription: Any
) -> None:
    await session.execute(
        text(
            "INSERT INTO billing_customers (id, tenant_id, provider, provider_customer_id, "
            "provider_subscription_id) VALUES (:id, :t, :p, :c, :s) "
            "ON CONFLICT (tenant_id, provider) DO UPDATE SET "
            "provider_subscription_id = COALESCE(EXCLUDED.provider_subscription_id, "
            "billing_customers.provider_subscription_id), updated_at = now() "
            "WHERE billing_customers.provider_customer_id = EXCLUDED.provider_customer_id"
        ),
        {"id": uuid4(), "t": tenant_id, "p": provider, "c": customer, "s": subscription},
    )


async def _touch_state(
    session: AsyncSession, customer_id: UUID, at: datetime, *, clear_grace: bool
) -> None:
    await session.execute(
        text(
            "UPDATE billing_customers SET provider_state_at = :at, updated_at = now(), "
            "grace_until = CASE WHEN :clear THEN NULL ELSE grace_until END WHERE id = :id"
        ),
        {"at": at, "clear": clear_grace, "id": customer_id},
    )


async def _plan_for_price(session: AsyncSession, provider: str, price_id: Any) -> UUID | None:
    if not isinstance(price_id, str):
        return None
    return (
        await session.execute(
            text(
                "SELECT plan_version_id FROM billing_prices "
                "WHERE provider = :p AND provider_price_id = :price"
            ),
            {"p": provider, "price": price_id},
        )
    ).scalar_one_or_none()


async def _transition(
    session: AsyncSession,
    tenant_id: UUID,
    *,
    source: str,
    to_status: str,
    reason: str,
    plan_version_id: UUID | None = None,
    period: tuple[datetime | None, datetime | None] = (None, None),
    grace_until: datetime | None = None,
    only_from: tuple[str, ...] | None = None,
) -> None:
    sub = (
        await session.execute(
            text(
                "SELECT id, status::text AS status, plan_version_id, current_period_start, "
                "current_period_end FROM subscriptions WHERE tenant_id = :t FOR UPDATE"
            ),
            {"t": tenant_id},
        )
    ).one_or_none()
    if sub is None:
        raise JobPermanentError("subscription_missing")
    if only_from is not None and sub.status not in only_from:
        return
    now = datetime.now(UTC)
    start, end = period
    if start is None or end is None or end <= start:
        start, end = sub.current_period_start, sub.current_period_end
    if to_status in ("active", "trial") and end <= now:
        start, end = now, now + timedelta(days=30)
    if to_status == "grace" and grace_until is not None and end < grace_until:
        end = grace_until  # entitlements stay usable for the whole grace window
    if end <= start:
        start, end = now, max(end, now + timedelta(days=1))
    new_plan = plan_version_id or sub.plan_version_id
    await session.execute(
        text(
            "UPDATE subscriptions SET status = CAST(:status AS subscription_status), "
            "plan_version_id = :plan, current_period_start = :start, current_period_end = :end, "
            "updated_at = now() WHERE id = :id"
        ),
        {"status": to_status, "plan": new_plan, "start": start, "end": end, "id": sub.id},
    )
    if sub.status != to_status or sub.plan_version_id != new_plan:
        await _log(
            session, tenant_id, source, sub.status, to_status, sub.plan_version_id, new_plan, reason
        )


async def _downgrade(
    session: AsyncSession,
    tenant_id: UUID,
    default_plan_code: str,
    source: str,
    customer_id: UUID,
    at: datetime,
) -> None:
    free = (
        await session.execute(
            text(
                "SELECT pv.id FROM plans p JOIN plan_versions pv ON pv.plan_id = p.id "
                "WHERE p.code = :code AND pv.status = 'active' ORDER BY pv.version DESC LIMIT 1"
            ),
            {"code": default_plan_code},
        )
    ).scalar_one_or_none()
    if free is None:
        raise JobPermanentError("default_plan_unavailable")
    sub = (
        await session.execute(
            text(
                "SELECT id, status::text AS status, plan_version_id FROM subscriptions "
                "WHERE tenant_id = :t FOR UPDATE"
            ),
            {"t": tenant_id},
        )
    ).one_or_none()
    if sub is None:
        raise JobPermanentError("subscription_missing")
    now = datetime.now(UTC)
    await _log(
        session,
        tenant_id,
        source,
        sub.status,
        "canceled",
        sub.plan_version_id,
        sub.plan_version_id,
        "subscription ended at provider",
    )
    await session.execute(
        text(
            "UPDATE subscriptions SET status = 'active', plan_version_id = :plan, "
            "current_period_start = :start, current_period_end = :end, updated_at = now() "
            "WHERE id = :id"
        ),
        {"plan": free, "start": now, "end": now + timedelta(days=3650), "id": sub.id},
    )
    await _log(
        session,
        tenant_id,
        source,
        "canceled",
        "active",
        sub.plan_version_id,
        free,
        f"downgraded to {default_plan_code} plan",
    )
    await session.execute(
        text(
            "UPDATE billing_customers SET provider_subscription_id = NULL, grace_until = NULL, "
            "cancel_at_period_end = false, provider_state_at = :at, updated_at = now() "
            "WHERE id = :id"
        ),
        {"at": at, "id": customer_id},
    )


async def _log(
    session: AsyncSession,
    tenant_id: UUID,
    source: str,
    from_status: str | None,
    to_status: str,
    from_plan: UUID | None,
    to_plan: UUID | None,
    reason: str,
) -> None:
    await session.execute(
        text(
            "INSERT INTO subscription_events (id, tenant_id, source, from_status, to_status, "
            "from_plan_version_id, to_plan_version_id, reason) VALUES (:id, :t, :source, :f, :to, "
            ":fp, :tp, :reason)"
        ),
        {
            "id": uuid4(),
            "t": tenant_id,
            "source": source,
            "f": from_status,
            "to": to_status,
            "fp": from_plan,
            "tp": to_plan,
            "reason": reason,
        },
    )


async def _upsert_invoice(
    session: AsyncSession,
    tenant_id: UUID,
    customer_row_id: UUID,
    provider: str,
    event_type: str,
    payload: dict[str, Any],
) -> None:
    invoice_id, currency = payload.get("invoice"), payload.get("currency")
    if not isinstance(invoice_id, str) or not isinstance(currency, str) or len(currency) != 3:
        return
    status = (
        "paid"
        if event_type == "invoice.paid"
        else "payment_failed"
        if event_type == "invoice.payment_failed"
        else INVOICE_STATUS.get(str(payload.get("status")), "open")
    )
    url = payload.get("hosted_invoice_url")
    await session.execute(
        text(
            "INSERT INTO invoices (id, tenant_id, billing_customer_id, provider, "
            "provider_invoice_id, amount_due, amount_paid, currency, status, hosted_invoice_url, "
            "period_start, period_end, provider_created_at) VALUES (:id, :t, :c, :p, :i, :due, "
            ":paid, :cur, :status, :url, :ps, :pe, :created) "
            "ON CONFLICT (tenant_id, provider, provider_invoice_id) DO UPDATE SET "
            "amount_due = EXCLUDED.amount_due, amount_paid = EXCLUDED.amount_paid, "
            "status = CASE WHEN invoices.status = 'paid' THEN invoices.status "
            "ELSE EXCLUDED.status END, "
            "hosted_invoice_url = COALESCE("
            "EXCLUDED.hosted_invoice_url, invoices.hosted_invoice_url), "
            "updated_at = now()"
        ),
        {
            "id": uuid4(),
            "t": tenant_id,
            "c": customer_row_id,
            "p": provider,
            "i": invoice_id,
            "due": max(int(payload.get("amount_due") or 0), 0),
            "paid": max(int(payload.get("amount_paid") or 0), 0),
            "cur": currency.lower(),
            "status": status,
            "url": url if isinstance(url, str) and url.startswith("https://") else None,
            "ps": _ts(payload.get("period_start")),
            "pe": _ts(payload.get("period_end")),
            "created": _ts(payload.get("created")),
        },
    )
