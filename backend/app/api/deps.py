import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.browser_session import get_browser_session_service
from app.core.access_tokens import TOKEN_PREFIX, authenticate_access_token
from app.core.authentication import IdentityPrincipal, bearer_scheme, get_oidc_verifier
from app.core.browser_session import COOKIE_NAME, BrowserSessionService
from app.core.config import get_settings
from app.core.database import get_database_session

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


@asynccontextmanager
async def _token_session(request: Request) -> AsyncIterator[AsyncSession]:
    """A short-lived session for token lookup (opened only for bearer-token requests)."""
    factory = request.app.dependency_overrides.get(get_database_session, get_database_session)
    generator = factory()
    session = await anext(generator)
    try:
        yield session
    finally:
        await generator.aclose()


async def request_identity(
    request: Request,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
) -> IdentityPrincipal:
    """Resolve the caller from a bearer token or a browser session.

    Browser-session mutations require an allowed Origin and the session CSRF token; safe reads
    only require a valid session. Bearer clients are not cookie-authenticated, so no CSRF check
    applies to them. A bearer value starting with ``aura_pat_`` is a personal access token: it
    resolves to a workspace-bound, role- and scope-capped principal (see app.core.access_tokens).
    """
    credentials = await bearer_scheme(request)
    if credentials is not None:
        if credentials.scheme.lower() != "bearer":
            raise HTTPException(401, detail={"code": "invalid_access_token"})
        if credentials.credentials.startswith(TOKEN_PREFIX):
            async with _token_session(request) as session:
                return await authenticate_access_token(
                    credentials.credentials, request, session, get_settings()
                )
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
