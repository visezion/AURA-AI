import re
import secrets
from typing import Annotated
from urllib.parse import parse_qs, urljoin, urlparse

from fastapi import APIRouter, Cookie, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.authentication import OIDCVerifier, get_oidc_verifier
from app.core.browser_session import (
    BrowserSessionService,
    cookie_secure,
    session_cookie_name,
    session_cookie_path,
)
from app.core.cache import get_cache
from app.core.config import Settings, get_settings
from app.core.database import get_engine
from app.core.security_events import (
    RequestContext,
    SecurityEventRecorder,
    build_request_context,
)

router = APIRouter(prefix="/browser-session", tags=["browser-session"])

LOGIN_STATE_COOKIE = "aura_login_state"
LOGIN_STATE_PATH = "/api/v1/browser-session/callback"
LOGIN_RETURN_COOKIE = "aura_login_return"

# Only these console paths may be resumed after sign-in. The pattern is deliberately narrow:
# a single leading slash, URL-safe characters, no scheme, authority, backslash or dot segments.
_RETURN_TO_PATTERN = re.compile(r"^/invite/[A-Za-z0-9_-]{8,200}$")


def safe_return_to(value: str | None) -> str | None:
    """Return the path when it is an allowed same-origin console path, else None (never raises)."""
    if value and _RETURN_TO_PATTERN.fullmatch(value):
        return value
    return None


def _new_database_session() -> AsyncSession:
    return async_sessionmaker(get_engine(), expire_on_commit=False)()


def get_browser_session_service(
    settings: Annotated[Settings, Depends(get_settings)],
    verifier: Annotated[OIDCVerifier, Depends(get_oidc_verifier)],
) -> BrowserSessionService:
    recorder = SecurityEventRecorder(_new_database_session)
    return BrowserSessionService(settings, get_cache(), verifier, recorder)


def request_context(request: Request) -> RequestContext:
    return build_request_context(
        request.client.host if request.client else None,
        request.headers.get("user-agent"),
        request.headers.get("x-request-id"),
    )


def _set_session_cookie(response: Response, settings: Settings, session_id: str) -> None:
    response.set_cookie(
        session_cookie_name(settings),
        session_id,
        max_age=settings.browser_session_absolute_seconds,
        httponly=True,
        secure=cookie_secure(settings),
        samesite="lax",
        path=session_cookie_path(settings),
    )


def _clear_session_cookie(response: Response, settings: Settings) -> None:
    response.delete_cookie(
        session_cookie_name(settings),
        path=session_cookie_path(settings),
        httponly=True,
        secure=cookie_secure(settings),
        samesite="lax",
    )


def _require_origin(request: Request, service: BrowserSessionService) -> None:
    if request.headers.get("origin") not in service.settings.cors_origins:
        raise HTTPException(403, detail={"code": "origin_denied"})


@router.get("/login")
async def login(
    request: Request,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    return_to: Annotated[str | None, Query(max_length=300)] = None,
) -> RedirectResponse:
    await service.enforce_rate_limit("login", request_context(request))
    url = await service.start()
    state = parse_qs(urlparse(url).query)["state"][0]
    response = RedirectResponse(url, status_code=303)
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        LOGIN_STATE_COOKIE,
        state,
        max_age=300,
        httponly=True,
        secure=cookie_secure(service.settings),
        samesite="lax",
        path=LOGIN_STATE_PATH,
    )
    allowed = safe_return_to(return_to)
    if allowed:
        response.set_cookie(
            LOGIN_RETURN_COOKIE,
            allowed,
            max_age=300,
            httponly=True,
            secure=cookie_secure(service.settings),
            samesite="lax",
            path=LOGIN_STATE_PATH,
        )
    return response


@router.get("/callback")
async def callback(
    request: Request,
    state: str,
    code: str,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    aura_login_state: Annotated[str | None, Cookie()] = None,
    aura_session: Annotated[str | None, Cookie()] = None,
    aura_login_return: Annotated[str | None, Cookie()] = None,
) -> RedirectResponse:
    context = request_context(request)
    await service.enforce_rate_limit("callback", context)
    if not aura_login_state or not secrets.compare_digest(state, aura_login_state):
        await service.sign_in_failed(context, "state_cookie_mismatch")
        raise HTTPException(400, detail={"code": "invalid_login_state"})
    session_id = await service.complete(state, code, context, previous_session_id=aura_session)
    destination = str(service.settings.browser_post_login_url)
    resume = safe_return_to(aura_login_return)
    if resume:
        # urljoin with a validated absolute path keeps the configured scheme and host.
        destination = urljoin(destination, resume)
    response = RedirectResponse(destination, status_code=303)
    response.headers["Cache-Control"] = "no-store"
    response.delete_cookie(LOGIN_STATE_COOKIE, path=LOGIN_STATE_PATH)
    response.delete_cookie(LOGIN_RETURN_COOKIE, path=LOGIN_STATE_PATH)
    _set_session_cookie(response, service.settings, session_id)
    return response


@router.get("/me")
async def current_session(
    request: Request,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    response: Response,
    aura_session: Annotated[str | None, Cookie()] = None,
) -> dict[str, object]:
    identity, csrf_token = await service.session_data(aura_session, request_context(request))
    response.headers["Cache-Control"] = "no-store"
    return {"identity": identity.model_dump(), "csrf_token": csrf_token}


@router.post("/logout", status_code=204)
async def logout(
    request: Request,
    response: Response,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    aura_session: Annotated[str | None, Cookie()] = None,
) -> None:
    _require_origin(request, service)
    await service.logout(aura_session, request_context(request))
    _clear_session_cookie(response, service.settings)


@router.post("/revoke-all")
async def revoke_all_sessions(
    request: Request,
    response: Response,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    aura_session: Annotated[str | None, Cookie()] = None,
) -> dict[str, int]:
    """Revoke every session of the calling identity; requires Origin and the CSRF token."""
    _require_origin(request, service)
    _, expected_csrf = await service.session_data(aura_session)
    supplied = request.headers.get("x-csrf-token", "")
    if not supplied or not secrets.compare_digest(expected_csrf, supplied):
        raise HTTPException(403, detail={"code": "csrf_denied"})
    revoked = await service.revoke_all(aura_session, request_context(request))
    _clear_session_cookie(response, service.settings)
    response.headers["Cache-Control"] = "no-store"
    return {"revoked": revoked}
