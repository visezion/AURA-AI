"""Unauthenticated email endpoints: subscribe, confirm, unsubscribe and provider webhooks.

No cookies are read or set here, so there is no ambient authority to forge (CSRF-safe). All
failures are uniform and carry no tenant information.
"""

import hashlib
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Query, Request, status
from fastapi.responses import HTMLResponse, PlainTextResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import get_database_session
from app.core.middleware import client_ip
from app.email import public, schemas
from app.email.errors import EmailError


async def ip_throttle(request: Request) -> None:
    """Per-client throttle: /api/v1/public/ is exempt from the global middleware bucket."""
    settings = get_settings()
    if not settings.rate_limit_enabled:
        return
    ip = client_ip(request.scope, trust_forwarded_for=settings.rate_limit_trust_forwarded_for)
    await public.throttle(settings, "email-pub-ip-" + hashlib.sha256(ip.encode()).hexdigest()[:32])


router = APIRouter(prefix="/public", tags=["email-public"], dependencies=[Depends(ip_throttle)])
Session = Annotated[AsyncSession, Depends(get_database_session)]
Token = Annotated[str, Query(min_length=10, max_length=200)]

_PAGE = (
    "<!doctype html><html><head><meta charset=utf-8><meta name=robots content=noindex>"
    "<title>{title}</title></head><body><h1>{title}</h1><p>{body}</p>{extra}</body></html>"
)


def _html(title: str, body: str, extra: str = "", code: int = 200) -> HTMLResponse:
    headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
    return HTMLResponse(_PAGE.format(title=title, body=body, extra=extra), code, headers)


def _origin(ip_request: Request) -> str | None:
    return ip_request.headers.get("origin")


def _client(request: Request) -> str:
    return client_ip(
        request.scope, trust_forwarded_for=get_settings().rate_limit_trust_forwarded_for
    )


@router.post("/forms/{form_token}/subscribe", status_code=status.HTTP_202_ACCEPTED)
async def subscribe(
    form_token: str,
    body: schemas.SubscribeRequest,
    request: Request,
    session: Session,
) -> dict[str, str]:
    if len(form_token) > 100:
        raise EmailError("not_found", 404)
    await public.subscribe(
        session,
        get_settings(),
        form_token,
        body,
        origin=_origin(request),
        client_ip=_client(request),
        user_agent=request.headers.get("user-agent"),
    )
    return {"status": "pending_confirmation"}


@router.get("/confirm")
async def confirm(token: Token, request: Request, session: Session) -> HTMLResponse:
    result = await public.confirm(
        session,
        get_settings(),
        token,
        client_ip=_client(request),
        user_agent=request.headers.get("user-agent"),
    )
    if result == "invalid":
        return _html("Link invalid", "This confirmation link is invalid or has expired.", code=400)
    return _html("Subscription confirmed", "Thank you. Your subscription is confirmed.")


@router.get("/unsubscribe")
async def unsubscribe_page(token: Token) -> HTMLResponse:
    """GET never changes state (link scanners prefetch); the form posts the one-click request."""
    safe = "".join(ch for ch in token if ch.isalnum() or ch in ".-_")
    form = (
        f'<form method="post" action="/api/v1/public/unsubscribe?token={safe}">'
        '<button type="submit">Unsubscribe</button></form>'
    )
    return _html("Unsubscribe", "Confirm that you no longer want to receive these emails.", form)


@router.post("/unsubscribe")
async def unsubscribe(token: Token, request: Request, session: Session) -> PlainTextResponse:
    """RFC 8058 one-click endpoint (body ``List-Unsubscribe=One-Click`` is accepted, not needed)."""
    result = await public.unsubscribe(
        session,
        get_settings(),
        token,
        client_ip=_client(request),
        user_agent=request.headers.get("user-agent"),
    )
    if result == "invalid":
        return PlainTextResponse("invalid or expired link", status_code=400)
    return PlainTextResponse("unsubscribed")


@router.post("/email/events/{webhook_token}")
async def email_events(
    webhook_token: str,
    request: Request,
    session: Session,
    signature: Annotated[str | None, Header(alias="X-Aura-Signature")] = None,
    timestamp: Annotated[str | None, Header(alias="X-Aura-Timestamp")] = None,
) -> dict[str, int]:
    if len(webhook_token) > 100:
        raise EmailError("not_found", 404)
    body = await request.body()
    if len(body) > 256 * 1024:
        raise EmailError("payload_too_large", 413)
    return await public.ingest_webhook(
        session, get_settings(), webhook_token, body, signature, timestamp
    )
