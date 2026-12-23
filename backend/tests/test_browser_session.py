from urllib.parse import parse_qs, urlparse

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.api.routes.browser_session import get_browser_session_service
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
