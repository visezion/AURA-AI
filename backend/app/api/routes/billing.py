"""Billing routes, the public plan catalog, announcements and the provider webhook."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin import service as admin_service
from app.api.deps import IdempotencyKey, Identity
from app.billing import service
from app.billing.stripe import StripeProvider
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.lifecycle import runtime_transaction

router = APIRouter(tags=["billing"])
Session = Annotated[AsyncSession, Depends(get_database_session)]
AppSettings = Annotated[Settings, Depends(get_settings)]


@router.get("/tenants/{tenant_id}/billing", response_model=service.TenantBilling)
async def get_billing(
    tenant_id: UUID, identity: Identity, session: Session, settings: AppSettings
) -> service.TenantBilling:
    return await service.get_tenant_billing(session, identity, settings, tenant_id)


class CheckoutRequest(BaseModel):
    plan_code: str = Field(min_length=1, max_length=80, pattern=r"^[a-z0-9][a-z0-9_-]*$")


class RedirectResponse(BaseModel):
    url: str


@router.post("/tenants/{tenant_id}/billing/checkout", response_model=RedirectResponse)
async def start_checkout(
    tenant_id: UUID,
    payload: CheckoutRequest,
    identity: Identity,
    session: Session,
    settings: AppSettings,
    key: IdempotencyKey,
) -> RedirectResponse:
    url = await service.create_checkout(
        session, identity, settings, tenant_id, payload.plan_code, key
    )
    return RedirectResponse(url=url)


@router.post("/tenants/{tenant_id}/billing/portal", response_model=RedirectResponse)
async def open_portal(
    tenant_id: UUID,
    identity: Identity,
    session: Session,
    settings: AppSettings,
    key: IdempotencyKey,
) -> RedirectResponse:
    return RedirectResponse(
        url=await service.create_portal(session, identity, settings, tenant_id, key)
    )


MAX_WEBHOOK_BYTES = 1_048_576


@router.post("/billing/webhooks/stripe", response_model=service.WebhookResult)
async def stripe_webhook(
    request: Request, session: Session, settings: AppSettings
) -> service.WebhookResult:
    """Raw body is verified before anything is parsed; no cookie or bearer auth applies."""
    declared = request.headers.get("content-length", "0")
    if not declared.isdigit() or int(declared) > MAX_WEBHOOK_BYTES:
        raise HTTPException(413, detail={"code": "payload_too_large"})
    raw = await request.body()
    if len(raw) > MAX_WEBHOOK_BYTES:
        raise HTTPException(413, detail={"code": "payload_too_large"})
    return await service.receive_webhook(
        session,
        settings,
        StripeProvider(settings),
        raw,
        request.headers.get("stripe-signature"),
    )


# --- public catalog -------------------------------------------------------------------------


class PlanEntitlementView(BaseModel):
    key: str
    unit: str
    description: str
    enabled: bool
    limit: int | None
    unlimited: bool


class PlanPrice(BaseModel):
    interval: str
    currency: str
    unit_amount: int | None


class PlanView(BaseModel):
    code: str
    name: str
    version: int
    prices: list[PlanPrice]
    entitlements: list[PlanEntitlementView]


@router.get("/plans", response_model=list[PlanView])
async def list_plans(session: Session, settings: AppSettings) -> list[PlanView]:
    async with runtime_transaction(session):
        versions = (
            await session.execute(
                text(
                    "SELECT DISTINCT ON (p.id) p.code, p.name, pv.id, pv.version FROM plans p "
                    "JOIN plan_versions pv ON pv.plan_id = p.id WHERE pv.status = 'active' "
                    "ORDER BY p.id, pv.version DESC"
                )
            )
        ).all()
        plans: list[PlanView] = []
        for version in sorted(versions, key=lambda row: row.code):
            ents = (
                await session.execute(
                    text(
                        "SELECT pe.entitlement_key AS key, d.unit, d.description, pe.enabled, "
                        "pe.limit_mode::text AS limit_mode, pe.limit_value "
                        "FROM plan_entitlements pe JOIN entitlement_definitions d "
                        "ON d.key = pe.entitlement_key WHERE pe.plan_version_id = :pv "
                        "ORDER BY pe.entitlement_key"
                    ),
                    {"pv": version.id},
                )
            ).all()
            prices = []
            if settings.billing_active:
                prices = (
                    await session.execute(
                        text(
                            "SELECT billing_interval AS interval, currency, unit_amount "
                            "FROM billing_prices WHERE plan_version_id = :pv AND active "
                            "AND provider = :provider ORDER BY billing_interval"
                        ),
                        {"pv": version.id, "provider": settings.billing_provider},
                    )
                ).all()
            plans.append(
                PlanView(
                    code=version.code,
                    name=version.name,
                    version=version.version,
                    prices=[PlanPrice.model_validate(p, from_attributes=True) for p in prices],
                    entitlements=[
                        PlanEntitlementView(
                            key=e.key,
                            unit=e.unit,
                            description=e.description,
                            enabled=e.enabled,
                            limit=e.limit_value,
                            unlimited=e.limit_mode == "unlimited",
                        )
                        for e in ents
                    ],
                )
            )
    return plans


class ActiveAnnouncement(BaseModel):
    id: UUID
    title: str
    body: str
    severity: str
    starts_at: datetime
    ends_at: datetime | None


@router.get("/announcements/active", response_model=list[ActiveAnnouncement])
async def active_announcements(session: Session) -> list:
    return await admin_service.active_announcements(session)
