"""Live-PostgreSQL tests: agent run history, tenant audit trail/export/retention, workspace health.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set. Run with
AURA_RATE_LIMIT_ENABLED=false (the per-IP limiter needs Valkey).
"""
# ruff: noqa: S105, S106 - fixed fake credentials for a disposable test database.

import asyncio
import csv
import io
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import Request
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.api.deps import request_identity
from app.core.authentication import IdentityPrincipal
from app.core.config import Settings
from app.core.database import get_database_session
from app.core.tenancy import tenant_transaction
from app.gateway.connectors.base import HealthReport
from app.gateway.health_history import record_health_check
from app.gateway.health_probe import probe_provider, sweep_provider_health
from app.ops.audit import csv_safe
from app.ops.retention import purge_expired_audit

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL oversight test URLs are not configured",
)

ISSUER = "https://identity.example.test/realms/aura"
USERS = ("owner_a", "admin_a", "operator_a", "viewer_a", "owner_b")


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    admin: AsyncEngine
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    pa: UUID
    pb: UUID
    users: dict[str, UUID]
    http: httpx.AsyncClient

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)

    def base(self, tenant: UUID | None = None, workspace: UUID | None = None) -> str:
        return f"/api/v1/tenants/{tenant or self.ta}/workspaces/{workspace or self.wa}"

    async def get(self, path: str, user: str = "owner_a", **kwargs) -> httpx.Response:
        return await self.http.get(
            self.base(kwargs.pop("tenant", None), kwargs.pop("workspace", None)) + path,
            headers={"X-Test-User": user},
            **kwargs,
        )

    async def sql(self, statement: str, **params):
        async with self.admin.begin() as conn:
            result = await conn.execute(text(statement), params)
            return result.all() if result.returns_rows else []


@pytest_asyncio.fixture
async def world() -> AsyncIterator[World]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head",
        cwd=Path(__file__).parents[2], env=environment,
    )  # fmt: skip
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")
    admin = create_async_engine(ADMIN_DATABASE_URL)
    suffix = uuid4().hex[:8]
    ta, tb, wa, wb, pa, pb = (uuid4() for _ in range(6))
    users: dict[str, UUID] = {}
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
        for name in USERS:
            users[name] = uuid4()
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :iss, :sub, :email, :n)"
                ),
                {"id": users[name], "iss": ISSUER, "sub": f"{name}-{suffix}",
                 "email": f"{name}-{suffix}@example.test", "n": f"User {name}"},
            )  # fmt: skip
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"oa-{suffix}", "sb": f"ob-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for name, tenant, workspace, role in (
            ("owner_a", ta, wa, "owner"), ("admin_a", ta, wa, "admin"),
            ("operator_a", ta, wa, "operator"), ("viewer_a", ta, wa, "viewer"),
            ("owner_b", tb, wb, "owner"),
        ):  # fmt: skip
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role)"
                    " VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": users[name], "r": role},
            )
        for product, tenant, workspace in ((pa, ta, wa), (pb, tb, wb)):
            await c.execute(
                text(
                    "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                    "idempotency_key) VALUES (:id, :t, :w, 'prod', 'Product', 'active', :k)"
                ),
                {"id": product, "t": tenant, "w": workspace, "k": f"k-{product}"},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=6, max_overflow=4)
    sessions = async_sessionmaker(engine, expire_on_commit=False)

    from app.main import app

    async def session_override() -> AsyncIterator[AsyncSession]:
        async with sessions() as session:
            yield session

    async def identity_override(request: Request) -> IdentityPrincipal:
        return IdentityPrincipal(
            subject=f"{request.headers['x-test-user']}-{suffix}", issuer=ISSUER, audience="aura-api"
        )

    app.dependency_overrides[get_database_session] = session_override
    app.dependency_overrides[request_identity] = identity_override
    http = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver", timeout=60
    )
    yield World(engine, admin, ta, tb, wa, wb, pa, pb, users, http)
    app.dependency_overrides.pop(get_database_session, None)
    app.dependency_overrides.pop(request_identity, None)
    await http.aclose()
    await engine.dispose()
    await admin.dispose()


async def _run(world: World, *, tenant=None, workspace=None, product=None, agent="content.writer",
               status="succeeded", error=None, age_minutes=0) -> UUID:  # fmt: skip
    tenant = tenant or world.ta
    workspace = workspace or world.wa
    run_id = uuid4()
    await world.sql(
        "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, profile_version, "
        "product_id, input, status, error_code, requested_by_user_id, requester_issuer, "
        "requester_subject, idempotency_key, created_at, started_at, finished_at) VALUES "
        "(:id, :t, :w, :agent, 1, :p, '{}'::jsonb, :s, :e, :u, 'i', 's', :k, "
        "now() - make_interval(mins => :age), now() - make_interval(mins => :age), "
        "now() - make_interval(mins => :age))",
        id=run_id, t=tenant, w=workspace, agent=agent, p=product or world.pa, s=status,
        e=error, u=world.users["owner_a"], k=f"run-{run_id}", age=age_minutes,
    )  # fmt: skip
    return run_id


async def _audit(world: World, action: str, *, age_days: int = 0, tenant=None, workspace=None,
                 actor="owner_a", rtype="product", via_token=None) -> UUID:  # fmt: skip
    event_id = uuid4()
    await world.sql(
        "INSERT INTO audit_events (id, tenant_id, workspace_id, actor_user_id, action, "
        "resource_type, resource_id, idempotency_key, via_token_id, created_at) VALUES "
        "(:id, :t, :w, :a, :action, :rt, :rid, :k, :v, now() - make_interval(days => :d))",
        id=event_id, t=tenant or world.ta, w=workspace or world.wa, a=world.users[actor],
        action=action, rt=rtype, rid=uuid4(), k=f"k-{event_id}", v=via_token, d=age_days,
    )  # fmt: skip
    return event_id


# ------------------------------------------------------------------------------ agent runs
@pytest.mark.asyncio
async def test_agent_runs_list_filters_pagination_and_assets(world: World) -> None:
    ids = [await _run(world, age_minutes=i) for i in range(5)]
    failed = await _run(world, status="failed", error="ai_unavailable", agent="research.analyst")
    asset = uuid4()
    await world.sql(
        "INSERT INTO content_assets (id, tenant_id, workspace_id, product_id, channel, format, "
        "title, created_by_run) VALUES (:id, :t, :w, :p, 'blog', 'article', 't', :r)",
        id=asset, t=world.ta, w=world.wa, p=world.pa, r=ids[0],
    )  # fmt: skip
    response = await world.get("/agent-runs?limit=3", user="viewer_a")
    assert response.status_code == 200, response.text
    first = response.json()
    assert len(first) == 3 and first[0]["id"] == str(failed)
    cursor = response.headers["x-next-cursor"]
    second = (await world.get(f"/agent-runs?limit=3&cursor={cursor}", user="viewer_a")).json()
    assert [r["id"] for r in first + second] == [str(failed)] + [str(i) for i in ids]
    assert (
        "x-next-cursor" not in (await world.get("/agent-runs?limit=100", user="viewer_a")).headers
    )
    by_id = {r["id"]: r for r in first + second}
    assert by_id[str(ids[0])]["asset_ids"] == [str(asset)]
    assert by_id[str(ids[0])]["product_name"] == "Product"

    only_failed = (await world.get("/agent-runs?status=failed", user="viewer_a")).json()
    assert [r["id"] for r in only_failed] == [str(failed)]
    assert only_failed[0]["error_code"] == "ai_unavailable"
    by_agent = (await world.get("/agent-runs?agent_key=research.analyst")).json()
    assert len(by_agent) == 1
    since = (datetime.now(UTC) - timedelta(minutes=2)).isoformat()
    recent = (await world.http.get(
        world.base() + "/agent-runs", params={"since": since}, headers={"X-Test-User": "owner_a"}
    )).json()  # fmt: skip
    assert 1 <= len(recent) < 6
    assert (await world.get("/agent-runs?status=bogus")).status_code == 422
    assert (await world.get("/agent-runs?cursor=not-a-cursor")).status_code == 422
    assert (await world.get("/agent-runs?limit=101")).status_code == 422

    stats = {s["agent_key"]: s for s in (await world.get("/agent-run-stats")).json()}
    assert stats["content.writer"]["runs"] == 5 and stats["content.writer"]["succeeded"] == 5
    assert stats["research.analyst"]["failed"] == 1
    assert stats["research.analyst"]["last_status"] == "failed"


@pytest.mark.asyncio
async def test_agent_runs_cross_tenant_denial(world: World) -> None:
    run_a = await _run(world)
    run_b = await _run(world, tenant=world.tb, workspace=world.wb, product=world.pb)
    # Tenant B's owner cannot read A's workspace (path or by any filter).
    assert (await world.get("/agent-runs", user="owner_b")).status_code == 403
    assert (await world.get("/agent-run-stats", user="owner_b")).status_code == 403
    # B reading its own scope never sees A's rows, even by pointing A's tenant at B's workspace.
    own = (
        await world.get("/agent-runs", user="owner_b", tenant=world.tb, workspace=world.wb)
    ).json()
    assert [r["id"] for r in own] == [str(run_b)]
    mixed = await world.get("/agent-runs", user="owner_b", tenant=world.ta, workspace=world.wb)
    assert mixed.status_code == 403
    listed_a = (await world.get("/agent-runs")).json()
    assert [r["id"] for r in listed_a] == [str(run_a)]
    # RLS in isolation: the runtime role with A's context sees none of B's rows.
    async with world.sessions() as session, tenant_transaction(session, world.ta, world.wa):
        rows = (await session.execute(text("SELECT id FROM agent_runs"))).all()
    assert {r.id for r in rows} == {run_a}


# ------------------------------------------------------------------------------ audit
@pytest.mark.asyncio
async def test_audit_list_permissions_filters_and_actor_names(world: World) -> None:
    token = uuid4()
    await world.sql(
        "INSERT INTO access_tokens (id, tenant_id, workspace_id, created_by_user_id, name, role, "
        "scopes, key_id, token_hash, expires_at) VALUES (:id, :t, :w, :u, 'CI token', 'operator', "
        "'[]'::jsonb, 'k', decode(repeat('ab', 32), 'hex'), now() + interval '1 day')",
        id=token, t=world.ta, w=world.wa, u=world.users["operator_a"],
    )  # fmt: skip
    via = await _audit(
        world, "content.approved", actor="operator_a", via_token=token, rtype="content"
    )
    await _audit(world, "product.created")
    await _audit(world, "product.updated", actor="admin_a")
    await _audit(world, "product.created", tenant=world.tb, workspace=world.wb, actor="owner_b")

    assert (await world.get("/audit-events", user="viewer_a")).status_code == 403
    assert (await world.get("/audit-events", user="operator_a")).status_code == 403
    assert (await world.get("/audit-events/export", user="operator_a")).status_code == 403
    for user in ("admin_a", "owner_a"):
        assert (await world.get("/audit-events", user=user)).status_code == 200

    events = (await world.get("/audit-events", user="admin_a")).json()
    assert len(events) == 3 and all(e["action"] != "x" for e in events)  # B's event excluded
    by_action = {e["action"]: e for e in events}
    approved = by_action["content.approved"]
    assert approved["id"] == str(via) and approved["via_token_name"] == "CI token"
    assert approved["actor_name"] == "User operator_a"
    assert approved["actor_email"].startswith("operator_a-")

    prefix = (await world.get("/audit-events?action=product.", user="admin_a")).json()
    assert {e["action"] for e in prefix} == {"product.created", "product.updated"}
    wildcard = await world.get("/audit-events?action=pro_uct", user="admin_a")  # '_' is literal
    assert wildcard.status_code == 422 or wildcard.json() == []
    contains = (await world.get("/audit-events?q=approved", user="admin_a")).json()
    assert [e["action"] for e in contains] == ["content.approved"]
    actor = (await world.get(f"/audit-events?actor_user_id={world.users['admin_a']}")).json()
    assert [e["action"] for e in actor] == ["product.updated"]
    rtype = (await world.get("/audit-events?resource_type=content")).json()
    assert len(rtype) == 1
    rid = (await world.get(f"/audit-events?resource_id={approved['resource_id']}")).json()
    assert [e["id"] for e in rid] == [approved["id"]]
    future = (datetime.now(UTC) + timedelta(days=1)).isoformat()
    assert (await world.http.get(
        world.base() + "/audit-events", params={"from": future}, headers={"X-Test-User": "owner_a"}
    )).json() == []  # fmt: skip
    page1 = await world.get("/audit-events?limit=2")
    page2 = await world.get(f"/audit-events?limit=2&cursor={page1.headers['x-next-cursor']}")
    assert len(page1.json()) == 2 and len(page2.json()) == 1
    assert (await world.get("/audit-events?actor_user_id=nope")).status_code == 422
    assert (await world.get("/audit-events?cursor=zzz")).status_code == 422


@pytest.mark.asyncio
async def test_audit_cross_tenant_denial_and_export(world: World) -> None:
    await _audit(world, "product.created")
    await _audit(world, "product.created", tenant=world.tb, workspace=world.wb, actor="owner_b")
    # B's owner cannot read or export A's audit trail, in either direction.
    assert (await world.get("/audit-events", user="owner_b")).status_code == 403
    assert (await world.get("/audit-events/export", user="owner_b")).status_code == 403
    assert (await world.get("/audit-retention", user="owner_b")).status_code == 403
    assert (
        await world.get("/audit-events", user="owner_a", tenant=world.tb, workspace=world.wb)
    ).status_code == 403
    own_b = (
        await world.get("/audit-events", user="owner_b", tenant=world.tb, workspace=world.wb)
    ).json()
    assert len(own_b) == 1 and own_b[0]["actor_name"] == "User owner_b"
    # Tenant scope still never crosses the tenant boundary.
    scoped = (await world.get("/audit-events?scope=tenant", user="owner_a")).json()
    assert {e["id"] for e in scoped}.isdisjoint({e["id"] for e in own_b})

    response = await world.get("/audit-events/export", user="admin_a")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    rows = list(csv.reader(io.StringIO(response.text)))
    assert rows[0][:2] == ["created_at", "action"] and len(rows) == 2
    exported = await world.sql(
        "SELECT actor_user_id FROM audit_events WHERE tenant_id = :t AND action = 'audit.exported'",
        t=world.ta,
    )
    assert [r.actor_user_id for r in exported] == [world.users["admin_a"]]
    # the export itself is now part of the trail
    again = (await world.get("/audit-events?action=audit.exported", user="admin_a")).json()
    assert len(again) == 1


def test_csv_injection_is_neutralised() -> None:
    for dangerous in ("=1+1", "+cmd", "-2", "@SUM(A1)", "\tx", "\rx"):
        assert csv_safe(dangerous) == "'" + dangerous
    assert csv_safe("content.approved") == "content.approved"
    assert csv_safe(None) == ""


@pytest.mark.asyncio
async def test_export_is_bounded_and_formula_cells_are_prefixed(world: World) -> None:
    await world.sql("UPDATE platform_users SET display_name = '=HYPERLINK(\"x\")' WHERE id = :u",
                    u=world.users["admin_a"])  # fmt: skip
    await _audit(world, "product.created", actor="admin_a")
    body = (await world.get("/audit-events/export", user="owner_a")).text
    row = next(csv.DictReader(io.StringIO(body)))
    assert row["actor_name"] == '\'=HYPERLINK("x")'


# ------------------------------------------------------------------------------ retention
@pytest.mark.asyncio
async def test_retention_roles_validation_concurrency_and_replay(world: World) -> None:
    default = (await world.get("/audit-retention", user="admin_a")).json()
    assert default["retention_days"] is None and default["version"] == 0
    assert (await world.get("/audit-retention", user="operator_a")).status_code == 403

    def put(user: str, body: dict, key: str | None = None):
        return world.http.put(
            world.base() + "/audit-retention", json=body,
            headers={"X-Test-User": user, "Idempotency-Key": key or uuid4().hex},
        )  # fmt: skip

    assert (await put("admin_a", {"retention_days": 90, "expected_version": 0})).status_code == 403
    assert (await put("owner_a", {"retention_days": 30, "expected_version": 0})).status_code == 422
    assert (
        await put("owner_a", {"retention_days": 4000, "expected_version": 0})
    ).status_code == 422
    assert (await put("owner_a", {"retention_days": "x", "expected_version": 0})).status_code == 422
    assert (await put("owner_b", {"retention_days": 90, "expected_version": 0})).status_code == 403
    key = uuid4().hex
    ok = await put("owner_a", {"retention_days": 180, "expected_version": 0}, key)
    assert (
        ok.status_code == 200 and ok.json()["retention_days"] == 180 and ok.json()["version"] == 1
    )
    replay = await put("owner_a", {"retention_days": 180, "expected_version": 0}, key)
    assert replay.status_code == 200 and replay.json()["idempotent_replay"] is True
    stale = await put("owner_a", {"retention_days": 365, "expected_version": 0})
    assert stale.status_code == 409
    forever = await put("owner_a", {"retention_days": None, "expected_version": 1})
    assert forever.json()["retention_days"] is None and forever.json()["version"] == 2
    seen = (await world.get("/audit-retention", user="admin_a")).json()
    assert seen["retention_days"] is None and seen["version"] == 2
    changed = (await world.get("/audit-events?action=audit.retention_changed")).json()
    assert len(changed) == 2  # replay did not duplicate evidence
    with pytest.raises(Exception):  # noqa: B017 - CHECK constraint rejects out-of-range days
        await world.sql(
            "UPDATE audit_retention_policies SET retention_days = 5 WHERE tenant_id = :t",
            t=world.ta,
        )


@pytest.mark.asyncio
async def test_purge_honours_retention_and_leaves_evidence(world: World) -> None:
    old_a = await _audit(world, "product.created", age_days=400)
    new_a = await _audit(world, "product.updated", age_days=5)
    old_b = await _audit(
        world, "product.created", age_days=400, tenant=world.tb, workspace=world.wb, actor="owner_b"
    )
    old_evidence = await _audit(
        world, "audit.retention_changed", age_days=500, rtype="audit_retention"
    )
    # No policy yet: nothing is purged (keep forever is the default).
    assert await purge_expired_audit(world.sessions) == 0
    response = await world.http.put(
        world.base() + "/audit-retention",
        json={"retention_days": 90, "expected_version": 0},
        headers={"X-Test-User": "owner_a", "Idempotency-Key": uuid4().hex},
    )
    assert response.status_code == 200
    assert await purge_expired_audit(world.sessions) == 1
    remaining = {r.id for r in await world.sql("SELECT id FROM audit_events")}
    assert old_a not in remaining and new_a in remaining
    assert old_b in remaining  # tenant B has no policy: untouched
    assert old_evidence in remaining  # retention evidence is never purged
    summary = await world.sql(
        "SELECT actor_user_id, workspace_id FROM audit_events WHERE tenant_id = :t "
        "AND action = 'audit.retention_purged'", t=world.ta,
    )  # fmt: skip
    assert len(summary) == 1 and summary[0].workspace_id == world.wa
    policy = (await world.get("/audit-retention", user="admin_a")).json()
    assert policy["last_purged_count"] == 1 and policy["last_purged_at"]
    assert await purge_expired_audit(world.sessions) == 0  # idempotent
    # The runtime role itself can never delete audit events.
    async with world.sessions() as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, world.ta, world.wa):
                await session.execute(text("DELETE FROM audit_events"))


@pytest.mark.asyncio
async def test_purge_is_bounded_per_batch(world: World) -> None:
    for _ in range(4):
        await _audit(world, "product.created", age_days=400)
    await world.http.put(
        world.base() + "/audit-retention",
        json={"retention_days": 90, "expected_version": 0},
        headers={"X-Test-User": "owner_a", "Idempotency-Key": uuid4().hex},
    )
    assert await purge_expired_audit(world.sessions, batch=3) == 3
    assert await purge_expired_audit(world.sessions, batch=3) == 1


# ------------------------------------------------------------------------------ health
async def _provider(world: World, tenant: UUID | None = None, name: str = "Local") -> UUID:
    provider = uuid4()
    await world.sql(
        "INSERT INTO ai_provider_configs (id, tenant_id, connector_type, display_name, base_url, "
        "billing_mode, locality, allowed_classifications, models, idempotency_key) VALUES "
        "(:id, :t, 'ollama', :n, 'http://127.0.0.1:11434', 'local_no_incremental_cost', 'local', "
        "'[\"public\"]'::jsonb, '[]'::jsonb, :k)",
        id=provider, t=tenant or world.ta, n=name, k=f"p-{provider}",
    )  # fmt: skip
    return provider


class _StubConnector:
    def __init__(self, healthy: bool) -> None:
        self.healthy = healthy

    async def health(self, target) -> HealthReport:
        return HealthReport(
            self.healthy, 42, "ok\x00\x1b[31m" + "x" * 500 if self.healthy else "down"
        )


class _StubBreaker:
    async def record_success(self, key: str) -> None: ...
    async def record_failure(self, key: str) -> None: ...


def _runtime(healthy: bool = True):
    registry = SimpleNamespace(get=lambda _type: _StubConnector(healthy))
    return SimpleNamespace(registry=registry, breaker=_StubBreaker())


@pytest.mark.asyncio
async def test_health_snapshot_roles_and_cross_tenant(world: World) -> None:
    provider = await _provider(world)
    other = await _provider(world, tenant=world.tb, name="B local")
    job_ok, job_dead = uuid4(), uuid4()
    for job, status, code in ((job_ok, "queued", None), (job_dead, "dead_lettered", "boom")):
        await world.sql(
            "INSERT INTO jobs (id, tenant_id, workspace_id, type, payload, idempotency_key, "
            "status, "
            "last_error_code, attempts) VALUES (:id, :t, :w, 'content.publish', "
            "'{\"token\": \"SECRET-PAYLOAD\"}'::jsonb, :k, :s, :c, 3)",
            id=job, t=world.ta, w=world.wa, k=f"j-{job}", s=status, c=code,
        )  # fmt: skip
    await world.sql(
        "INSERT INTO jobs (id, tenant_id, workspace_id, type, payload, idempotency_key, status, "
        "last_error_code) VALUES (:id, :t, :w, 'b.job', '{}'::jsonb, 'bj', 'failed', 'b_only')",
        id=uuid4(), t=world.tb, w=world.wb,
    )  # fmt: skip
    await world.sql(
        "INSERT INTO emergency_stops (id, tenant_id, capability, reason, engaged_by) VALUES "
        "(:id, :t, 'publishing', 'maintenance', :u)",
        id=uuid4(), t=world.ta, u=world.users["owner_a"],
    )  # fmt: skip
    await _run(world)
    await _run(world, status="failed", error="x")
    async with world.sessions() as session, tenant_transaction(session, world.ta):
        await record_health_check(
            session, world.ta, provider, healthy=True, latency_ms=120, detail="fine",
            source="manual", history_days=30,
        )  # fmt: skip
        await record_health_check(
            session, world.ta, provider, healthy=False, latency_ms=0, detail="down",
            source="scheduled", history_days=30,
        )  # fmt: skip
    await world.sql(
        "UPDATE ai_provider_configs SET last_health_status = 'unhealthy', last_health_at = now() "
        "WHERE id = :id", id=provider,
    )  # fmt: skip

    assert (await world.get("/health", user="viewer_a")).status_code == 403
    assert (await world.get("/health", user="owner_b")).status_code == 403
    response = await world.get("/health", user="operator_a")
    assert response.status_code == 200, response.text
    body = response.json()
    assert "SECRET-PAYLOAD" not in response.text and "b_only" not in response.text
    assert body["jobs"]["queued"] == 1 and body["jobs"]["dead_lettered"] == 1
    assert [f["error_code"] for f in body["recent_failures"]] == ["boom"]
    assert body["stops"][0]["scope"] == "tenant" and body["stops"][0]["capability"] == "publishing"
    assert body["agent_runs"] == {"runs_24h": 2, "failed_24h": 1, "failure_rate_24h": 0.5}
    prov = body["providers"][0]
    assert prov["id"] == str(provider) and prov["checks_24h"] == 2 and prov["uptime_24h"] == 0.5
    assert [p["healthy"] for p in prov["history"]] == [True, False]
    assert {p["id"] for p in body["providers"]}.isdisjoint({str(other)})
    assert body["status"] == "attention"
    assert {"emergency_stop_active", "ai_provider_unhealthy", "failed_jobs"} <= set(
        body["attention"]
    )
    assert set(body["dependencies"]) == {"database", "cache"}
    # tenant B's own snapshot sees only its own data
    b = (await world.get("/health", user="owner_b", tenant=world.tb, workspace=world.wb)).json()
    assert b["jobs"]["failed"] == 1 and b["jobs"]["dead_lettered"] == 0 and b["stops"] == []
    assert [p["id"] for p in b["providers"]] == [str(other)]
    assert b["agent_runs"]["runs_24h"] == 0


@pytest.mark.asyncio
async def test_provider_probe_records_history_sanitises_and_honours_stops(world: World) -> None:
    provider = await _provider(world)
    settings = Settings()
    assert (
        await probe_provider(world.sessions, world.ta, provider, _runtime(True), settings) is True
    )
    assert (
        await probe_provider(world.sessions, world.ta, provider, _runtime(False), settings) is False
    )
    rows = await world.sql(
        "SELECT healthy, detail, source FROM ai_provider_health_checks WHERE tenant_id = :t "
        "ORDER BY checked_at",
        t=world.ta,
    )
    assert [r.healthy for r in rows] == [True, False] and {r.source for r in rows} == {"scheduled"}
    assert (
        len(rows[0].detail) <= 200 and "\x00" not in rows[0].detail and "\x1b" not in rows[0].detail
    )
    status = await world.sql(
        "SELECT last_health_status FROM ai_provider_configs WHERE id = :i", i=provider
    )
    assert status[0].last_health_status == "unhealthy"
    # Emergency stop for AI: the probe is skipped and nothing is recorded.
    await world.sql(
        "INSERT INTO emergency_stops (id, tenant_id, capability, reason, engaged_by) VALUES "
        "(:id, :t, 'ai', 'stop', :u)", id=uuid4(), t=world.ta, u=world.users["owner_a"],
    )  # fmt: skip
    assert (
        await probe_provider(world.sessions, world.ta, provider, _runtime(True), settings) is None
    )
    assert (
        len(
            await world.sql(
                "SELECT 1 FROM ai_provider_health_checks WHERE tenant_id = :t", t=world.ta
            )
        )
        == 2
    )


@pytest.mark.asyncio
async def test_probe_sweep_picks_due_enabled_providers_and_prunes(world: World) -> None:
    due = await _provider(world, name="due")
    disabled = await _provider(world, name="off")
    fresh = await _provider(world, name="fresh")
    await world.sql("UPDATE ai_provider_configs SET enabled = false WHERE id = :i", i=disabled)
    await world.sql("UPDATE ai_provider_configs SET last_health_at = now() WHERE id = :i", i=fresh)
    # an expired history row is pruned the next time this provider records a check
    await world.sql(
        "INSERT INTO ai_provider_health_checks (id, tenant_id, provider_id, healthy, latency_ms, "
        "detail, source, checked_at) VALUES (:id, :t, :p, true, 1, '', 'manual', "
        "now() - interval '40 days')", id=uuid4(), t=world.ta, p=due,
    )  # fmt: skip
    settings = Settings()
    count = await sweep_provider_health(world.sessions, settings, _runtime(True))
    assert count >= 1  # the shared test database may hold other tests' due providers
    rows = await world.sql(
        "SELECT provider_id FROM ai_provider_health_checks WHERE tenant_id = :t", t=world.ta
    )
    assert [r.provider_id for r in rows] == [due]  # pruned old row, probed only the due provider
    off = Settings(ai_health_probe_enabled=False)
    assert await sweep_provider_health(world.sessions, off, _runtime(True)) == 0


@pytest.mark.asyncio
async def test_health_history_rls_denies_cross_tenant_reads_and_writes(world: World) -> None:
    theirs = await _provider(world, tenant=world.tb, name="B")
    async with world.sessions() as session, tenant_transaction(session, world.tb):
        await record_health_check(
            session, world.tb, theirs, healthy=True, latency_ms=1, detail="", source="manual",
            history_days=30,
        )  # fmt: skip
    async with world.sessions() as session, tenant_transaction(session, world.ta):
        assert (await session.execute(text("SELECT 1 FROM ai_provider_health_checks"))).all() == []
        assert (await session.execute(text("SELECT 1 FROM audit_retention_policies"))).all() == []
    async with world.sessions() as session:
        with pytest.raises(DBAPIError):  # cannot attach history to another tenant's provider
            async with tenant_transaction(session, world.ta):
                await record_health_check(
                    session, world.ta, theirs, healthy=True, latency_ms=1, detail="",
                    source="manual", history_days=30,
                )  # fmt: skip
