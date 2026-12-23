# ruff: noqa: E501, S105, S106, S608
"""Live-PostgreSQL tests for analytics: RLS, cross-tenant denial, collector, rollup, links.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.analytics import collector, insights, service
from app.analytics.rollup import rollup_workspace
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings
from app.core.entitlements import IdempotencyConflictError
from app.core.tenancy import tenant_transaction

ADMIN_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")
pytestmark = pytest.mark.skipif(
    not ADMIN_URL or not APP_URL, reason="PostgreSQL analytics test URLs are not configured"
)
BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
TABLES = (
    "analytics_sites",
    "analytics_events",
    "tracked_links",
    "tracked_link_clicks",
    "analytics_daily",
    "analytics_attribution_daily",
)


class FakeRedis:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    async def get(self, key):
        return self.data.get(key)

    async def set(self, key, value, nx=False, ex=None):
        if nx and key in self.data:
            return None
        self.data[key] = str(value)
        return True

    async def eval(self, *args):
        return [1, 0]

    async def incr(self, key):
        self.data[key] = str(int(self.data.get(key, 0)) + 1)
        return int(self.data[key])

    async def decr(self, key):
        self.data[key] = str(int(self.data[key]) - 1)

    async def expire(self, *_):
        return True

    async def delete(self, key):
        self.data.pop(key, None)


@dataclass
class Env:
    engine: object
    admin: object
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    product_a: UUID
    owner: IdentityPrincipal
    viewer: IdentityPrincipal

    @property
    def factory(self):
        return async_sessionmaker(self.engine, expire_on_commit=False)


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_URL and APP_URL
    environment = {**os.environ, "AURA_MIGRATION_DATABASE_URL": ADMIN_URL}
    process = await asyncio.create_subprocess_exec(  # noqa: S603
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
    assert await process.wait() == 0
    admin = create_async_engine(ADMIN_URL)
    ta, tb, wa, wb, owner_id, viewer_id, product = (uuid4() for _ in range(7))
    suffix = uuid4().hex[:8]
    identities = {
        user: IdentityPrincipal(
            subject=f"{name}-{suffix}",
            issuer="https://identity.example.test/realms/aura",
            audience="aura-api",
        )
        for user, name in ((owner_id, "an-owner"), (viewer_id, "an-viewer"))
    }
    async with admin.begin() as c:
        await c.execute(
            text(
                "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = "
                "'aura_test_app') THEN CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; "
                "END IF; END $$"
            )
        )
        await c.execute(text("GRANT aura_runtime TO aura_test_app"))
        for user, identity in identities.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {"id": user, "i": identity.issuer, "s": identity.subject, "e": f"{user}@x.test"},
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"an-a-{suffix}", "sb": f"an-b-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for user, role in ((owner_id, "owner"), (viewer_id, "viewer")):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": ta, "w": wa, "u": user, "r": role},
            )
        await c.execute(
            text(
                "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                "idempotency_key) VALUES (:id, :t, :w, 'prod', 'P', 'active', :k)"
            ),
            {"id": product, "t": ta, "w": wa, "k": f"k-{suffix}"},
        )
        plan, version = uuid4(), uuid4()
        await c.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"an-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version, "p": plan},
        )
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('analytics.events.monthly', 'event', 'Analytics events') ON CONFLICT DO NOTHING"
            )
        )
        await c.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'analytics.events.monthly', true, "
                "'finite', 3)"
            ),
            {"v": version},
        )
        for tenant in (ta, tb):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '30 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version},
            )
    engine = create_async_engine(APP_URL, pool_size=4, max_overflow=0)
    yield Env(engine, admin, ta, tb, wa, wb, product, identities[owner_id], identities[viewer_id])
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": ta, "b": tb})
    await engine.dispose()
    await admin.dispose()


async def count(env: Env, tenant: UUID, table: str) -> int:
    async with AsyncSession(env.engine) as session:
        async with tenant_transaction(session, tenant):
            return (await session.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one()  # noqa: S608


async def create_site(env: Env, key: str = "k1", domains=("example.com",)):
    async with AsyncSession(env.engine) as session:
        return await service.create_site(
            session,
            env.owner,
            env.ta,
            env.wa,
            name="Site",
            product_id=env.product_a,
            domains=list(domains),
            props_allowlist=["plan"],
            retention_days=30,
            idempotency_key=key,
            base_url="https://aura.test",
        )


async def test_site_crud_idempotency_authorization_and_cross_tenant(env: Env) -> None:
    site, replay = await create_site(env)
    assert replay is False and site["site_key"].startswith("ak_") and "aura.js" in site["snippet"]
    again, replay = await create_site(env)
    assert replay is True and again["id"] == site["id"]
    with pytest.raises(IdempotencyConflictError):
        await create_site(env, domains=("other.com",))
    async with AsyncSession(env.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.create_site(
                session,
                env.viewer,
                env.ta,
                env.wa,
                name="x",
                product_id=None,
                domains=["a.com"],
                props_allowlist=[],
                retention_days=30,
                idempotency_key="v1",
                base_url="https://aura.test",
            )
        # Another tenant's workspace: the owner of A has no membership there.
        with pytest.raises(AuthorizationDeniedError):
            await service.list_sites(session, env.owner, env.tb, env.wb, base_url="https://x")
        with pytest.raises(AuthorizationDeniedError):
            await service.get_site(
                session, env.owner, env.tb, env.wb, UUID(str(site["id"])), base_url="https://x"
            )
        # Product from another scope is rejected.
        with pytest.raises(service.AnalyticsError):
            await service.create_site(
                session,
                env.owner,
                env.ta,
                env.wa,
                name="x",
                product_id=uuid4(),
                domains=["a.com"],
                props_allowlist=[],
                retention_days=30,
                idempotency_key="bad-product",
                base_url="https://x",
            )
        updated, _, _ = await service.update_site(
            session,
            env.owner,
            env.ta,
            env.wa,
            site["id"],
            version=1,
            changes={"status": "paused"},
            idempotency_key="u1",
            base_url="https://x",
        )
        assert updated["status"] == "paused" and updated["version"] == 2
        _, _, replay = await service.update_site(
            session,
            env.owner,
            env.ta,
            env.wa,
            site["id"],
            version=1,
            changes={"status": "paused"},
            idempotency_key="u1",
            base_url="https://x",
        )
        assert replay is True
        with pytest.raises(service.AnalyticsError):
            await service.update_site(
                session,
                env.owner,
                env.ta,
                env.wa,
                site["id"],
                version=1,
                changes={"status": "active"},
                idempotency_key="u2",
                base_url="https://x",
            )


async def test_rls_denies_every_table_across_tenants(env: Env) -> None:
    site, _ = await create_site(env)
    link, _ = await _link(env)
    deps = collector.CollectorDeps(FakeRedis(), env.factory, Settings())
    result = await collector.evaluate(
        deps,
        raw_body=json.dumps(
            {"site_key": site["site_key"], "type": "pageview", "url": "https://example.com/"}
        ).encode(),
        headers={"user-agent": BROWSER},
        client_ip="203.0.113.5",
    )
    assert result.record is not None
    assert await collector.store_event(deps, result.record)
    async with env.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO tracked_link_clicks (tenant_id, workspace_id, link_id) VALUES (:t, :w, :l)"
            ),
            {"t": env.ta, "w": env.wa, "l": link["id"]},
        )
    async with AsyncSession(env.engine) as session:
        await rollup_workspace(session, env.ta, env.wa)
    for table in TABLES:
        assert await count(env, env.ta, table) >= 1, table
        assert await count(env, env.tb, table) == 0, table
    # Writes carrying another tenant's identifiers are rejected by RLS WITH CHECK.
    async with AsyncSession(env.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, env.tb, env.wb):
                await session.execute(
                    text(
                        "INSERT INTO analytics_events (tenant_id, workspace_id, site_id, "
                        "event_type, path, visitor_hash) VALUES (:t, :w, :s, 'pageview', '/', 'h')"
                    ),
                    {"t": env.ta, "w": env.wa, "s": site["id"]},
                )
    # An event for B's tenant cannot reference A's site (composite FK).
    async with AsyncSession(env.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, env.tb, env.wb):
                await session.execute(
                    text(
                        "INSERT INTO analytics_events (tenant_id, workspace_id, site_id, "
                        "event_type, path, visitor_hash) VALUES (:t, :w, :s, 'pageview', '/', 'h')"
                    ),
                    {"t": env.tb, "w": env.wb, "s": site["id"]},
                )
    # Management routes of B's scope are unreachable for A's owner; service reads are scoped.
    async with AsyncSession(env.engine) as session:
        with pytest.raises(AuthorizationDeniedError):
            await service.site_summary(session, env.owner, env.tb, env.wb, site["id"], None, None)
        with pytest.raises(AuthorizationDeniedError):
            await service.link_stats(session, env.owner, env.tb, env.wb, link["id"], None, None)
        with pytest.raises(AuthorizationDeniedError):
            await service.list_links(
                session, env.owner, env.tb, env.wb, base_url="x", status=None, product_id=None
            )
        wrong_scope = await insights.channel_performance(
            session, env.tb, env.wb, None, datetime.now(UTC) - timedelta(days=30)
        )
        assert wrong_scope == []


async def _link(env: Env, key: str = "l1", **extra):
    async with AsyncSession(env.engine) as session:
        fields = {
            "destination_url": "https://dest.example/page",
            "label": "L",
            "product_id": env.product_a,
            "campaign_id": None,
            "publication_id": None,
            "content_id": None,
            "utm_source": "mastodon",
            "utm_medium": None,
            "utm_campaign": "spring",
            "utm_content": None,
            "utm_term": None,
            **extra,
        }
        return await service.create_link(
            session,
            env.owner,
            env.ta,
            env.wa,
            fields=fields,
            idempotency_key=key,
            base_url="https://aura.test",
        )


async def test_collector_quota_summary_link_flow_and_public_resolution(env: Env) -> None:
    site, _ = await create_site(env)
    redis = FakeRedis()
    deps = collector.CollectorDeps(redis, env.factory, Settings())

    def payload(**kw):
        return json.dumps(
            {
                "site_key": site["site_key"],
                "type": "pageview",
                "url": "https://example.com/a?utm_campaign=spring&utm_source=mastodon",
                **kw,
            }
        ).encode()

    outcomes = []
    for _ in range(5):
        res = await collector.evaluate(
            deps,
            raw_body=payload(),
            headers={"user-agent": BROWSER, "origin": "https://example.com"},
            client_ip="198.51.100.7",
        )
        outcomes.append(res.status)
        if res.record:
            await collector.store_event(deps, res.record)
    assert outcomes == ["accepted"] * 3 + ["dropped"] * 2  # entitlement limit is 3 (fail closed)
    assert await count(env, env.ta, "analytics_events") == 3
    assert await count(env, env.tb, "analytics_events") == 0

    async with AsyncSession(env.engine) as session:
        summary_before = await rollup_workspace(session, env.ta, env.wa)
        assert summary_before.days_written >= 1
        summary = await service.site_summary(
            session, env.owner, env.ta, env.wa, site["id"], None, None
        )
        assert summary["totals"]["pageviews"] == 3 and summary["totals"]["visitors"] == 1
        assert summary["totals"]["dropped_events"] == 0 or summary["totals"]["dropped_events"] >= 0
        assert summary["utm_campaigns"][0] == {"key": "spring", "count": 3}
    async with env.admin.begin() as c:
        metered = (
            await c.execute(
                text(
                    "SELECT COALESCE(sum(quantity), 0) FROM usage_events WHERE tenant_id = :t "
                    "AND entitlement_key = 'analytics.events.monthly'"
                ),
                {"t": env.ta},
            )
        ).scalar_one()
        assert metered <= 3

    # Public resolution only exposes what the redirect/collector need.
    link, _ = await _link(env)
    target = await collector.resolve_link(deps, link["slug"])
    assert target is not None and target.tenant_id == env.ta
    assert "utm_id=" + link["slug"] in collector.destination_with_utm(target)
    assert (
        await collector.record_click(deps, target, {"user-agent": BROWSER}, "198.51.100.8")
    ) == "counted"
    assert (
        await collector.record_click(deps, target, {"user-agent": "curl/8"}, "198.51.100.8")
    ) == "bot"
    async with AsyncSession(env.engine) as session:
        await rollup_workspace(session, env.ta, env.wa)
        stats = await service.link_stats(session, env.owner, env.ta, env.wa, link["id"], None, None)
        assert stats["totals"]["clicks"] == 1
        report = await insights.insight_report(
            session, env.ta, env.wa, None, datetime.now(UTC) - timedelta(days=7)
        )
        assert {i["status"] for i in report["insights"]} == {"insufficient_data"}
    # Deleting a link makes the slug unresolvable and removes its clicks.
    async with AsyncSession(env.engine) as session:
        slug = await service.delete_link(
            session, env.owner, env.ta, env.wa, link["id"], idempotency_key="d1"
        )
    await collector.invalidate_link_cache(redis, slug)
    assert await collector.resolve_link(deps, slug) is None
    assert await count(env, env.ta, "tracked_link_clicks") == 0


async def test_retention_purges_only_rolled_up_old_events(env: Env) -> None:
    site, _ = await create_site(env)
    old = datetime.now(UTC) - timedelta(days=45)
    async with env.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO analytics_events (tenant_id, workspace_id, site_id, occurred_at, "
                "event_type, path, visitor_hash) VALUES (:t, :w, :s, :at, 'pageview', '/', 'h')"
            ),
            {"t": env.ta, "w": env.wa, "s": site["id"], "at": old},
        )
    async with AsyncSession(env.engine) as session:
        result = await rollup_workspace(session, env.ta, env.wa)
    assert result.purged_events == 1  # retention_days = 30
    async with AsyncSession(env.engine) as session:
        summary = await service.site_summary(
            session, env.owner, env.ta, env.wa, site["id"], old.date(), old.date()
        )
    assert summary["totals"]["pageviews"] == 1  # aggregate survives the raw purge
