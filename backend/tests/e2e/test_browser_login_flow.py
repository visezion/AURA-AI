"""Real-browser proof of OIDC login, session use and logout against live services.

Runs only in the `e2e-identity` CI job (PostgreSQL, Valkey, Keycloak and uvicorn running).
Without AURA_E2E_API_URL, or without Playwright installed, the module is skipped.
"""

import asyncio
import json
import os
import re
from collections.abc import Iterator
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

playwright_sync = pytest.importorskip("playwright.sync_api")

API_URL = os.getenv("AURA_E2E_API_URL")
pytestmark = [
    pytest.mark.e2e,
    pytest.mark.skipif(not API_URL, reason="AURA_E2E_API_URL is not configured"),
]

ADMIN_DATABASE_URL = os.getenv("AURA_E2E_ADMIN_DATABASE_URL", "")
USERNAME = os.getenv("AURA_E2E_USERNAME", "e2e-owner")
PASSWORD = os.getenv("AURA_E2E_PASSWORD", "")
ORIGIN = os.getenv("AURA_E2E_ORIGIN", "http://127.0.0.1:5173")
SEED_FILE = Path(os.getenv("AURA_E2E_SEED_FILE", "e2e-seed.json"))
ARTIFACT_DIR = Path(os.getenv("AURA_E2E_ARTIFACT_DIR", "e2e-artifacts"))
BASE = f"{(API_URL or '').rstrip('/')}/api/v1"


def _query(statement: str, **params: object) -> list:
    async def run() -> list:
        engine = create_async_engine(ADMIN_DATABASE_URL)
        try:
            async with engine.begin() as connection:
                result = await connection.execute(text(statement), params)
                return list(result.all()) if result.returns_rows else []
        finally:
            await engine.dispose()

    return asyncio.run(run())


@pytest.fixture(scope="module")
def seed() -> dict[str, str]:
    return json.loads(SEED_FILE.read_text(encoding="utf-8"))


@pytest.fixture
def browser_session() -> Iterator[tuple[object, object]]:
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    with playwright_sync.sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context()
        context.tracing.start(screenshots=True, snapshots=True)
        failed = True
        try:
            yield playwright, context
            failed = False
        finally:
            trace = ARTIFACT_DIR / "trace.zip"
            context.tracing.stop(path=str(trace) if failed else None)
            for page in context.pages:
                if failed:
                    page.screenshot(path=str(ARTIFACT_DIR / "last-page.png"))
            browser.close()


def _login(context: object) -> None:
    page = context.new_page()  # type: ignore[attr-defined]
    page.goto(f"{BASE}/browser-session/login")
    # Keycloak's hosted login form; the credentials are the disposable CI realm user.
    page.wait_for_selector("#username", timeout=30_000)
    page.fill("#username", USERNAME)
    page.fill("#password", PASSWORD)
    page.click("#kc-login")
    # The callback redirects to the configured post-login URL (the /me endpoint in CI).
    page.wait_for_url(re.compile(r".*/api/v1/browser-session/me$"), timeout=30_000)


def test_browser_login_session_product_and_logout(
    browser_session: tuple[object, object], seed: dict[str, str]
) -> None:
    assert PASSWORD, "AURA_E2E_PASSWORD must be set for the e2e job"
    playwright, context = browser_session
    api = context.request  # type: ignore[attr-defined]

    _login(context)

    # Session cookie flags: HTTP-only, SameSite=Lax; Secure only when the profile enables it.
    cookies = {cookie["name"]: cookie for cookie in context.cookies()}  # type: ignore[attr-defined]
    session_cookie = cookies["aura_session"]
    assert session_cookie["httpOnly"] is True
    assert session_cookie["sameSite"] == "Lax"
    assert "aura_login_state" not in cookies, "login-state cookie must be cleared after callback"

    me = api.get(f"{BASE}/browser-session/me")
    assert me.status == 200
    assert me.headers["cache-control"] == "no-store"
    body = me.json()
    csrf = body["csrf_token"]
    identity = body["identity"]
    assert identity["issuer"].endswith("/realms/aura-test") and csrf
    assert "access_token" not in json.dumps(body) and "refresh_token" not in json.dumps(body)

    # First login provisioned the platform user and recorded a token-free security event.
    users = _query(
        "SELECT id FROM platform_users WHERE identity_issuer = :iss AND identity_subject = :sub",
        iss=identity["issuer"],
        sub=identity["subject"],
    )
    assert len(users) == 1
    user_id: UUID = users[0][0]
    events = _query(
        "SELECT event_type, issuer, subject_hash FROM security_events WHERE user_id = :id",
        id=user_id,
    )
    assert [event[0] for event in events] == ["sign_in_succeeded"]
    assert identity["subject"] not in str(events)

    # Authorization remains explicit: no membership yet means no workspaces and no writes.
    assert api.get(f"{BASE}/catalog/workspaces").json() == []
    _query(
        "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
        "VALUES (:id, :tenant, :workspace, :user, 'active', 'owner')",
        id=uuid4(),
        tenant=UUID(seed["tenant_id"]),
        workspace=UUID(seed["workspace_id"]),
        user=user_id,
    )

    workspaces = api.get(f"{BASE}/catalog/workspaces").json()
    assert [(w["tenant_id"], w["workspace_id"]) for w in workspaces] == [
        (seed["tenant_id"], seed["workspace_id"])
    ]

    products_url = f"{BASE}/tenants/{seed['tenant_id']}/workspaces/{seed['workspace_id']}/products"
    payload = {"slug": "e2e-product", "name": "E2E Product"}
    key = f"e2e-{uuid4()}"

    # CSRF, Origin and Idempotency-Key are each required for a session-authenticated write.
    no_csrf = api.post(
        products_url, data=payload, headers={"Origin": ORIGIN, "Idempotency-Key": key}
    )
    assert no_csrf.status == 403
    bad_origin = api.post(
        products_url,
        data=payload,
        headers={"Origin": "https://evil.example", "X-CSRF-Token": csrf, "Idempotency-Key": key},
    )
    assert bad_origin.status == 403

    headers = {"Origin": ORIGIN, "X-CSRF-Token": csrf, "Idempotency-Key": key}
    created = api.post(products_url, data=payload, headers=headers)
    assert created.status == 201, created.text()
    assert created.json()["slug"] == "e2e-product"
    replay = api.post(products_url, data=payload, headers=headers)
    assert replay.status == 200 and replay.json()["idempotent_replay"] is True

    listed = api.get(
        f"{BASE}/catalog/tenants/{seed['tenant_id']}/workspaces/{seed['workspace_id']}/products"
    )
    assert listed.status == 200
    assert [product["slug"] for product in listed.json()] == ["e2e-product"]

    # Logout revokes server-side: a replayed copy of the old cookie must stop working.
    stolen_cookie = session_cookie["value"]
    assert api.post(f"{BASE}/browser-session/logout").status == 403  # Origin required
    assert api.post(f"{BASE}/browser-session/logout", headers={"Origin": ORIGIN}).status == 204
    assert api.get(f"{BASE}/browser-session/me").status == 401
    replayer = playwright.request.new_context(  # type: ignore[attr-defined]
        extra_http_headers={"Cookie": f"aura_session={stolen_cookie}"}
    )
    assert replayer.get(f"{BASE}/browser-session/me").status == 401
    replayer.dispose()

    types = [
        row[0]
        for row in _query(
            "SELECT event_type FROM security_events WHERE user_id = :id ORDER BY occurred_at",
            id=user_id,
        )
    ]
    assert types == ["sign_in_succeeded", "sign_out"]
