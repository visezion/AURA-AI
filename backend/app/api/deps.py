import secrets
from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request

from app.api.routes.browser_session import get_browser_session_service
from app.core.authentication import IdentityPrincipal, bearer_scheme, get_oidc_verifier
from app.core.browser_session import COOKIE_NAME, BrowserSessionService

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


async def request_identity(
    request: Request,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
) -> IdentityPrincipal:
    """Resolve the caller from a bearer token or a browser session.

    Browser-session mutations require an allowed Origin and the session CSRF token; safe reads
    only require a valid session. Bearer clients are not cookie-authenticated, so no CSRF check
    applies to them.
    """
    credentials = await bearer_scheme(request)
    if credentials is not None:
        if credentials.scheme.lower() != "bearer":
            raise HTTPException(401, detail={"code": "invalid_access_token"})
        verifier = get_oidc_verifier()
        return await verifier.verify(credentials.credentials)
    if not request.cookies.get(COOKIE_NAME):
        raise HTTPException(401, detail={"code": "session_required"})
    safe = request.method.upper() in SAFE_METHODS
    if not safe:
        origin = request.headers.get("origin")
        if origin not in service.settings.cors_origins:
            raise HTTPException(403, detail={"code": "origin_denied"})
    identity, expected_csrf = await service.session_data(request.cookies.get(COOKIE_NAME))
    if not safe:
        supplied_csrf = request.headers.get("x-csrf-token", "")
        if not supplied_csrf or not secrets.compare_digest(expected_csrf, supplied_csrf):
            raise HTTPException(403, detail={"code": "csrf_denied"})
    return identity


def idempotency_key(
    value: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=120)],
) -> str:
    normalized = value.strip()
    if not normalized:
        raise HTTPException(status_code=422, detail={"code": "invalid_idempotency_key"})
    return normalized


Identity = Annotated[IdentityPrincipal, Depends(request_identity)]
IdempotencyKey = Annotated[str, Depends(idempotency_key)]
