import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from starlette.requests import Request

from app.api.deps import request_identity
from app.api.routes.products import ProductUpdate, ProfileUpdate
from app.cli import COMMUNITY_ENTITLEMENTS
from app.core.authorization import ROLE_PERMISSIONS, Permission
from app.core.browser_session import BrowserSessionService, _digest
from app.core.config import Settings
from app.core.lifecycle import LifecycleError, hash_token, slugify
from app.core.product_lifecycle import decode_cursor, encode_cursor
from app.main import app
from app.models import MembershipRole

MIGRATION = Path(__file__).parents[1] / "alembic" / "versions" / "20261224_0008_lifecycle.py"


class FakeCache:
    def __init__(self) -> None:
        self.items: dict[str, str] = {}

    async def get(self, key: str) -> str | None:
        return self.items.get(key)

    async def set(self, key: str, value: str, **_: object) -> bool:
        self.items[key] = value
        return True


def _service() -> tuple[BrowserSessionService, FakeCache]:
    cache = FakeCache()
    settings = Settings(_env_file=None)
    cache.items[f"browser-session:{_digest('sid')}"] = (
        '{"identity":{"subject":"op","issuer":"https://id.example.test","audience":"aura-api"},'
        f'"csrf_token":"expected","created_at":{time.time()},"last_seen":{time.time()}}}'
    )
    return BrowserSessionService(settings, cache, object()), cache  # type: ignore[arg-type]


async def _status(method: str, origin: str | None, csrf: str | None) -> int:
    service, _ = _service()
    headers = [(b"cookie", b"aura_session=sid")]
    if origin:
        headers.append((b"origin", origin.encode()))
    if csrf:
        headers.append((b"x-csrf-token", csrf.encode()))
    request = Request({"type": "http", "method": method, "path": "/", "headers": headers})
    try:
        await request_identity(request, service)
    except HTTPException as exc:
        return exc.status_code
    return 200


@pytest.mark.asyncio
async def test_safe_reads_need_no_csrf_but_mutations_do() -> None:
    assert await _status("GET", None, None) == 200
    for method in ("POST", "PATCH", "PUT", "DELETE"):
        assert await _status(method, None, "expected") == 403
        assert await _status(method, "http://localhost:5173", None) == 403
        assert await _status(method, "http://localhost:5173", "expected") == 200


def test_new_routes_require_authentication() -> None:
    tenant_id, other_id = uuid4(), uuid4()
    calls = [
        ("post", "/api/v1/organizations", {"name": "A", "slug": "acme", "workspace_name": "W"}),
        ("get", f"/api/v1/tenants/{tenant_id}/workspaces", None),
        ("post", f"/api/v1/tenants/{tenant_id}/workspaces", {"name": "A", "slug": "ab"}),
        ("get", f"/api/v1/tenants/{tenant_id}/members", None),
        ("delete", f"/api/v1/tenants/{tenant_id}/members/{other_id}", None),
        ("get", f"/api/v1/tenants/{tenant_id}/invitations", None),
        ("post", "/api/v1/invitations/accept", {"token": "x" * 30}),
        ("get", f"/api/v1/tenants/{tenant_id}/export", None),
        ("get", f"/api/v1/tenants/{tenant_id}/workspaces/{other_id}/products", None),
        ("get", f"/api/v1/tenants/{tenant_id}/workspaces/{other_id}/products/{other_id}", None),
        ("get", "/api/v1/catalog/workspaces", None),
    ]
    with TestClient(app) as client:
        for method, url, body in calls:
            kwargs = {"headers": {"Idempotency-Key": "k1"}}
            if body is not None:
                kwargs["json"] = body
            assert getattr(client, method)(url, **kwargs).status_code == 401, url


def test_validation_rejects_bad_payloads() -> None:
    with pytest.raises(ValidationError):
        ProductUpdate(version=1)
    with pytest.raises(ValidationError):
        ProductUpdate(name=None, version=1)
    assert ProductUpdate(description=None, version=2).model_fields_set == {"description", "version"}
    with pytest.raises(ValidationError):
        ProfileUpdate(website_url="javascript:alert(1)", version=0)
    with pytest.raises(ValidationError):
        ProfileUpdate(languages=["en us"], version=0)
    profile = ProfileUpdate(
        website_url="https://example.test", languages=["en", "pt-BR"], version=0
    )
    assert profile.languages == ["en", "pt-BR"]


def test_helpers_are_deterministic_and_safe() -> None:
    assert slugify("My  Team!") == "my-team"
    assert slugify("!") == "main"
    assert len(hash_token("secret")) == 64
    assert hash_token("secret") == hash_token("secret")
    now, product_id = datetime.now(UTC), uuid4()
    assert decode_cursor(encode_cursor(now, product_id)) == (now, product_id)
    with pytest.raises(LifecycleError) as raised:
        decode_cursor("not-a-cursor")
    assert raised.value.status_code == 422


def test_export_is_owner_only_and_admins_manage_workspaces() -> None:
    assert Permission.TENANT_EXPORT in ROLE_PERMISSIONS[MembershipRole.OWNER]
    assert Permission.TENANT_EXPORT not in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.WORKSPACE_MANAGE in ROLE_PERMISSIONS[MembershipRole.ADMIN]
    assert Permission.WORKSPACE_MANAGE not in ROLE_PERMISSIONS[MembershipRole.OPERATOR]


def test_community_plan_covers_the_metered_units() -> None:
    assert {
        "products.count",
        "workspaces.count",
        "members.count",
        "ai.requests.monthly",
        "storage.bytes",
        "publications.monthly",
    } <= set(COMMUNITY_ENTITLEMENTS)
    assert all(limit > 0 for _, _, limit in COMMUNITY_ENTITLEMENTS.values())


def test_lifecycle_migration_forces_rls_and_chains_from_0007() -> None:
    source = MIGRATION.read_text(encoding="utf-8")

    assert 'down_revision: str | None = "20261224_0007"' in source
    assert 'revision: str = "20261224_0008"' in source
    assert '_enable_rls("invitations")' in source
    assert '_enable_rls("product_profiles")' in source
    assert "FORCE ROW LEVEL SECURITY" in source
    assert "token_hash" in source and "accept_token" not in source
    assert "SECURITY DEFINER" in source
