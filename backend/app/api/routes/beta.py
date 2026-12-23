"""Private beta waitlist: public form endpoints and the platform-admin review queue.

The public endpoints carry no cookies and no ambient authority (CSRF-safe), answer uniformly so
applicants cannot be enumerated, and are throttled per client IP on top of an Origin allow-list and
a honeypot field. Reviewing, exporting and erasing requests needs a platform admin role.
"""

import hashlib
import html
from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from fastapi import APIRouter, BackgroundTasks, Depends, Query, Request, status
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin.deps import require_platform_admin
from app.admin.service import AdminContext
from app.api.deps import IdempotencyKey
from app.beta import service
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.lifecycle import LifecycleError
from app.core.middleware import client_ip

Session = Annotated[AsyncSession, Depends(get_database_session)]
SettingsDep = Annotated[Settings, Depends(get_settings)]
Token = Annotated[str, Query(min_length=10, max_length=200)]
Reader = Annotated[AdminContext, Depends(require_platform_admin("readonly"))]
Support = Annotated[AdminContext, Depends(require_platform_admin("support"))]


async def ip_throttle(request: Request, settings: SettingsDep) -> None:
    """Per-client throttle; /api/v1/public/ is exempt from the global middleware bucket."""
    if not settings.rate_limit_enabled:
        return
    ip = client_ip(request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for)
    await service.throttle(settings, "beta-ip-" + hashlib.sha256(ip.encode()).hexdigest()[:32])


public_router = APIRouter(
    prefix="/public/beta", tags=["beta-public"], dependencies=[Depends(ip_throttle)]
)
admin_router = APIRouter(prefix="/admin/beta-requests", tags=["platform-admin"])

_PAGE = (
    "<!doctype html><html><head><meta charset=utf-8><meta name=robots content=noindex>"
    "<title>{title}</title></head><body><h1>{title}</h1><p>{body}</p>{extra}</body></html>"
)


def _html(title: str, body: str, extra: str = "", code: int = 200) -> HTMLResponse:
    headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
    return HTMLResponse(_PAGE.format(title=title, body=body, extra=extra), code, headers)


class BetaRequestIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=120)
    email: str = Field(min_length=3, max_length=254)
    company: str = Field(min_length=1, max_length=160)
    website: str = Field(min_length=3, max_length=300)
    interest: str = Field(min_length=1, max_length=1500)
    consent: bool
    consent_text_version: str = Field(min_length=1, max_length=40)
    hp: str = Field(default="", max_length=200)  # honeypot: real people never see or fill it

    @field_validator("website")
    @classmethod
    def _website(cls, value: str) -> str:
        candidate = value if "://" in value else f"https://{value}"
        parts = urlsplit(candidate)
        if parts.scheme not in {"http", "https"} or "." not in (parts.hostname or ""):
            raise ValueError("website must be an http(s) address")
        return candidate


class BetaAccepted(BaseModel):
    status: Literal["received"]
    # True only when this deployment can send the double opt-in email; otherwise requests stay
    # unconfirmed until reviewed by hand.
    confirmation_email: bool


class ConsentView(BaseModel):
    version: str
    text: str
    confirmation_email: bool


@public_router.get("/consent", response_model=ConsentView)
async def consent(settings: SettingsDep) -> dict:
    return {**service.consent_view(), "confirmation_email": service.sender_configured(settings)}


@public_router.post("", response_model=BetaAccepted, status_code=status.HTTP_202_ACCEPTED)
async def submit(
    body: BetaRequestIn,
    request: Request,
    session: Session,
    settings: SettingsDep,
    background: BackgroundTasks,
) -> dict:
    pending = await service.submit(
        session,
        settings,
        body,
        origin=request.headers.get("origin"),
        client_ip=client_ip(
            request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for
        ),
        user_agent=request.headers.get("user-agent"),
    )
    if pending is not None and service.sender_configured(settings):
        factory = request.app.dependency_overrides.get(get_database_session, get_database_session)
        background.add_task(_send, factory, settings, pending)
    return {"status": "received", "confirmation_email": service.sender_configured(settings)}


async def _send(factory, settings: Settings, pending: service.PendingMail) -> None:
    """Deliver the double opt-in mail after the response, on its own session."""
    generator = factory()
    session = await anext(generator)
    try:
        await service.send_confirmation(session, settings, pending)
    finally:
        await generator.aclose()


@public_router.get("/confirm")
async def confirm(token: Token, session: Session) -> HTMLResponse:
    result = await service.confirm(session, token)
    if result == "invalid":
        return _html("Link invalid", "This confirmation link is invalid or has expired.", code=400)
    return _html(
        "Email confirmed",
        "Thank you. Your email address is confirmed and your request is waiting for review.",
    )


@public_router.get("/erase")
async def erase_page(token: Token) -> HTMLResponse:
    """GET never changes state (link scanners prefetch); the form posts the erasure."""
    safe = html.escape("".join(ch for ch in token if ch.isalnum() or ch in ".-_"))
    form = (
        f'<form method="post" action="/api/v1/public/beta/erase?token={safe}">'
        '<button type="submit">Delete my request</button></form>'
    )
    return _html("Delete your beta request", "This permanently deletes the details you sent.", form)


@public_router.post("/erase")
async def erase(token: Token, session: Session) -> HTMLResponse:
    if not await service.erase_by_token(session, token):
        return _html(
            "Link invalid", "This link is invalid or the request was already deleted.", code=400
        )
    return _html("Request deleted", "Your beta request and the details you sent were deleted.")


# --- platform admin review queue -------------------------------------------------------------


class BetaRequestView(BaseModel):
    id: UUID
    name: str
    email: str
    company: str
    website: str
    interest: str
    consent_text_version: str
    consent_at: datetime
    status: Literal["unconfirmed", "confirmed", "approved", "declined"]
    confirmed_at: datetime | None
    confirmation_sent_at: datetime | None
    reviewed_by: UUID | None
    reviewed_at: datetime | None
    review_note: str | None
    created_at: datetime


class BetaRequestPage(BaseModel):
    items: list[BetaRequestView]
    total: int
    limit: int
    offset: int


class Review(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    decision: Literal["approved", "declined"]
    note: str = Field(min_length=3, max_length=500)


class Erase(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    reason: str = Field(min_length=3, max_length=500)


class BetaReviewResult(BaseModel):
    applied: bool
    idempotent_replay: bool


@admin_router.get("", response_model=BetaRequestPage)
async def list_requests(
    admin: Reader,
    session: Session,
    status: Literal["unconfirmed", "confirmed", "approved", "declined"] | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100000)] = 0,
) -> BetaRequestPage:
    rows = await service.list_requests(session, admin, status, limit, offset)
    return BetaRequestPage(
        items=[BetaRequestView.model_validate(r, from_attributes=True) for r in rows],
        total=rows[0].total_count if rows else 0,
        limit=limit,
        offset=offset,
    )


@admin_router.get("/{request_id}/export", response_model=BetaRequestView)
async def export_request(request_id: UUID, admin: Support, session: Session) -> BetaRequestView:
    """Data-subject export of one applicant's stored record (audited)."""
    row = await service.get_request(session, admin, request_id, uuid4().hex)
    if row is None:
        raise LifecycleError("beta_request_not_found", 404)
    return BetaRequestView.model_validate(row, from_attributes=True)


@admin_router.post("/{request_id}/review", response_model=BetaReviewResult)
async def review(
    request_id: UUID, payload: Review, admin: Support, session: Session, key: IdempotencyKey
) -> BetaReviewResult:
    """Approve or decline. Approval records the decision only: see docs/BETA.md for the gap."""
    applied = await service.review_request(
        session, admin, request_id, payload.decision, payload.note, key
    )
    return BetaReviewResult(applied=applied, idempotent_replay=not applied)


@admin_router.post("/{request_id}/erase", response_model=BetaReviewResult)
async def erase_request(
    request_id: UUID, payload: Erase, admin: Support, session: Session, key: IdempotencyKey
) -> BetaReviewResult:
    applied = await service.delete_request(session, admin, request_id, payload.reason, key)
    return BetaReviewResult(applied=applied, idempotent_replay=not applied)
