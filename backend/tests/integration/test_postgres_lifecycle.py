"""Live-PostgreSQL tests for the AURA-018 lifecycle API (skipped without test database URLs)."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from test_postgres_tenant_isolation import (  # noqa: F401
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    TenantFixture,
    tenant_database,
)

from app.api.deps import request_identity
from app.core.authentication import IdentityPrincipal
from app.core.config import Settings, get_settings
from app.core.database import get_database_session
from app.core.tenancy import tenant_transaction
from app.main import app

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL tenant-isolation test URLs are not configured",
)

ISSUER = "https://identity.example.test/realms/aura"
PRODUCT_LIMIT = 2
WORKSPACE_LIMIT = 3
MEMBER_LIMIT = 3


def identity(name: str, *, verified: bool = True, email: str | None = None) -> IdentityPrincipal:
    return IdentityPrincipal(
        subject=name,
        issuer=ISSUER,
        audience="aura-api",
        email=email or f"{name}@example.test",
        email_verified=verified,
        display_name=name,
    )


def key() -> dict[str, str]:
    return {"Idempotency-Key": str(uuid4())}


@dataclass(frozen=True)
class Env:
    engine: AsyncEngine
    settings: Settings


@pytest_asyncio.fixture
async def env(tenant_database: TenantFixture) -> Env:  # noqa: F811
    assert ADMIN_DATABASE_URL is not None
    admin = create_async_engine(ADMIN_DATABASE_URL)
    async with admin.begin() as connection:
        await connection.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('workspaces.count', 'workspace', 'Workspaces'), "
                "('members.count', 'member', 'Members') ON CONFLICT DO NOTHING"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements "
                "(plan_version_id, entitlement_key, enabled, limit_mode, limit_value) "
                "SELECT pv.id, v.key, true, 'finite', v.limit_value "
                "FROM plan_versions pv, (VALUES ('workspaces.count', CAST(:workspaces AS bigint)), "
                "('members.count', :members)) AS v(key, limit_value) "
                "ON CONFLICT DO NOTHING"
            ),
            {"workspaces": WORKSPACE_LIMIT, "members": MEMBER_LIMIT},
        )
    await admin.dispose()
    settings = Settings(_env_file=None, public_registration_enabled=True, default_plan_code="test")
    return Env(tenant_database.engine, settings)


@asynccontextmanager
async def api(
    env: Env, caller: IdentityPrincipal, settings: Settings | None = None
) -> AsyncIterator[httpx.AsyncClient]:
    async def session_dependency() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(env.engine, expire_on_commit=False) as session:
            yield session

    app.dependency_overrides[request_identity] = lambda: caller
    app.dependency_overrides[get_database_session] = session_dependency
    app.dependency_overrides[get_settings] = lambda: settings or env.settings
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test/api/v1") as client:
            yield client
    finally:
        app.dependency_overrides.clear()


async def call(
    env: Env, caller: IdentityPrincipal, method: str, url: str, **kwargs: Any
) -> httpx.Response:
    async with api(env, caller) as client:
        return await client.request(method, url, **kwargs)


async def onboard(env: Env, name: str, slug: str) -> dict[str, Any]:
    response = await call(
        env,
        identity(name),
        "POST",
        "/organizations",
        headers=key(),
        json={"name": slug.title(), "slug": slug, "workspace_name": "Main"},
    )
    assert response.status_code == 201, response.text
    return response.json()


def code(response: httpx.Response) -> str:
    return response.json()["detail"]["code"]


@pytest.mark.asyncio
async def test_onboarding_is_gated_idempotent_and_assigns_the_default_plan(env: Env) -> None:
    headers = key()
    body = {"name": "Acme", "slug": "acme", "workspace_name": "Main"}
    owner = identity("owner-a")
    first = await call(env, owner, "POST", "/organizations", headers=headers, json=body)
    replay = await call(env, owner, "POST", "/organizations", headers=headers, json=body)
    assert first.status_code == 201 and replay.status_code == 200
    assert first.json() == replay.json()
    assert first.json()["membership_role"] == "owner"
    conflict = await call(
        env, owner, "POST", "/organizations", headers=headers, json={**body, "name": "Other"}
    )
    assert conflict.status_code == 409 and code(conflict) == "idempotency_conflict"

    taken = await call(env, identity("owner-b"), "POST", "/organizations", headers=key(), json=body)
    assert taken.status_code == 409 and code(taken) == "slug_taken"

    closed = Settings(_env_file=None, default_plan_code="test")
    async with api(env, identity("nobody"), closed) as client:
        denied = await client.post(
            "/organizations", headers=key(), json={**body, "slug": "closed-org"}
        )
    assert denied.status_code == 403 and code(denied) == "registration_disabled"

    bootstrap = Settings(_env_file=None, bootstrap_allowed=True, default_plan_code="test")
    async with api(env, identity("first-owner"), bootstrap) as client:
        allowed = await client.post(
            "/organizations", headers=key(), json={**body, "slug": "bootstrapped"}
        )
        assert allowed.status_code == 201
    async with api(env, owner, bootstrap) as client:  # already a member: bootstrap is one-time
        again = await client.post("/organizations", headers=key(), json={**body, "slug": "second"})
    assert again.status_code == 403 and code(again) == "registration_disabled"

    missing_plan = Settings(
        _env_file=None, public_registration_enabled=True, default_plan_code="missing"
    )
    async with api(env, identity("owner-c"), missing_plan) as client:
        unavailable = await client.post(
            "/organizations", headers=key(), json={**body, "slug": "no-plan"}
        )
    assert unavailable.status_code == 409 and code(unavailable) == "default_plan_unavailable"


@pytest.mark.asyncio
async def test_workspace_lifecycle_quota_versions_and_cross_tenant_denial(env: Env) -> None:
    org_a = await onboard(env, "owner-a", "org-a")
    org_b = await onboard(env, "owner-b", "org-b")
    owner_a, owner_b = identity("owner-a"), identity("owner-b")
    tenant_a, tenant_b = org_a["tenant_id"], org_b["tenant_id"]

    headers = key()
    created = await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/workspaces",
        headers=headers,
        json={"name": "Second", "slug": "second"},
    )
    replay = await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/workspaces",
        headers=headers,
        json={"name": "Second", "slug": "second"},
    )
    assert created.status_code == 201 and replay.status_code == 200
    workspace = created.json()
    assert replay.json()["id"] == workspace["id"] and workspace["version"] == 1

    third = await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/workspaces",
        headers=key(),
        json={"name": "Third", "slug": "third"},
    )
    exhausted = await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/workspaces",
        headers=key(),
        json={"name": "Fourth", "slug": "fourth"},
    )
    assert third.status_code == 201
    assert exhausted.status_code == 403 and code(exhausted) == "quota_exceeded"

    url = f"/tenants/{tenant_a}/workspaces/{workspace['id']}"
    renamed = await call(env, owner_a, "PATCH", url, json={"name": "Renamed", "version": 1})
    stale = await call(env, owner_a, "PATCH", url, json={"name": "Stale", "version": 1})
    assert renamed.json()["name"] == "Renamed" and renamed.json()["version"] == 2
    assert stale.status_code == 409 and code(stale) == "version_conflict"
    archived = await call(env, owner_a, "POST", f"{url}/archive", json={"version": 2})
    assert archived.json()["status"] == "archived"
    again = await call(env, owner_a, "POST", f"{url}/archive", json={"version": 3})
    assert again.status_code == 409 and code(again) == "invalid_state"
    restored = await call(env, owner_a, "POST", f"{url}/restore", json={"version": 3})
    assert restored.json()["status"] == "active"
    listing = await call(env, owner_a, "GET", f"/tenants/{tenant_a}/workspaces")
    assert len(listing.json()) == 3

    # Cross-tenant: tenant B's owner is denied every tenant A workspace route, and a tenant A
    # workspace id under tenant B's own path is indistinguishable from a missing record.
    for method, path, body in (
        ("GET", f"/tenants/{tenant_a}/workspaces", None),
        ("POST", f"/tenants/{tenant_a}/workspaces", {"name": "X", "slug": "xx"}),
        ("PATCH", url, {"name": "X", "version": 3}),
        ("POST", f"{url}/archive", {"version": 3}),
        ("POST", f"{url}/restore", {"version": 3}),
    ):
        response = await call(
            env, owner_b, method, path, headers=key() if method == "POST" else {}, json=body
        )
        assert response.status_code == 403, (method, path)
    missing = await call(
        env,
        owner_b,
        "PATCH",
        f"/tenants/{tenant_b}/workspaces/{workspace['id']}",
        json={"name": "X", "version": 1},
    )
    assert missing.status_code == 404 and code(missing) == "not_found"


@pytest.mark.asyncio
async def test_invitation_token_is_bound_to_the_verified_invited_email(env: Env) -> None:
    org = await onboard(env, "owner-a", "org-a")
    tenant, workspace = org["tenant_id"], org["workspace_id"]
    invited = await call(
        env,
        identity("owner-a"),
        "POST",
        f"/tenants/{tenant}/invitations",
        headers=key(),
        json={"email": "target@example.test", "role": "admin", "workspace_id": workspace},
    )
    token = {"token": invited.json()["accept_token"]}
    # A different (even verified) identity holding a leaked token is refused opaquely.
    thief = await call(env, identity("thief"), "POST", "/invitations/accept", json=token)
    assert thief.status_code == 410 and code(thief) == "invitation_invalid"
    # The invited address is not enough while the IdP has not verified it.
    unverified = await call(
        env, identity("target", verified=False), "POST", "/invitations/accept", json=token
    )
    assert unverified.status_code == 403 and code(unverified) == "email_verification_required"
    # The refused attempts did not consume the invitation.
    accepted = await call(env, identity("target"), "POST", "/invitations/accept", json=token)
    assert accepted.status_code == 200 and accepted.json()["role"] == "admin"


@pytest.mark.asyncio
async def test_invitations_membership_and_last_owner_protection(env: Env) -> None:
    org_a = await onboard(env, "owner-a", "org-a")
    org_b = await onboard(env, "owner-b", "org-b")
    owner_a, owner_b = identity("owner-a"), identity("owner-b")
    tenant_a, workspace_a = org_a["tenant_id"], org_a["workspace_id"]

    headers = key()
    body = {"email": "Guest@Example.test", "role": "operator", "workspace_id": workspace_a}
    invited = await call(
        env, owner_a, "POST", f"/tenants/{tenant_a}/invitations", headers=headers, json=body
    )
    replay = await call(
        env, owner_a, "POST", f"/tenants/{tenant_a}/invitations", headers=headers, json=body
    )
    assert invited.status_code == 201 and invited.json()["accept_token"]
    assert replay.status_code == 200 and replay.json()["accept_token"] is None
    duplicate = await call(
        env, owner_a, "POST", f"/tenants/{tenant_a}/invitations", headers=key(), json=body
    )
    assert duplicate.status_code == 409 and code(duplicate) == "invitation_exists"

    async with api(env, owner_a) as client:
        pending = (await client.get(f"/tenants/{tenant_a}/invitations")).json()
    assert len(pending) == 1 and "accept_token" not in pending[0] and "token" not in str(pending)
    async with AsyncSession(env.engine) as session:
        async with tenant_transaction(session, UUID(tenant_a)):
            stored = (
                await session.execute(text("SELECT token_hash FROM invitations"))
            ).scalar_one()
    assert stored != invited.json()["accept_token"] and len(stored) == 64

    # Cross-tenant: another tenant's owner cannot list, create or revoke here.
    invitation_id = invited.json()["invitation_id"]
    assert (await call(env, owner_b, "GET", f"/tenants/{tenant_a}/invitations")).status_code == 403
    assert (
        await call(env, owner_b, "DELETE", f"/tenants/{tenant_a}/invitations/{invitation_id}")
    ).status_code == 403
    assert (await call(env, owner_b, "GET", f"/tenants/{tenant_a}/members")).status_code == 403
    guest = identity("guest")
    wrong_tenant = await call(env, guest, "POST", "/invitations/accept", json={"token": "x" * 40})
    assert wrong_tenant.status_code == 410 and code(wrong_tenant) == "invitation_invalid"

    accepted = await call(
        env, guest, "POST", "/invitations/accept", json={"token": invited.json()["accept_token"]}
    )
    assert accepted.status_code == 200 and accepted.json()["role"] == "operator"
    reuse = await call(
        env, guest, "POST", "/invitations/accept", json={"token": invited.json()["accept_token"]}
    )
    assert reuse.status_code == 410 and code(reuse) == "invitation_invalid"

    members = (await call(env, owner_a, "GET", f"/tenants/{tenant_a}/members")).json()
    assert {m["display_name"] for m in members} == {"owner-a", "guest"}
    owner_member = next(m for m in members if m["display_name"] == "owner-a")
    guest_member = next(m for m in members if m["display_name"] == "guest")
    assert (
        await call(env, guest, "GET", f"/tenants/{tenant_a}/members")
    ).status_code == 403  # operators lack membership:manage

    base = f"/tenants/{tenant_a}/members"
    last = await call(
        env,
        owner_a,
        "PATCH",
        f"{base}/{owner_member['membership_id']}",
        json={"role": "admin", "version": owner_member["version"]},
    )
    assert last.status_code == 409 and code(last) == "last_owner"
    removal = await call(env, owner_a, "DELETE", f"{base}/{owner_member['membership_id']}")
    assert removal.status_code == 409 and code(removal) == "last_owner"

    promoted = await call(
        env,
        owner_a,
        "PATCH",
        f"{base}/{guest_member['membership_id']}",
        json={"role": "owner", "version": guest_member["version"]},
    )
    assert promoted.status_code == 200 and promoted.json()["role"] == "owner"
    stale = await call(
        env,
        owner_a,
        "PATCH",
        f"{base}/{guest_member['membership_id']}",
        json={"role": "viewer", "version": guest_member["version"]},
    )
    assert stale.status_code == 409 and code(stale) == "version_conflict"
    demoted = await call(
        env,
        owner_a,
        "PATCH",
        f"{base}/{owner_member['membership_id']}",
        json={"role": "admin", "version": owner_member["version"]},
    )
    assert demoted.status_code == 200
    removed = await call(env, guest, "DELETE", f"{base}/{owner_member['membership_id']}")
    assert removed.status_code == 204
    # Another tenant's membership id is unknown under this tenant's path.
    assert (
        await call(env, owner_b, "DELETE", f"/tenants/{org_b['tenant_id']}/members/{uuid4()}")
    ).status_code == 404

    # Revoked invitations are unusable.
    second = await call(
        env,
        guest,
        "POST",
        f"/tenants/{tenant_a}/invitations",
        headers=key(),
        json={"email": "late@example.test", "role": "viewer", "workspace_id": workspace_a},
    )
    assert second.status_code == 201
    revoked = await call(
        env, guest, "DELETE", f"/tenants/{tenant_a}/invitations/{second.json()['invitation_id']}"
    )
    assert revoked.status_code == 204
    late = await call(
        env,
        identity("late"),
        "POST",
        "/invitations/accept",
        json={"token": second.json()["accept_token"]},
    )
    assert late.status_code == 410


@pytest.mark.asyncio
async def test_product_lifecycle_profile_pagination_and_cross_tenant_denial(env: Env) -> None:
    org_a = await onboard(env, "owner-a", "org-a")
    org_b = await onboard(env, "owner-b", "org-b")
    owner_a, owner_b = identity("owner-a"), identity("owner-b")
    base = f"/tenants/{org_a['tenant_id']}/workspaces/{org_a['workspace_id']}/products"

    async def create(slug: str) -> httpx.Response:
        return await call(
            env, owner_a, "POST", base, headers=key(), json={"slug": slug, "name": slug.title()}
        )

    first, second = await create("alpha"), await create("beta")
    assert first.status_code == 201 and second.status_code == 201
    assert (await create("gamma")).status_code == 403  # products.count limit is 2
    product = first.json()
    url = f"{base}/{product['id']}"

    page = (await call(env, owner_a, "GET", f"{base}?limit=1")).json()
    assert len(page["items"]) == 1 and page["next_cursor"]
    assert "idempotent_replay" not in page["items"][0]
    rest = (await call(env, owner_a, "GET", f"{base}?limit=1&cursor={page['next_cursor']}")).json()
    assert len(rest["items"]) == 1 and rest["next_cursor"] is None
    assert rest["items"][0]["id"] != page["items"][0]["id"]
    bad = await call(env, owner_a, "GET", f"{base}?cursor=garbage")
    assert bad.status_code == 422 and code(bad) == "invalid_cursor"

    detail = (await call(env, owner_a, "GET", url)).json()
    assert detail["profile"] is None
    updated = await call(env, owner_a, "PATCH", url, json={"name": "Alpha 2", "version": 1})
    assert updated.json()["version"] == 2
    stale = await call(env, owner_a, "PATCH", url, json={"name": "Nope", "version": 1})
    assert stale.status_code == 409 and code(stale) == "version_conflict"

    profile = {
        "website_url": "https://alpha.example.test",
        "value_proposition": "Faster launches",
        "target_audiences": ["founders", "marketers"],
        "tone": "confident",
        "languages": ["en", "pt-BR"],
        "version": 0,
    }
    saved = await call(env, owner_a, "PUT", f"{url}/profile", json=profile)
    assert saved.status_code == 200 and saved.json()["version"] == 1
    assert saved.json()["target_audiences"] == ["founders", "marketers"]
    conflict = await call(env, owner_a, "PUT", f"{url}/profile", json=profile)
    assert conflict.status_code == 409 and code(conflict) == "version_conflict"
    detail = (await call(env, owner_a, "GET", url)).json()
    assert detail["profile"]["languages"] == ["en", "pt-BR"]

    archived = await call(env, owner_a, "POST", f"{url}/archive", json={"version": 2})
    assert archived.json()["status"] == "archived"
    active = (await call(env, owner_a, "GET", f"{base}?status=active")).json()["items"]
    gone = (await call(env, owner_a, "GET", f"{base}?status=archived")).json()["items"]
    everything = (await call(env, owner_a, "GET", f"{base}?status=all")).json()["items"]
    assert (len(active), len(gone), len(everything)) == (1, 1, 2)
    frozen = await call(env, owner_a, "PUT", f"{url}/profile", json={**profile, "version": 1})
    assert frozen.status_code == 409 and code(frozen) == "product_archived"
    restored = await call(env, owner_a, "POST", f"{url}/restore", json={"version": 3})
    assert restored.json()["status"] == "active"

    # Cross-tenant: tenant B's owner is denied A's product routes; A's product id under B's own
    # scope is simply not found.
    for method, path, body in (
        ("GET", base, None),
        ("GET", url, None),
        ("PATCH", url, {"name": "X", "version": 4}),
        ("POST", f"{url}/archive", {"version": 4}),
        ("POST", f"{url}/restore", {"version": 4}),
        ("PUT", f"{url}/profile", {**profile, "version": 1}),
    ):
        response = await call(env, owner_b, method, path, json=body)
        assert response.status_code == 403, (method, path)
    own = f"/tenants/{org_b['tenant_id']}/workspaces/{org_b['workspace_id']}/products"
    for method, suffix, body in (
        ("GET", "", None),
        ("PATCH", "", {"name": "X", "version": 1}),
        ("POST", "/archive", {"version": 1}),
        ("PUT", "/profile", {**profile, "version": 0}),
    ):
        response = await call(env, owner_b, method, f"{own}/{product['id']}{suffix}", json=body)
        assert response.status_code == 404, (method, suffix)


@pytest.mark.asyncio
async def test_export_is_owner_only_tenant_scoped_and_secret_free(env: Env) -> None:
    org_a = await onboard(env, "owner-a", "org-a")
    org_b = await onboard(env, "owner-b", "org-b")
    owner_a, owner_b = identity("owner-a"), identity("owner-b")
    tenant_a = org_a["tenant_id"]
    invite = await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/invitations",
        headers=key(),
        json={
            "email": "admin@example.test",
            "role": "admin",
            "workspace_id": org_a["workspace_id"],
        },
    )
    await call(
        env,
        identity("admin"),
        "POST",
        "/invitations/accept",
        json={"token": invite.json()["accept_token"]},
    )
    await call(
        env,
        owner_a,
        "POST",
        f"/tenants/{tenant_a}/workspaces/{org_a['workspace_id']}/products",
        headers=key(),
        json={"slug": "alpha", "name": "Alpha"},
    )

    exported = await call(env, owner_a, "GET", f"/tenants/{tenant_a}/export")
    assert exported.status_code == 200
    bundle = exported.json()
    assert bundle["organization"]["id"] == tenant_a
    assert [p["slug"] for p in bundle["products"]] == ["alpha"]
    assert {m["display_name"] for m in bundle["members"]} == {"owner-a", "admin"}
    assert {a["action"] for a in bundle["audit_events"]} >= {
        "organization.created",
        "product.created",
        "invitation.accepted",
    }
    serialized = exported.text
    assert invite.json()["accept_token"] not in serialized and "token_hash" not in serialized
    assert org_b["tenant_id"] not in serialized

    assert (
        await call(env, identity("admin"), "GET", f"/tenants/{tenant_a}/export")
    ).status_code == 403
    assert (await call(env, owner_b, "GET", f"/tenants/{tenant_a}/export")).status_code == 403


@pytest.mark.asyncio
async def test_lifecycle_tables_enforce_row_level_security(env: Env) -> None:
    org_a = await onboard(env, "owner-a", "org-a")
    org_b = await onboard(env, "owner-b", "org-b")
    await call(
        env,
        identity("owner-a"),
        "POST",
        f"/tenants/{org_a['tenant_id']}/invitations",
        headers=key(),
        json={"email": "x@example.test", "role": "viewer", "workspace_id": org_a["workspace_id"]},
    )
    async with AsyncSession(env.engine) as session:
        async with tenant_transaction(session, UUID(org_b["tenant_id"])):
            for table in ("invitations", "product_profiles", "audit_events"):
                visible = (
                    await session.execute(
                        text(f"SELECT count(*) FROM {table} WHERE tenant_id = :tenant"),  # noqa: S608
                        {"tenant": UUID(org_a["tenant_id"])},
                    )
                ).scalar_one()
                assert visible == 0, table
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, UUID(org_b["tenant_id"])):
                await session.execute(
                    text(
                        "INSERT INTO invitations (id, tenant_id, workspace_id, email_normalized, "
                        "role, token_hash, expires_at, invited_by_user_id, idempotency_key) "
                        "VALUES (:id, :tenant, :workspace, 'e@example.test', 'viewer', "
                        ":hash, now(), :user, 'k')"
                    ),
                    {
                        "id": uuid4(),
                        "tenant": UUID(org_a["tenant_id"]),
                        "workspace": UUID(org_a["workspace_id"]),
                        "hash": "0" * 64,
                        "user": uuid4(),
                    },
                )
