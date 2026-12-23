import json
import time
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from redis.exceptions import RedisError
from starlette.requests import Request

from app.api.routes.browser_session import get_browser_session_service
from app.api.routes.products import product_identity
from app.core.authentication import IdentityPrincipal
from app.core.browser_session import (
    BrowserSessionService,
    SessionCookieAliasMiddleware,
    _digest,
)
from app.core.config import Settings
from app.core.security_events import RequestContext, build_request_context
from app.main import app


class FakeCache:
    def __init__(self) -> None:
        self.items: dict[str, str] = {}
        self.zsets: dict[str, dict[str, float]] = {}
        self.counters: dict[str, int] = {}
        self.fail = False

    def _check(self) -> None:
        if self.fail:
            raise RedisError("unavailable")

    async def set(
        self, key: str, value: str, nx: bool = False, xx: bool = False, **_: object
    ) -> bool | None:
        self._check()
        if (nx and key in self.items) or (xx and key not in self.items):
            return None
        self.items[key] = value
        return True

    async def getdel(self, key: str) -> str | None:
        self._check()
        return self.items.pop(key, None)

    async def get(self, key: str) -> str | None:
        self._check()
        return self.items.get(key)

    async def delete(self, key: str) -> None:
        self._check()
        self.items.pop(key, None)
        self.zsets.pop(key, None)

    async def incr(self, key: str) -> int:
        self._check()
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]

    async def expire(self, key: str, seconds: int) -> None:
        self._check()

    async def zadd(self, key: str, mapping: dict[str, float]) -> None:
        self._check()
        self.zsets.setdefault(key, {}).update(mapping)

    async def zcard(self, key: str) -> int:
        return len(self.zsets.get(key, {}))

    async def zrange(self, key: str, start: int, stop: int) -> list[str]:
        ordered = [m for m, _ in sorted(self.zsets.get(key, {}).items(), key=lambda i: i[1])]
        return ordered[start : None if stop == -1 else stop + 1]

    async def zrem(self, key: str, member: str) -> None:
        self.zsets.get(key, {}).pop(member, None)

    async def zremrangebyscore(self, key: str, low: object, high: float) -> None:
        members = self.zsets.get(key, {})
        for member in [m for m, score in members.items() if score <= high]:
            del members[member]


class FakeVerifier:
    def __init__(self, nonce_ok: bool = True, subject: str = "operator") -> None:
        self.nonce_ok = nonce_ok
        self.subject = subject

    async def verify(self, token: str) -> IdentityPrincipal:
        return IdentityPrincipal(
            subject=self.subject, issuer="https://id.example.test", audience="aura-api"
        )

    async def verify_id_token(self, token: str, *, client_id: str, nonce: str) -> str:
        if not self.nonce_ok:
            raise HTTPException(401, detail={"code": "invalid_access_token"})
        return self.subject


class FakeEvents:
    def __init__(self) -> None:
        self.events: list[tuple[str, object]] = []
        self.provisioned = 0
        self.fail_provision = False

    async def provision_and_record_sign_in(self, identity: object, context: object) -> None:
        if self.fail_provision:
            raise RuntimeError("database down")
        self.provisioned += 1
        self.events.append(("sign_in_succeeded", None))

    async def record(
        self, event_type: str, outcome: str, context: object, **kwargs: object
    ) -> None:
        self.events.append((event_type, kwargs.get("reason")))


class FakeTokenClient:
    def __init__(self, *_: object, **__: object) -> None:
        pass

    async def __aenter__(self) -> FakeTokenClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def post(self, url: str, data: dict[str, str]) -> httpx.Response:
        request = httpx.Request("POST", url)
        return httpx.Response(
            200, json={"access_token": "a.b.c", "id_token": "d.e.f"}, request=request
        )


CONTEXT = RequestContext(ip_prefix="192.0.2.0/24", user_agent="pytest", correlation_id="corr-1234")


def _settings(**overrides: object) -> Settings:
    values: dict[str, object] = {
        "oidc_enabled": True,
        "oidc_issuer_url": "https://id.example.test",
        "oidc_audience": "aura-api",
        "oidc_jwks_url": "https://id.example.test/certs",
        "browser_oidc_client_id": "aura-web",
        "browser_oidc_client_secret": "test-only-secret",
        "browser_oidc_authorize_url": "https://id.example.test/auth",
        "browser_oidc_token_url": "https://id.example.test/token",
        "browser_oidc_redirect_uri": "http://localhost:8000/api/v1/browser-session/callback",
        "browser_post_login_url": "http://localhost:5173/",
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[arg-type]


def _service(events: FakeEvents | None = None, **overrides: object) -> BrowserSessionService:
    return BrowserSessionService(
        _settings(**overrides),
        FakeCache(),  # type: ignore[arg-type]
        FakeVerifier(),  # type: ignore[arg-type]
        events,  # type: ignore[arg-type]
    )


async def _login(
    service: BrowserSessionService, monkeypatch: pytest.MonkeyPatch, previous: str | None = None
) -> str:
    monkeypatch.setattr("app.core.browser_session.httpx.AsyncClient", FakeTokenClient)
    query = parse_qs(urlparse(await service.start()).query)
    return await service.complete(query["state"][0], "code", CONTEXT, previous)


@pytest.mark.asyncio
async def test_browser_login_uses_pkce_and_one_use_state() -> None:
    service = _service()
    url = await service.start()
    query = parse_qs(urlparse(url).query)

    assert query["response_type"] == ["code"]
    assert query["code_challenge_method"] == ["S256"]
    assert "code_verifier" not in query
    assert "client_secret" not in query
    assert len(query["state"][0]) >= 32
    assert len(query["nonce"][0]) >= 32

    with pytest.raises(HTTPException, match="invalid_login_state"):
        await service.complete("wrong-state", "inert-code")


def test_callback_rejects_state_without_matching_browser_cookie() -> None:
    service = _service()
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


def test_login_sets_strict_state_cookie_and_is_rate_limited() -> None:
    service = _service(browser_login_rate_limit=1)
    app.dependency_overrides[get_browser_session_service] = lambda: service
    try:
        with TestClient(app) as client:
            first = client.get("/api/v1/browser-session/login", follow_redirects=False)
            second = client.get("/api/v1/browser-session/login", follow_redirects=False)
    finally:
        app.dependency_overrides.clear()
    assert first.status_code == 303
    cookie = first.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie
    assert second.status_code == 429 and "retry-after" in second.headers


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
    now = time.time()

    await cache.set(
        f"browser-session:{_digest(session_id)}",
        json.dumps(
            {
                "identity": {
                    "subject": "operator",
                    "issuer": "https://id.example.test",
                    "audience": "aura-api",
                },
                "csrf_token": "expected",
                "created_at": now,
                "last_seen": now,
            }
        ),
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


@pytest.mark.asyncio
async def test_login_provisions_user_and_records_sign_in(monkeypatch: pytest.MonkeyPatch) -> None:
    events = FakeEvents()
    service = _service(events)
    assert await _login(service, monkeypatch)
    assert events.provisioned == 1


@pytest.mark.asyncio
async def test_nonce_mismatch_fails_login_and_records_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events = FakeEvents()
    service = _service(events)
    service.verifier = FakeVerifier(nonce_ok=False)  # type: ignore[assignment]
    with pytest.raises(HTTPException, match="login_failed"):
        await _login(service, monkeypatch)
    assert ("sign_in_failed", "token_invalid") in events.events
    assert not service.cache.items  # type: ignore[attr-defined]


@pytest.mark.asyncio
async def test_login_fails_closed_when_provisioning_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    events = FakeEvents()
    events.fail_provision = True
    service = _service(events)
    with pytest.raises(HTTPException) as caught:
        await _login(service, monkeypatch)
    assert caught.value.status_code == 503
    sessions = [k for k in service.cache.items if k.startswith("browser-session:")]  # type: ignore[attr-defined]
    assert not sessions


@pytest.mark.asyncio
async def test_login_rotates_session_and_revokes_presented_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = _service(FakeEvents())
    first = await _login(service, monkeypatch)
    second = await _login(service, monkeypatch, previous=first)
    assert first != second
    with pytest.raises(HTTPException, match="session_expired"):
        await service.session_data(first)
    assert (await service.session_data(second))[0].subject == "operator"


@pytest.mark.asyncio
async def test_concurrent_session_cap_evicts_oldest(monkeypatch: pytest.MonkeyPatch) -> None:
    events = FakeEvents()
    service = _service(events, browser_session_max_per_identity=2)
    sessions = [await _login(service, monkeypatch) for _ in range(3)]
    with pytest.raises(HTTPException, match="session_expired"):
        await service.session_data(sessions[0])
    await service.session_data(sessions[1])
    await service.session_data(sessions[2])
    assert ("session_revoked", "session_cap") in events.events


@pytest.mark.asyncio
async def test_idle_and_absolute_timeouts_expire_and_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events = FakeEvents()
    service = _service(events, browser_session_idle_seconds=60)
    cache: FakeCache = service.cache  # type: ignore[assignment]

    session_id = await _login(service, monkeypatch)
    key = f"browser-session:{_digest(session_id)}"
    data = json.loads(cache.items[key])
    data["last_seen"] -= 120
    cache.items[key] = json.dumps(data)
    with pytest.raises(HTTPException, match="session_expired"):
        await service.session_data(session_id, CONTEXT)
    assert ("session_expired", "idle_timeout") in events.events
    assert key not in cache.items

    session_id = await _login(service, monkeypatch)
    key = f"browser-session:{_digest(session_id)}"
    data = json.loads(cache.items[key])
    data["created_at"] -= service.settings.browser_session_absolute_seconds + 5
    cache.items[key] = json.dumps(data)
    with pytest.raises(HTTPException, match="session_expired"):
        await service.session_data(session_id, CONTEXT)
    assert ("session_expired", "absolute_timeout") in events.events


@pytest.mark.asyncio
async def test_session_without_timestamps_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    service = _service()
    cache: FakeCache = service.cache  # type: ignore[assignment]
    session_id = await _login(service, monkeypatch)
    key = f"browser-session:{_digest(session_id)}"
    data = json.loads(cache.items[key])
    del data["created_at"], data["last_seen"]
    cache.items[key] = json.dumps(data)
    with pytest.raises(HTTPException, match="session_expired"):
        await service.session_data(session_id)


@pytest.mark.asyncio
async def test_logout_and_revoke_all_remove_server_side_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events = FakeEvents()
    service = _service(events)
    first = await _login(service, monkeypatch)
    second = await _login(service, monkeypatch)
    third = await _login(service, monkeypatch)
    await service.logout(first, CONTEXT)
    with pytest.raises(HTTPException):
        await service.session_data(first)
    assert await service.revoke_all(second, CONTEXT) == 2
    for revoked in (second, third):
        with pytest.raises(HTTPException):
            await service.session_data(revoked)
    assert ("sign_out", None) in events.events
    assert ("session_revoked", "user_revoke_all") in events.events


@pytest.mark.asyncio
async def test_session_store_outage_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    service = _service()
    session_id = await _login(service, monkeypatch)
    service.cache.fail = True  # type: ignore[attr-defined]
    with pytest.raises(HTTPException) as caught:
        await service.session_data(session_id)
    assert caught.value.status_code == 503


@pytest.mark.asyncio
async def test_rate_limit_blocks_and_fails_closed_in_production() -> None:
    service = _service(browser_login_rate_limit=2)
    await service.enforce_rate_limit("login", CONTEXT)
    await service.enforce_rate_limit("login", CONTEXT)
    with pytest.raises(HTTPException) as caught:
        await service.enforce_rate_limit("login", CONTEXT)
    assert caught.value.status_code == 429

    service.cache.fail = True  # type: ignore[attr-defined]
    await service.enforce_rate_limit("login", CONTEXT)  # development fails open
    production = _service(
        environment="production",
        oidc_issuer_url="https://id.example.test",
        browser_oidc_redirect_uri="https://aura.example.test/api/v1/browser-session/callback",
        browser_post_login_url="https://aura.example.test/",
    )
    production.cache.fail = True  # type: ignore[attr-defined]
    with pytest.raises(HTTPException) as unavailable:
        await production.enforce_rate_limit("login", CONTEXT)
    assert unavailable.value.status_code == 503


@pytest.mark.asyncio
async def test_host_cookie_alias_drops_unprefixed_cookie_in_production() -> None:
    seen: list[bytes] = []

    async def downstream(scope: dict, receive: object, send: object) -> None:
        seen.extend(v for k, v in scope["headers"] if k == b"cookie")

    middleware = SessionCookieAliasMiddleware(downstream, production=True)
    scope = {
        "type": "http",
        "headers": [(b"cookie", b"aura_session=planted; __Host-aura_session=real; other=1")],
    }
    await middleware(scope, None, None)
    assert seen == [b"aura_session=real; other=1"]


def test_production_cookie_must_be_secure_and_timeouts_ordered() -> None:
    with pytest.raises(ValueError, match="Secure"):
        Settings(_env_file=None, environment="production", browser_session_cookie_secure=False)
    with pytest.raises(ValueError, match="idle"):
        Settings(
            _env_file=None,
            browser_session_idle_seconds=7200,
            browser_session_absolute_seconds=3600,
        )


def test_request_context_truncates_and_never_keeps_full_address() -> None:
    context = build_request_context("203.0.113.77", "agent\x00" + "x" * 500, "bad id!")
    assert context.ip_prefix == "203.0.113.0/24"
    assert context.user_agent is not None and len(context.user_agent) == 200
    assert "\x00" not in context.user_agent
    assert context.correlation_id != "bad id!"
    ipv6 = build_request_context("2001:db8:1:2::1", None, "request-id-0001")
    assert ipv6.ip_prefix == "2001:db8:1::/48"
    assert ipv6.correlation_id == "request-id-0001"
    assert build_request_context("not-an-ip", None, None).ip_prefix is None


INVITE_ID = "AbCdEf123456-_xyz"


def test_login_remembers_only_validated_invite_return_path() -> None:
    service = _service()
    app.dependency_overrides[get_browser_session_service] = lambda: service
    try:
        with TestClient(app) as client:
            good = client.get(
                f"/api/v1/browser-session/login?return_to=/invite/{INVITE_ID}",
                follow_redirects=False,
            )
            bad = [
                "https://evil.example/invite/" + INVITE_ID,
                "//evil.example/invite/" + INVITE_ID,
                "/\\evil.example",
                "/invite/../admin",
                "/invite/short",
                "/settings",
            ]
            bad_responses = [
                client.get(
                    "/api/v1/browser-session/login",
                    params={"return_to": value},
                    follow_redirects=False,
                )
                for value in bad
            ]
    finally:
        app.dependency_overrides.clear()
    assert "aura_login_return=" in good.headers["set-cookie"]
    assert f"/invite/{INVITE_ID}" in good.headers["set-cookie"]
    for response in bad_responses:
        assert response.status_code == 303
        assert "aura_login_return" not in response.headers["set-cookie"]


def test_callback_resumes_invite_path_on_configured_origin(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = _service()

    async def fake_complete(*args: object, **kwargs: object) -> str:
        return "session-id"

    monkeypatch.setattr(service, "complete", fake_complete)
    app.dependency_overrides[get_browser_session_service] = lambda: service
    path = "/api/v1/browser-session/callback"
    try:
        with TestClient(app) as client:
            client.cookies.set("aura_login_state", "s", path=path)
            client.cookies.set("aura_login_return", f"/invite/{INVITE_ID}", path=path)
            resumed = client.get(f"{path}?state=s&code=c", follow_redirects=False)
            client.cookies.set("aura_login_state", "s", path=path)
            client.cookies.set("aura_login_return", "//evil.example/x", path=path)
            tampered = client.get(f"{path}?state=s&code=c", follow_redirects=False)
    finally:
        app.dependency_overrides.clear()
    assert resumed.headers["location"] == f"http://localhost:5173/invite/{INVITE_ID}"
    assert tampered.headers["location"] == "http://localhost:5173/"
