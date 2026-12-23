# ruff: noqa: S105, S106, S608, E501
"""Live-PostgreSQL tests for billing, subscription lifecycle and platform administration.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
Covers cross-tenant denial and non-admin denial for every route family.
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.api.deps import request_identity
from app.billing.processor import apply_event
from app.billing.provider import hmac_sha256_hex
from app.billing.service import receive_webhook
from app.billing.stripe import StripeProvider
from app.billing.sweeper import expire_grace
from app.core.authentication import IdentityPrincipal
from app.core.config import DeploymentModel, Settings, get_settings
from app.core.database import get_database_session
from app.core.entitlements import EntitlementDeniedError, reserve_quota
from app.core.tenancy import tenant_transaction
from app.main import app

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL billing/admin test URLs are not configured",
)
WEBHOOK_SECRET = "whsec_integration"
ISSUER = "https://identity.example.test/realms/aura"


@dataclass
class Env:
    engine: AsyncEngine
    admin: AsyncEngine
    tenant_a: UUID
    tenant_b: UUID
    workspace_a: UUID
    workspace_b: UUID
    plan_code: str
    free_code: str
    users: dict[str, UUID]
    identities: dict[str, IdentityPrincipal]
    current: dict[str, IdentityPrincipal]

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)

    def settings(self, **overrides) -> Settings:
        values = {
            "billing_enabled": True,
            "deployment_model": DeploymentModel.CLOUD_SAAS,
            "stripe_secret_key": "sk_test",
            "stripe_webhook_secret": WEBHOOK_SECRET,
            "platform_admin_enabled": True,
            "billing_return_url": "https://app.example.test/billing",
            "default_plan_code": self.free_code,
        }
        return Settings(**{**values, **overrides})


async def _exec(admin: AsyncEngine, sql: str, params: dict | None = None) -> None:
    async with admin.begin() as connection:
        await connection.execute(text(sql), params or {})


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=Path(__file__).parents[2],
        env=environment,
    )
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")
    admin = create_async_engine(ADMIN_DATABASE_URL)
    suffix = uuid4().hex[:8]
    tenant_a, tenant_b, workspace_a, workspace_b = uuid4(), uuid4(), uuid4(), uuid4()
    names = ("owner_a", "viewer_a", "owner_b", "super", "support", "readonly")
    users = {name: uuid4() for name in names}
    identities = {
        name: IdentityPrincipal(subject=f"{name}-{suffix}", issuer=ISSUER, audience="aura-api")
        for name in names
    }
    plan_code, free_code = f"paid-{suffix}", f"free-{suffix}"
    paid_version, free_version = uuid4(), uuid4()
    async with admin.begin() as c:
        await c.execute(
            text(
                """
                DO $$ BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aura_test_app') THEN
                        CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' NOSUPERUSER
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
                    END IF;
                END $$
                """
            )
        )
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        for name, user in users.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, :n)"
                ),
                {
                    "id": user,
                    "i": ISSUER,
                    "s": identities[name].subject,
                    "e": f"{name}-{suffix}@example.test",
                    "n": name,
                },
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'Bill A'), "
                "(:b, :sb, 'Bill B')"
            ),
            {"a": tenant_a, "b": tenant_b, "sa": f"ba-{suffix}", "sb": f"bb-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES (:wa, :a, 'main', 'A'),"
                " (:wb, :b, 'main', 'B')"
            ),
            {"wa": workspace_a, "wb": workspace_b, "a": tenant_a, "b": tenant_b},
        )
        for user, tenant, workspace, role in (
            (users["owner_a"], tenant_a, workspace_a, "owner"),
            (users["viewer_a"], tenant_a, workspace_a, "viewer"),
            (users["owner_b"], tenant_b, workspace_b, "owner"),
        ):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": user, "r": role},
            )
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) "
                "VALUES ('storage.bytes', 'byte', 'Stored bytes') ON CONFLICT DO NOTHING"
            )
        )
        for code, version in ((plan_code, paid_version), (free_code, free_version)):
            plan_id = uuid4()
            await c.execute(
                text("INSERT INTO plans (id, code, name) VALUES (:id, :code, :code)"),
                {"id": plan_id, "code": code},
            )
            await c.execute(
                text(
                    "INSERT INTO plan_versions (id, plan_id, version, status) "
                    "VALUES (:id, :p, 1, 'active')"
                ),
                {"id": version, "p": plan_id},
            )
            await c.execute(
                text(
                    "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                    "limit_mode, limit_value) VALUES (:v, 'storage.bytes', true, 'finite', 1000)"
                ),
                {"v": version},
            )
        await c.execute(
            text(
                "INSERT INTO billing_prices (id, plan_version_id, provider, provider_price_id) "
                "VALUES (:id, :v, 'stripe', :price)"
            ),
            {"id": uuid4(), "v": paid_version, "price": f"price_{suffix}"},
        )
        for tenant in (tenant_a, tenant_b):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '30 days')"
                ),
                {"id": uuid4(), "t": tenant, "v": free_version},
            )
        for name, role in (
            ("super", "super_admin"),
            ("support", "support"),
            ("readonly", "readonly"),
        ):
            await c.execute(
                text("INSERT INTO platform_admins (id, user_id, role) VALUES (:id, :u, :r)"),
                {"id": uuid4(), "u": users[name], "r": role},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    state = Env(
        engine, admin, tenant_a, tenant_b, workspace_a, workspace_b, plan_code, free_code,
        users, identities, {"identity": identities["owner_a"]},
    )  # fmt: skip

    async def override_session() -> AsyncIterator[AsyncSession]:
        async with state.sessions() as session:
            yield session

    app.dependency_overrides[request_identity] = lambda: state.current["identity"]
    app.dependency_overrides[get_database_session] = override_session
    app.dependency_overrides[get_settings] = lambda: state.settings()
    yield state
    app.dependency_overrides.clear()
    async with admin.begin() as c:
        await c.execute(
            text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": tenant_a, "b": tenant_b}
        )
        await c.execute(
            text("DELETE FROM platform_admins WHERE user_id = ANY(:u)"),
            {"u": list(users.values())},
        )
        await c.execute(
            text("DELETE FROM platform_audit_events WHERE actor_user_id = ANY(:u)"),
            {"u": list(users.values())},
        )
        await c.execute(
            text("DELETE FROM platform_users WHERE id = ANY(:u)"), {"u": list(users.values())}
        )
        await c.execute(text("DELETE FROM billing_prices WHERE provider_price_id LIKE 'price_%'"))
        await c.execute(
            text("DELETE FROM feature_flags WHERE tenant_id IS NULL AND key LIKE 'itest.%'")
        )
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
    await engine.dispose()
    await admin.dispose()


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def idem() -> dict[str, str]:
    return {"Idempotency-Key": uuid4().hex}


# --- non-admin denial: every admin route family --------------------------------------------


@pytest.mark.asyncio
async def test_non_admins_are_denied_on_every_admin_route_family(env: Env) -> None:
    env.current["identity"] = env.identities["owner_a"]  # a tenant owner, not a platform admin
    tenant = env.tenant_a
    async with client() as http:
        gets = [
            "/tenants", f"/tenants/{tenant}", "/users", "/feature-flags", "/emergency-stop",
            "/system/health", "/jobs/dead-letter", "/announcements", "/audit",
        ]  # fmt: skip
        for path in gets:
            response = await http.get(f"/api/v1/admin{path}")
            assert response.status_code == 403, (path, response.text)
        body = {"reason": "test reason"}
        posts = [
            ("post", f"/tenants/{tenant}/suspend", body),
            ("post", f"/tenants/{tenant}/reactivate", body),
            ("put", f"/tenants/{tenant}/plan", {**body, "plan_code": env.plan_code}),
            ("put", "/feature-flags/itest.flag", {**body, "enabled": True}),
            ("post", "/emergency-stop", body),
            ("post", "/emergency-stop/release", body),
            ("post", f"/jobs/{uuid4()}/retry", None),
            ("post", "/announcements", {"title": "t", "body": "b"}),
            ("post", f"/tenants/{tenant}/support-access", body),
        ]
        for method, path, payload in posts:
            response = await getattr(http, method)(
                f"/api/v1/admin{path}", json=payload, headers=idem()
            )
            assert response.status_code == 403, path
        # Self-escalation through the API is impossible: no endpoint writes platform_admins.
        async with env.admin.connect() as c:
            count = (await c.execute(text("SELECT count(*) FROM platform_admins"))).scalar_one()
        assert count >= 3


@pytest.mark.asyncio
async def test_admin_api_is_404_when_platform_administration_disabled(env: Env) -> None:
    app.dependency_overrides[get_settings] = lambda: env.settings(platform_admin_enabled=False)
    env.current["identity"] = env.identities["super"]
    async with client() as http:
        assert (await http.get("/api/v1/admin/tenants")).status_code == 404


@pytest.mark.asyncio
async def test_admin_role_hierarchy_and_audited_idempotent_mutations(env: Env) -> None:
    body = {"reason": "abuse report 4711"}
    async with client() as http:
        env.current["identity"] = env.identities["readonly"]
        listing = await http.get("/api/v1/admin/tenants", params={"query": "Bill"})
        assert listing.status_code == 200 and listing.json()["total"] >= 2
        assert set(listing.json()["items"][0]) == {
            "tenant_id",
            "slug",
            "name",
            "status",
            "plan_code",
            "subscription_status",
            "period_end",
            "workspace_count",
            "member_count",
            "created_at",
        }  # fmt: skip - operational metadata only, no tenant content
        denied = await http.post(
            f"/api/v1/admin/tenants/{env.tenant_a}/suspend", json=body, headers=idem()
        )
        assert denied.status_code == 403

        # A workspace suspended for another reason must survive platform suspend/reactivate.
        manual_ws = uuid4()
        async with env.admin.begin() as c:
            await c.execute(
                text(
                    "INSERT INTO workspaces (id, tenant_id, slug, name, status) "
                    "VALUES (:w, :t, 'manual-hold', 'Manual hold', 'suspended')"
                ),
                {"w": manual_ws, "t": env.tenant_a},
            )

        env.current["identity"] = env.identities["support"]
        key = idem()
        suspend = await http.post(
            f"/api/v1/admin/tenants/{env.tenant_a}/suspend", json=body, headers=key
        )
        assert suspend.json() == {"applied": True, "idempotent_replay": False}
        replay = await http.post(
            f"/api/v1/admin/tenants/{env.tenant_a}/suspend", json=body, headers=key
        )
        assert replay.json() == {"applied": False, "idempotent_replay": True}
        plan_denied = await http.put(
            f"/api/v1/admin/tenants/{env.tenant_a}/plan",
            json={**body, "plan_code": env.plan_code},
            headers=idem(),
        )
        assert plan_denied.status_code == 403  # support cannot override plans

        # a suspended tenant's owner is locked out
        env.current["identity"] = env.identities["owner_a"]
        assert (await http.get(f"/api/v1/tenants/{env.tenant_a}/billing")).status_code == 403

        env.current["identity"] = env.identities["super"]
        assert (
            await http.post(
                f"/api/v1/admin/tenants/{env.tenant_a}/reactivate", json=body, headers=idem()
            )
        ).json()["applied"]
        async with env.admin.connect() as c:
            states = {
                row[0]: (row[1], row[2])
                for row in (
                    await c.execute(
                        text(
                            "SELECT id, status::text, suspended_by FROM workspaces "
                            "WHERE tenant_id = :t"
                        ),
                        {"t": env.tenant_a},
                    )
                ).all()
            }
        assert states[env.workspace_a] == ("active", None)  # platform-suspended -> restored
        assert states[manual_ws] == ("suspended", None)  # not suspended by the platform -> kept
        override = await http.put(
            f"/api/v1/admin/tenants/{env.tenant_a}/plan",
            json={**body, "plan_code": env.plan_code},
            headers=idem(),
        )
        assert override.json()["applied"] is True
        missing = await http.put(
            f"/api/v1/admin/tenants/{env.tenant_a}/plan",
            json={**body, "plan_code": "nope"},
            headers=idem(),
        )
        assert missing.status_code == 404
        flag = await http.put(
            "/api/v1/admin/feature-flags/itest.flag",
            json={**body, "enabled": True},
            headers=idem(),
        )
        assert flag.json()["applied"] is True
        stop = await http.post(
            "/api/v1/admin/emergency-stop", json={**body, "capability": "ai"}, headers=idem()
        )
        assert stop.json()["applied"] is True
        stops = (await http.get("/api/v1/admin/emergency-stop")).json()
        assert [s["capability"] for s in stops] == ["ai"]
        assert (
            await http.post(
                "/api/v1/admin/emergency-stop/release",
                json={**body, "capability": "ai"},
                headers=idem(),
            )
        ).json()["applied"]
        health = (await http.get("/api/v1/admin/system/health")).json()
        assert health["database"] == "up" and "queue" in health
        audit = (await http.get("/api/v1/admin/audit")).json()
        actions = {event["action"] for event in audit}
        assert {"tenant.suspend", "tenant.reactivate", "tenant.plan_override"} <= actions
    async with env.admin.connect() as c:
        suspends = (
            await c.execute(
                text(
                    "SELECT count(*) FROM platform_audit_events WHERE action = 'tenant.suspend' "
                    "AND target_tenant_id = :t"
                ),
                {"t": env.tenant_a},
            )
        ).scalar_one()
        events = (
            await c.execute(
                text("SELECT count(*) FROM subscription_events WHERE tenant_id = :t"),
                {"t": env.tenant_a},
            )
        ).scalar_one()
    assert suspends == 1 and events == 1  # replay did not double-audit


@pytest.mark.asyncio
async def test_runtime_role_cannot_read_platform_tables_or_call_functions_unauthorized(
    env: Env,
) -> None:
    async with env.sessions() as session:
        async with tenant_transaction(session, env.tenant_a):
            with pytest.raises(Exception, match="permission denied"):
                await session.execute(text("SELECT * FROM platform_admins"))
    async with env.sessions() as session:
        with pytest.raises(Exception, match="platform_admin_required"):
            async with session.begin():
                await session.execute(text("SET LOCAL ROLE aura_runtime"))
                await session.execute(
                    text("SELECT * FROM admin_list_tenants(:u, NULL, NULL, NULL, 10, 0)"),
                    {"u": env.users["owner_a"]},
                )


# --- cross-tenant denial for billing and support access -------------------------------------


@pytest.mark.asyncio
async def test_billing_and_support_routes_deny_cross_tenant_and_non_owners(env: Env) -> None:
    async with client() as http:
        env.current["identity"] = env.identities["owner_b"]
        for method, path, payload in (
            ("get", f"/tenants/{env.tenant_a}/billing", None),
            ("post", f"/tenants/{env.tenant_a}/billing/checkout", {"plan_code": env.plan_code}),
            ("post", f"/tenants/{env.tenant_a}/billing/portal", None),
            ("get", f"/tenants/{env.tenant_a}/support-access", None),
            ("post", f"/tenants/{env.tenant_a}/support-access/{uuid4()}/approve", None),
        ):
            response = await http.request(
                method.upper(), f"/api/v1{path}", json=payload, headers=idem()
            )
            assert response.status_code == 403, path
        env.current["identity"] = env.identities["viewer_a"]  # same tenant, not an owner
        assert (await http.get(f"/api/v1/tenants/{env.tenant_a}/billing")).status_code == 403
        assert (await http.get(f"/api/v1/tenants/{env.tenant_a}/support-access")).status_code == 403

        env.current["identity"] = env.identities["owner_a"]
        view = await http.get(f"/api/v1/tenants/{env.tenant_a}/billing")
        assert view.status_code == 200
        assert view.json()["plan_code"] == env.free_code
        assert view.json()["entitlements"][0]["limit"] == 1000
        # billing disabled -> 404 even for the owner
        app.dependency_overrides[get_settings] = lambda: env.settings(billing_enabled=False)
        gone = await http.get(f"/api/v1/tenants/{env.tenant_a}/billing")
        assert gone.status_code == 404
        public = await http.get("/api/v1/plans")
        assert public.status_code == 200


@pytest.mark.asyncio
async def test_support_access_requires_owner_approval_and_is_tenant_scoped(env: Env) -> None:
    async with client() as http:
        env.current["identity"] = env.identities["support"]
        request = await http.post(
            f"/api/v1/admin/tenants/{env.tenant_a}/support-access",
            json={"reason": "debug import failure", "duration_minutes": 30},
            headers=idem(),
        )
        assert request.status_code == 201
        grant = request.json()
        assert grant["status"] == "pending" and grant["effective"] is False
        env.current["identity"] = env.identities["owner_b"]
        cross = await http.post(
            f"/api/v1/tenants/{env.tenant_b}/support-access/{grant['id']}/approve", headers=idem()
        )
        assert cross.status_code == 409  # other tenant's owner cannot see or approve it
        env.current["identity"] = env.identities["owner_a"]
        approved = await http.post(
            f"/api/v1/tenants/{env.tenant_a}/support-access/{grant['id']}/approve", headers=idem()
        )
        assert approved.json()["effective"] is True and approved.json()["expires_at"]
        revoked = await http.post(
            f"/api/v1/tenants/{env.tenant_a}/support-access/{grant['id']}/revoke", headers=idem()
        )
        assert revoked.json()["status"] == "revoked" and revoked.json()["effective"] is False


# --- webhook receipt, lifecycle and RLS ---------------------------------------------------


def _signed_event(event_type: str, obj: dict, event_id: str, created: int) -> tuple[bytes, str]:
    body = json.dumps(
        {"id": event_id, "type": event_type, "created": created, "data": {"object": obj}}
    ).encode()
    ts = str(int(datetime.now(UTC).timestamp()))
    return body, f"t={ts},v1={hmac_sha256_hex(WEBHOOK_SECRET, ts.encode() + b'.' + body)}"


async def _noop_publish(*args, **kwargs) -> None:
    return None


async def _status(env: Env, tenant: UUID) -> tuple[str, UUID]:
    async with env.admin.connect() as c:
        row = (
            await c.execute(
                text(
                    "SELECT status::text, plan_version_id FROM subscriptions WHERE tenant_id = :t"
                ),
                {"t": tenant},
            )
        ).one()
    return row[0], row[1]


@pytest.mark.asyncio
async def test_webhook_receipt_is_verified_idempotent_and_drives_the_lifecycle(env: Env) -> None:
    settings = env.settings()
    provider = StripeProvider(settings)
    now = int(datetime.now(UTC).timestamp())
    customer = f"cus_{uuid4().hex[:10]}"
    sub = {
        "id": "sub_1", "customer": customer, "status": "active",
        "metadata": {"tenant_id": str(env.tenant_a)},
        "items": {"data": [{"price": {"id": "p"}, "current_period_end": now + 86400 * 30}]},
    }  # fmt: skip
    body, header = _signed_event("customer.subscription.updated", sub, f"evt_{uuid4().hex}", now)
    async with env.sessions() as session:
        first = await receive_webhook(
            session, settings, provider, body, header, publisher=_noop_publish
        )
        again = await receive_webhook(
            session, settings, provider, body, header, publisher=_noop_publish
        )
    assert (first.status, again.status) == ("accepted", "duplicate")
    async with env.admin.connect() as c:
        stored = (
            await c.execute(
                text(
                    "SELECT count(*), max(payload::text) FROM billing_events WHERE tenant_id = :t"
                ),
                {"t": env.tenant_a},
            )
        ).one()
        jobs = (
            await c.execute(
                text(
                    "SELECT count(*) FROM jobs WHERE tenant_id = :t AND type = 'billing.process_event'"
                ),
                {"t": env.tenant_a},
            )
        ).scalar_one()
    assert stored[0] == 1 and jobs == 1
    assert "metadata" not in stored[1]  # redacted/minimal payload only

    async def apply(event_type: str, payload: dict, created: int, name: str):
        async with env.sessions() as session:
            async with tenant_transaction(session, env.tenant_a):
                return await apply_event(
                    session, env.tenant_a, env.free_code, 7,
                    provider="stripe", provider_event_id=name, event_type=event_type,
                    created_at=datetime.fromtimestamp(created, UTC), payload=payload,
                )  # fmt: skip

    base = {
        "customer": customer,
        "subscription": "sub_1",
        "price_id": "price_x",
        "period_end": None,
    }
    assert (await apply("customer.subscription.updated", {**base, "status": "active"}, now, "e1"))[
        0
    ] == "processed"
    assert (await _status(env, env.tenant_a))[0] == "active"
    assert (
        await apply("customer.subscription.updated", {**base, "status": "past_due"}, now + 10, "e2")
    )[0] == "processed"
    assert (await _status(env, env.tenant_a))[0] == "grace"  # entitlements kept
    # out-of-order: an older "active" event must not resurrect the subscription
    stale = await apply(
        "customer.subscription.updated", {**base, "status": "active"}, now + 5, "e3"
    )
    assert stale == ("ignored", "stale_event") and (await _status(env, env.tenant_a))[0] == "grace"
    async with env.sessions() as session:
        decision = await reserve_quota(
            session, env.tenant_a, env.workspace_a, "storage.bytes", 1, "grace-ok"
        )
    assert decision.quantity == 1

    # grace elapses -> sweeper suspends; writes fail closed
    await _exec(
        env.admin,
        "UPDATE billing_customers SET grace_until = now() - interval '1 minute' WHERE tenant_id = :t",
        {"t": env.tenant_a},
    )
    assert await expire_grace(env.sessions) >= 1
    assert (await _status(env, env.tenant_a))[0] == "suspended"
    async with env.sessions() as session:
        with pytest.raises(EntitlementDeniedError) as denied:
            await reserve_quota(session, env.tenant_a, env.workspace_a, "storage.bytes", 1, "after")
    assert denied.value.code == "subscription_inactive"

    paid = {"customer": customer, "invoice": "in_1", "currency": "usd", "amount_due": 2900, "amount_paid": 2900,
            "hosted_invoice_url": "https://invoice.stripe.test/i/1", "period_end": now + 86400 * 30}  # fmt: skip
    assert (await apply("invoice.paid", paid, now + 20, "e4"))[0] == "processed"
    assert (await _status(env, env.tenant_a))[0] == "active"

    await apply("customer.subscription.deleted", {**base, "status": "canceled"}, now + 30, "e5")
    status, version = await _status(env, env.tenant_a)
    async with env.admin.connect() as c:
        free = (
            await c.execute(
                text(
                    "SELECT pv.id FROM plans p JOIN plan_versions pv ON pv.plan_id = p.id WHERE p.code = :c"
                ),
                {"c": env.free_code},
            )
        ).scalar_one()
        transitions = (
            await c.execute(
                text(
                    "SELECT to_status, source FROM subscription_events WHERE tenant_id = :t ORDER BY seq"
                ),
                {"t": env.tenant_a},
            )
        ).all()
    assert status == "active" and version == free
    assert [t[0] for t in transitions][-3:] == ["active", "canceled", "active"]
    assert all(t[1] for t in transitions)  # every transition names its source

    # RLS: tenant B sees none of tenant A's billing rows
    async with env.sessions() as session:
        async with tenant_transaction(session, env.tenant_b):
            for table in ("billing_events", "billing_customers", "invoices", "subscription_events"):
                rows = (await session.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one()
                assert rows == 0, table
            with pytest.raises(Exception, match="row-level security"):
                await session.execute(
                    text(
                        "INSERT INTO invoices (id, tenant_id, billing_customer_id, provider, "
                        "provider_invoice_id, amount_due, currency, status) "
                        "VALUES (:id, :t, :c, 'stripe', 'x', 1, 'usd', 'open')"
                    ),
                    {"id": uuid4(), "t": env.tenant_a, "c": uuid4()},
                )


@pytest.mark.asyncio
async def test_webhook_with_bad_signature_or_unknown_tenant_stores_nothing(env: Env) -> None:
    settings = env.settings()
    provider = StripeProvider(settings)
    now = int(datetime.now(UTC).timestamp())
    body, header = _signed_event(
        "invoice.paid", {"id": "in_x", "customer": "cus_unknown"}, f"evt_{uuid4().hex}", now
    )
    async with env.sessions() as session:
        from app.core.lifecycle import LifecycleError

        with pytest.raises(LifecycleError):
            await receive_webhook(session, settings, provider, body, header[:-4] + "0000")
        result = await receive_webhook(session, settings, provider, body, header)
    assert result.status == "ignored"
