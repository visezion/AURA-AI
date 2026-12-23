"""Tenant billing operations and webhook receipt (ADR-021).

Receipt is separate from processing: a verified event is stored once (provider event id is
unique) and a durable ``billing.process_event`` job applies it. A browser redirect is never
proof of payment; only verified provider events change subscription state.
"""

import json
import logging
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

import httpx
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.paddle import PaddleProvider
from app.billing.provider import BillingProvider, BillingProviderError
from app.billing.stripe import StripeProvider
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_tenant
from app.core.config import Settings
from app.core.jobs import enqueue_job
from app.core.lifecycle import LifecycleError, runtime_transaction
from app.core.tenancy import tenant_transaction

logger = logging.getLogger("aura.billing")


def require_billing(settings: Settings) -> None:
    """Billing exists only for cloud SaaS with billing enabled; self-hosted never needs it."""
    if not settings.billing_active:
        raise LifecycleError("billing_disabled", 404)


def get_provider(
    settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None
) -> BillingProvider:
    if settings.billing_provider == "paddle":
        return PaddleProvider(settings, transport=transport)
    return StripeProvider(settings, transport=transport)


def provider_error(exc: BillingProviderError) -> LifecycleError:
    return LifecycleError(exc.code, exc.status_code)


class EntitlementUsage(BaseModel):
    key: str
    unit: str
    enabled: bool
    limit: int | None
    unlimited: bool
    used: int


class InvoiceView(BaseModel):
    id: UUID
    provider_invoice_id: str
    status: str
    amount_due: int
    amount_paid: int
    currency: str
    hosted_invoice_url: str | None
    period_start: datetime | None
    period_end: datetime | None
    created_at: datetime


class TenantBilling(BaseModel):
    provider: str
    plan_code: str | None
    plan_name: str | None
    status: str | None
    current_period_start: datetime | None
    current_period_end: datetime | None
    grace_until: datetime | None
    cancel_at_period_end: bool
    has_billing_customer: bool
    entitlements: list[EntitlementUsage]
    invoices: list[InvoiceView]


async def get_tenant_billing(
    session: AsyncSession, identity: IdentityPrincipal, settings: Settings, tenant_id: UUID
) -> TenantBilling:
    require_billing(settings)
    await authorize_tenant(session, identity, tenant_id, Permission.BILLING_MANAGE)
    async with tenant_transaction(session, tenant_id):
        sub = (
            await session.execute(
                text(
                    "SELECT s.status::text AS status, s.plan_version_id, s.current_period_start, "
                    "s.current_period_end, p.code, p.name FROM subscriptions s "
                    "JOIN plan_versions pv ON pv.id = s.plan_version_id "
                    "JOIN plans p ON p.id = pv.plan_id WHERE s.tenant_id = :t"
                ),
                {"t": tenant_id},
            )
        ).one_or_none()
        customer = (
            await session.execute(
                text(
                    "SELECT grace_until, cancel_at_period_end FROM billing_customers "
                    "WHERE tenant_id = :t AND provider = :p"
                ),
                {"t": tenant_id, "p": settings.billing_provider},
            )
        ).one_or_none()
        entitlements: list[EntitlementUsage] = []
        if sub is not None:
            rows = (
                await session.execute(
                    text(
                        "SELECT pe.entitlement_key AS key, d.unit, "
                        "COALESCE(o.enabled_override, pe.enabled) AS enabled, "
                        "COALESCE(o.limit_mode, pe.limit_mode)::text AS limit_mode, "
                        "CASE WHEN o.limit_mode IS NULL THEN pe.limit_value "
                        "ELSE o.limit_value END AS limit_value, "
                        "COALESCE((SELECT SUM(u.quantity) FROM usage_events u "
                        "WHERE u.tenant_id = :t AND u.entitlement_key = pe.entitlement_key "
                        "AND u.occurred_at >= :ps AND u.occurred_at < :pe), 0) AS used "
                        "FROM plan_entitlements pe "
                        "JOIN entitlement_definitions d ON d.key = pe.entitlement_key "
                        "LEFT JOIN entitlement_overrides o ON o.tenant_id = :t "
                        "AND o.entitlement_key = pe.entitlement_key "
                        "WHERE pe.plan_version_id = :pv ORDER BY pe.entitlement_key"
                    ),
                    {
                        "t": tenant_id,
                        "pv": sub.plan_version_id,
                        "ps": sub.current_period_start,
                        "pe": sub.current_period_end,
                    },
                )
            ).all()
            entitlements = [
                EntitlementUsage(
                    key=r.key,
                    unit=r.unit,
                    enabled=bool(r.enabled),
                    limit=r.limit_value,
                    unlimited=r.limit_mode == "unlimited",
                    used=int(r.used),
                )
                for r in rows
            ]
        invoices = (
            await session.execute(
                text(
                    "SELECT id, provider_invoice_id, status, amount_due, amount_paid, currency, "
                    "hosted_invoice_url, period_start, period_end, created_at FROM invoices "
                    "WHERE tenant_id = :t ORDER BY created_at DESC, id LIMIT 24"
                ),
                {"t": tenant_id},
            )
        ).all()
    return TenantBilling(
        provider=settings.billing_provider,
        plan_code=sub.code if sub else None,
        plan_name=sub.name if sub else None,
        status=sub.status if sub else None,
        current_period_start=sub.current_period_start if sub else None,
        current_period_end=sub.current_period_end if sub else None,
        grace_until=customer.grace_until if customer else None,
        cancel_at_period_end=bool(customer.cancel_at_period_end) if customer else False,
        has_billing_customer=customer is not None,
        entitlements=entitlements,
        invoices=[InvoiceView.model_validate(row, from_attributes=True) for row in invoices],
    )


async def _ensure_customer(
    session: AsyncSession,
    provider: BillingProvider,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    create: bool,
) -> str | None:
    async def lookup() -> str | None:
        async with tenant_transaction(session, tenant_id):
            return (
                await session.execute(
                    text(
                        "SELECT provider_customer_id FROM billing_customers "
                        "WHERE tenant_id = :t AND provider = :p"
                    ),
                    {"t": tenant_id, "p": provider.name},
                )
            ).scalar_one_or_none()

    existing = await lookup()
    if existing is not None or not create:
        return existing
    async with tenant_transaction(session, tenant_id):
        name = (
            await session.execute(
                text("SELECT name FROM organizations WHERE id = :t"), {"t": tenant_id}
            )
        ).scalar_one()
    customer_id = await provider.create_customer(
        tenant_id=tenant_id,
        name=name,
        email=identity.email if identity.email_verified else None,
        idempotency_key=f"aura-customer-{tenant_id}",
    )
    async with tenant_transaction(session, tenant_id):
        await session.execute(
            text(
                "INSERT INTO billing_customers (id, tenant_id, provider, provider_customer_id) "
                "VALUES (:id, :t, :p, :c) ON CONFLICT (tenant_id, provider) DO NOTHING"
            ),
            {"id": uuid4(), "t": tenant_id, "p": provider.name, "c": customer_id},
        )
    return await lookup()


def _return_urls(settings: Settings) -> tuple[str, str]:
    base = settings.billing_return_url
    if not base:
        raise LifecycleError("billing_not_configured", 503)
    joiner = "&" if "?" in base else "?"
    return f"{base}{joiner}checkout=success", f"{base}{joiner}checkout=canceled"


async def create_checkout(
    session: AsyncSession,
    identity: IdentityPrincipal,
    settings: Settings,
    tenant_id: UUID,
    plan_code: str,
    idempotency_key: str,
    *,
    provider: BillingProvider | None = None,
) -> str:
    require_billing(settings)
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.BILLING_MANAGE)
    provider = provider or get_provider(settings)
    success_url, cancel_url = _return_urls(settings)
    async with tenant_transaction(session, tenant_id):
        price_id = (
            await session.execute(
                text(
                    "SELECT bp.provider_price_id FROM billing_prices bp "
                    "JOIN plan_versions pv ON pv.id = bp.plan_version_id "
                    "JOIN plans p ON p.id = pv.plan_id "
                    "WHERE p.code = :code AND pv.status = 'active' AND bp.provider = :provider "
                    "AND bp.active AND bp.billing_interval = 'month' "
                    "ORDER BY pv.version DESC LIMIT 1"
                ),
                {"code": plan_code, "provider": provider.name},
            )
        ).scalar_one_or_none()
    if price_id is None:
        raise LifecycleError("plan_not_purchasable", 422)
    try:
        customer_id = await _ensure_customer(session, provider, identity, tenant_id, create=True)
        if customer_id is None:
            raise LifecycleError("billing_customer_unavailable", 503)
        url = await provider.create_checkout_session(
            customer_id=customer_id,
            price_id=price_id,
            tenant_id=tenant_id,
            success_url=success_url,
            cancel_url=cancel_url,
            idempotency_key=f"aura-checkout-{tenant_id}-{idempotency_key}",
        )
    except BillingProviderError as exc:
        raise provider_error(exc) from exc
    await _audit(session, ctx, "billing.checkout_started", tenant_id, idempotency_key)
    return url


async def create_portal(
    session: AsyncSession,
    identity: IdentityPrincipal,
    settings: Settings,
    tenant_id: UUID,
    idempotency_key: str,
    *,
    provider: BillingProvider | None = None,
) -> str:
    require_billing(settings)
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.BILLING_MANAGE)
    provider = provider or get_provider(settings)
    return_url = _return_urls(settings)[0]
    try:
        customer_id = await _ensure_customer(session, provider, identity, tenant_id, create=False)
        if customer_id is None:
            raise LifecycleError("no_billing_customer", 409)
        url = await provider.create_portal_session(customer_id=customer_id, return_url=return_url)
    except BillingProviderError as exc:
        raise provider_error(exc) from exc
    await _audit(session, ctx, "billing.portal_opened", tenant_id, idempotency_key)
    return url


async def _audit(session: AsyncSession, ctx: Any, action: str, tenant_id: UUID, key: str) -> None:
    async with tenant_transaction(session, tenant_id, ctx.workspace_id):
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=ctx.workspace_id,
            actor_user_id=ctx.user_id,
            action=action,
            resource_type="billing",
            resource_id=tenant_id,
            idempotency_key=key,
        )


# --- webhook receipt ----------------------------------------------------------------------


class WebhookResult(BaseModel):
    status: str  # accepted | duplicate | ignored


async def receive_webhook(
    session: AsyncSession,
    settings: Settings,
    provider: BillingProvider,
    raw_body: bytes,
    signature_header: str | None,
    *,
    now: datetime | None = None,
    publisher: Any = None,
) -> WebhookResult:
    require_billing(settings)
    try:
        event = provider.verify_webhook(raw_body, signature_header, now=now)
    except BillingProviderError as exc:
        raise provider_error(exc) from exc
    if not event.handled:
        return WebhookResult(status="ignored")

    tenant_id = await _resolve_tenant(session, provider.name, event.customer_id, event.tenant_hint)
    if tenant_id is None:
        return WebhookResult(status="ignored")
    try:
        async with tenant_transaction(session, tenant_id):
            workspace_id = (
                await session.execute(
                    text("SELECT id FROM workspaces ORDER BY created_at, id LIMIT 1")
                )
            ).scalar_one_or_none()
    except Exception:
        return WebhookResult(status="ignored")
    if workspace_id is None:
        return WebhookResult(status="ignored")

    try:
        async with tenant_transaction(session, tenant_id):
            row = (
                await session.execute(
                    text(
                        "INSERT INTO billing_events (id, tenant_id, provider, provider_event_id, "
                        "event_type, provider_created_at, payload) VALUES (:id, :t, :p, :e, :type, "
                        ":created, CAST(:payload AS jsonb)) "
                        "ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id"
                    ),
                    {
                        "id": uuid4(),
                        "t": tenant_id,
                        "p": provider.name,
                        "e": event.id,
                        "type": event.type,
                        "created": event.created_at,
                        "payload": json.dumps(event.payload, sort_keys=True),
                    },
                )
            ).one_or_none()
            created = row is not None
            if row is None:
                row = (
                    await session.execute(
                        text(
                            "SELECT id FROM billing_events WHERE tenant_id = :t "
                            "AND provider = :p AND provider_event_id = :e"
                        ),
                        {"t": tenant_id, "p": provider.name, "e": event.id},
                    )
                ).one_or_none()
    except IntegrityError:
        return WebhookResult(status="ignored")
    if row is None:  # same provider event id already stored under another tenant
        return WebhookResult(status="duplicate")
    kwargs = {"publisher": publisher} if publisher is not None else {}
    await enqueue_job(
        session,
        tenant_id,
        workspace_id,
        "billing.process_event",
        {"billing_event_id": str(row.id)},
        f"billing.process_event:{provider.name}:{event.id}"[:160],
        **kwargs,
    )
    return WebhookResult(status="accepted" if created else "duplicate")


async def _resolve_tenant(
    session: AsyncSession, provider: str, customer_id: str | None, hint: UUID | None
) -> UUID | None:
    mapped: UUID | None = None
    if customer_id:
        async with runtime_transaction(session):
            mapped = (
                await session.execute(
                    text("SELECT resolve_billing_customer(:p, :c)"),
                    {"p": provider, "c": customer_id},
                )
            ).scalar_one_or_none()
    if mapped is not None and hint is not None and mapped != hint:
        logger.warning("billing event tenant mismatch; ignored")
        return None
    return mapped or hint
