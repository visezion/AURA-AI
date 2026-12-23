from urllib.parse import parse_qs, urlparse

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from app.api.routes.browser_session import get_browser_session_service
from app.api.routes.products import product_identity
from app.core.browser_session import BrowserSessionService
from app.core.config import Settings
from app.main import app


class FakeCache:
    def __init__(self) -> None:
        self.items: dict[str, str] = {}

    async def set(self, key: str, value: str, **_: object) -> None:
        self.items[key] = value

    async def getdel(self, key: str) -> str | None:
        return self.items.pop(key, None)

    async def get(self, key: str) -> str | None:
        return self.items.get(key)

    async def delete(self, key: str) -> None:
        self.items.pop(key, None)


def _settings() -> Settings:
    return Settings(
        _env_file=None,
        oidc_enabled=True,
        oidc_issuer_url="https://id.example.test",
        oidc_audience="aura-api",
        oidc_jwks_url="https://id.example.test/certs",
        browser_oidc_client_id="aura-web",
        browser_oidc_client_secret="test-only-secret",  # noqa: S106
        browser_oidc_authorize_url="https://id.example.test/auth",
        browser_oidc_token_url="https://id.example.test/token",  # noqa: S106
        browser_oidc_redirect_uri="http://localhost:8000/api/v1/browser-session/callback",
        browser_post_login_url="http://localhost:5173/",
    )


@pytest.mark.asyncio
async def test_browser_login_uses_pkce_and_one_use_state() -> None:
    service = BrowserSessionService(_settings(), FakeCache(), object())  # type: ignore[arg-type]
    url = await service.start()
    query = parse_qs(urlparse(url).query)

    assert query["response_type"] == ["code"]
    assert query["code_challenge_method"] == ["S256"]
    assert "code_verifier" not in query
    assert "client_secret" not in query
    assert len(query["state"][0]) >= 32

    with pytest.raises(HTTPException, match="invalid_login_state"):
        await service.complete("wrong-state", "inert-code")


def test_callback_rejects_state_without_matching_browser_cookie() -> None:
    service = BrowserSessionService(_settings(), FakeCache(), object())  # type: ignore[arg-type]
    app.dependency_overrides[get_browser_session_service] = lambda: service
    try:
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/browser-session/callback?state=attacker&code=inert",
                follow_redirects=False,
            )
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 400


def test_production_browser_login_requires_https() -> None:
    with pytest.raises(ValueError, match="HTTPS"):
        Settings(
            _env_file=None,
            environment="production",
            oidc_enabled=True,
            oidc_issuer_url="https://id.example.test",
            oidc_audience="aura-api",
            oidc_jwks_url="https://id.example.test/certs",
            browser_oidc_client_id="aura-web",
            browser_oidc_client_secret="test-secret",  # noqa: S106
            browser_oidc_authorize_url="https://id.example.test/auth",
            browser_oidc_token_url="https://id.example.test/token",  # noqa: S106
            browser_oidc_redirect_uri="http://localhost:8000/api/v1/browser-session/callback",
            browser_post_login_url="https://aura.example.test/",
        )


@pytest.mark.asyncio
async def test_product_session_requires_origin_and_csrf_token() -> None:
    cache = FakeCache()
    service = BrowserSessionService(_settings(), cache, object())  # type: ignore[arg-type]
    session_id = "test-session-id"
    from app.core.browser_session import _digest

    await cache.set(
        f"browser-session:{_digest(session_id)}",
        '{"identity":{"subject":"operator","issuer":"https://id.example.test",'
        '"audience":"aura-api"},"csrf_token":"expected"}',
    )

    async def check(origin: str | None, csrf: str | None) -> int:
        headers = [(b"cookie", b"aura_session=test-session-id")]
        if origin:
            headers.append((b"origin", origin.encode()))
        if csrf:
            headers.append((b"x-csrf-token", csrf.encode()))
        request = Request({"type": "http", "method": "POST", "path": "/", "headers": headers})
        try:
            await product_identity(request, service)
        except HTTPException as exc:
            return exc.status_code
        return 200

    assert await check(None, "expected") == 403
    assert await check("http://localhost:5173", None) == 403
    assert await check("http://localhost:5173", "wrong") == 403
    assert await check("http://localhost:5173", "expected") == 200
