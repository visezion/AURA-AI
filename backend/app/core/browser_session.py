import base64
import hashlib
import json
import secrets
from urllib.parse import urlencode

import httpx
from fastapi import HTTPException
from redis.asyncio import Redis

from app.core.authentication import IdentityPrincipal, OIDCVerifier
from app.core.config import Settings

COOKIE_NAME = "aura_session"
STATE_TTL = 300
SESSION_TTL = 3600


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _challenge(verifier: str) -> str:
    return (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )


class BrowserSessionService:
    def __init__(self, settings: Settings, cache: Redis, verifier: OIDCVerifier) -> None:
        self.settings = settings
        self.cache = cache
        self.verifier = verifier

    def _configured(self) -> None:
        if not all(
            (
                self.settings.browser_oidc_client_id,
                self.settings.browser_oidc_client_secret,
                self.settings.browser_oidc_authorize_url,
                self.settings.browser_oidc_token_url,
                self.settings.browser_oidc_redirect_uri,
                self.settings.browser_post_login_url,
            )
        ):
            raise HTTPException(503, detail={"code": "browser_login_unavailable"})

    async def start(self) -> str:
        self._configured()
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(48)
        await self.cache.set(f"oidc-state:{_digest(state)}", verifier, ex=STATE_TTL, nx=True)
        parameters = {
            "response_type": "code",
            "client_id": self.settings.browser_oidc_client_id,
            "redirect_uri": self.settings.browser_oidc_redirect_uri,
            "scope": "openid",
            "state": state,
            "code_challenge": _challenge(verifier),
            "code_challenge_method": "S256",
        }
        return f"{self.settings.browser_oidc_authorize_url}?{urlencode(parameters)}"

    async def complete(self, state: str, code: str) -> str:
        self._configured()
        verifier = await self.cache.getdel(f"oidc-state:{_digest(state)}")
        if not verifier:
            raise HTTPException(400, detail={"code": "invalid_login_state"})
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                result = await client.post(
                    str(self.settings.browser_oidc_token_url),
                    data={
                        "grant_type": "authorization_code",
                        "code": code,
                        "redirect_uri": self.settings.browser_oidc_redirect_uri,
                        "client_id": self.settings.browser_oidc_client_id,
                        "client_secret": self.settings.browser_oidc_client_secret,
                        "code_verifier": verifier,
                    },
                )
            result.raise_for_status()
            token = result.json()["access_token"]
            identity = await self.verifier.verify(token)
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            raise HTTPException(401, detail={"code": "login_failed"}) from exc
        session_id = secrets.token_urlsafe(32)
        csrf_token = secrets.token_urlsafe(32)
        await self.cache.set(
            f"browser-session:{_digest(session_id)}",
            json.dumps({"identity": identity.model_dump(), "csrf_token": csrf_token}),
            ex=SESSION_TTL,
            nx=True,
        )
        return session_id

    async def session_data(self, session_id: str | None) -> tuple[IdentityPrincipal, str]:
        if not session_id:
            raise HTTPException(401, detail={"code": "session_required"})
        payload = await self.cache.get(f"browser-session:{_digest(session_id)}")
        if not payload:
            raise HTTPException(401, detail={"code": "session_expired"})
        data = json.loads(payload)
        return IdentityPrincipal.model_validate(data["identity"]), data["csrf_token"]

    async def identity(self, session_id: str | None) -> IdentityPrincipal:
        identity, _ = await self.session_data(session_id)
        return identity

    async def logout(self, session_id: str | None) -> None:
        if session_id:
            await self.cache.delete(f"browser-session:{_digest(session_id)}")
