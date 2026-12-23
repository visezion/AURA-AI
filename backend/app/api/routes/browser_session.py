import secrets
from typing import Annotated
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse

from app.core.authentication import OIDCVerifier, get_oidc_verifier
from app.core.browser_session import COOKIE_NAME, SESSION_TTL, BrowserSessionService
from app.core.cache import get_cache
from app.core.config import Settings, get_settings

router = APIRouter(prefix="/browser-session", tags=["browser-session"])


def get_browser_session_service(
    settings: Annotated[Settings, Depends(get_settings)],
    verifier: Annotated[OIDCVerifier, Depends(get_oidc_verifier)],
) -> BrowserSessionService:
    return BrowserSessionService(settings, get_cache(), verifier)


@router.get("/login")
async def login(
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
) -> RedirectResponse:
    url = await service.start()
    state = parse_qs(urlparse(url).query)["state"][0]
    response = RedirectResponse(url, status_code=303)
    response.set_cookie(
        "aura_login_state",
        state,
        max_age=300,
        httponly=True,
        secure=service.settings.environment == "production",
        samesite="lax",
        path="/api/v1/browser-session/callback",
    )
    return response


@router.get("/callback")
async def callback(
    state: str,
    code: str,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    aura_login_state: Annotated[str | None, Cookie()] = None,
) -> RedirectResponse:
    if not aura_login_state or not secrets.compare_digest(state, aura_login_state):
        raise HTTPException(400, detail={"code": "invalid_login_state"})
    session_id = await service.complete(state, code)
    response = RedirectResponse(str(service.settings.browser_post_login_url), status_code=303)
    response.delete_cookie("aura_login_state", path="/api/v1/browser-session/callback")
    response.set_cookie(
        COOKIE_NAME,
        session_id,
        max_age=SESSION_TTL,
        httponly=True,
        secure=service.settings.environment == "production",
        samesite="lax",
        path="/api/v1",
    )
    return response


@router.get("/me")
async def current_session(
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    response: Response,
    aura_session: Annotated[str | None, Cookie()] = None,
) -> dict[str, object]:
    identity, csrf_token = await service.session_data(aura_session)
    response.headers["Cache-Control"] = "no-store"
    return {"identity": identity.model_dump(), "csrf_token": csrf_token}


@router.post("/logout", status_code=204)
async def logout(
    request: Request,
    response: Response,
    service: Annotated[BrowserSessionService, Depends(get_browser_session_service)],
    aura_session: Annotated[str | None, Cookie()] = None,
) -> None:
    origin = request.headers.get("origin")
    if origin not in service.settings.cors_origins:
        raise HTTPException(403, detail={"code": "origin_denied"})
    await service.logout(aura_session)
    response.delete_cookie(COOKIE_NAME, path="/api/v1")
