"""Live-PostgreSQL tests: agent runs, content workflow, approvals and cross-tenant denial.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""
# ruff: noqa: S608 - table names come from a constant tuple.

import asyncio
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.agents.jobs import execute_agent_run
from app.content import service
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.jobs import JobContext
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import GatewayResult, RouteExplanation

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL content test URLs are not configured",
)

TABLES = (
    "agent_runs", "agent_steps", "content_assets", "content_versions", "content_qa_results",
    "content_claims", "claim_evidence", "approvals", "policy_decisions",
)  # fmt: skip
ISSUER = "https://identity.example.test/realms/aura"


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    product_a: UUID
    owner: UUID
    owner_id: IdentityPrincipal
    viewer_id: IdentityPrincipal
    outsider_id: IdentityPrincipal  # owner of tenant B only

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)


async def _user(connection, suffix: str, name: str) -> tuple[UUID, IdentityPrincipal]:
    user_id = uuid4()
    identity = IdentityPrincipal(subject=f"{name}-{suffix}", issuer=ISSUER, audience="aura-api")
    await connection.execute(
        text(
            "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
            "email_normalized, display_name) VALUES (:id, :iss, :sub, :email, :name)"
        ),
        {"id": user_id, "iss": ISSUER, "sub": identity.subject,
         "email": f"{user_id}@example.test", "name": name},
    )  # fmt: skip
    return user_id, identity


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
    ta, tb, wa, wb, product = uuid4(), uuid4(), uuid4(), uuid4(), uuid4()
    async with admin.begin() as connection:
        await connection.execute(
            text(
                "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = "
                "'aura_test_app') THEN CREATE ROLE aura_test_app LOGIN PASSWORD 'aura-test' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; "
                "END IF; END $$"
            )
        )
        await connection.execute(text("GRANT aura_runtime TO aura_test_app"))
        owner, owner_id = await _user(connection, suffix, "content-owner")
        viewer, viewer_id = await _user(connection, suffix, "content-viewer")
        other, outsider_id = await _user(connection, suffix, "content-outsider")
        await connection.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'CA'), (:b, :sb, 'CB')"
            ),
            {"a": ta, "b": tb, "sa": f"ca-{suffix}", "sb": f"cb-{suffix}"},
        )
        await connection.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for user, tenant, workspace, role in (
            (owner, ta, wa, "owner"), (viewer, ta, wa, "viewer"), (other, tb, wb, "owner"),
        ):  # fmt: skip
            await connection.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role)"
                    " VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": user, "r": role},
            )
        await connection.execute(
            text(
                "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                "idempotency_key) VALUES (:id, :t, :w, 'prod', 'Product', 'active', :k)"
            ),
            {"id": product, "t": ta, "w": wa, "k": f"k-{suffix}"},
        )
        plan, version = uuid4(), uuid4()
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"content-{suffix}"},
        )
        await connection.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version, "p": plan},
        )
        await connection.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('content.generations.monthly', 'generation', 'g') ON CONFLICT DO NOTHING"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'content.generations.monthly', true, "
                "'finite', 10)"
            ),
            {"v": version},
        )
        for tenant in (ta, tb):
            await connection.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '1 day')"
                ),
                {"id": uuid4(), "t": tenant, "v": version},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    yield World(engine, ta, tb, wa, wb, product, owner, owner_id, viewer_id, outsider_id)
    await engine.dispose()
    await admin.dispose()


async def _asset(world: World, body: str = "Fresh launch copy for the scheduler") -> UUID:
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            return await service.create_agent_asset(
                session, tenant_id=world.ta, workspace_id=world.wa, actor_user_id=world.owner,
                product_id=world.product_a, channel="mastodon", format="post", title=None,
                body=body, claims=[], run_id=None, index=0,
            )  # fmt: skip


async def _version(world: World, asset_id: UUID) -> int:
    async with world.sessions() as session:
        detail = await service.get_content(session, world.owner_id, world.ta, world.wa, asset_id)
    return detail["version"]


# ---- RLS: every table denies the other tenant ---------------------------------------------
@pytest.mark.asyncio
async def test_every_table_is_invisible_and_unwritable_across_tenants(world: World) -> None:
    await _asset(world)
    async with world.sessions() as session:
        async with tenant_transaction(session, world.tb, world.wb):
            for table in (*TABLES, "content_settings"):
                count = (
                    await session.execute(text(f'SELECT count(*) FROM "{table}"'))
                ).scalar_one()
                assert count == 0, table
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            assert (await session.execute(text("SELECT count(*) FROM content_assets"))).scalar_one()
    # tenant B context cannot insert a row that claims tenant A
    with pytest.raises(DBAPIError):
        async with world.sessions() as session:
            async with tenant_transaction(session, world.tb, world.wb):
                await session.execute(
                    text(
                        "INSERT INTO content_settings (tenant_id, allow_self_approval) "
                        "VALUES (:t, false)"
                    ),
                    {"t": world.ta},
                )


@pytest.mark.asyncio
async def test_content_routes_deny_other_tenant_and_wrong_scope(world: World) -> None:
    asset_id = await _asset(world)
    version = await _version(world, asset_id)
    async with world.sessions() as s:
        # outsider is not a member of tenant A at all
        with pytest.raises(AuthorizationDeniedError):
            await service.get_content(s, world.outsider_id, world.ta, world.wa, asset_id)
        # outsider's own tenant context cannot see tenant A's asset
        with pytest.raises(service.ContentError) as missing:
            await service.get_content(s, world.outsider_id, world.tb, world.wb, asset_id)
        assert missing.value.status == 404
        with pytest.raises(AuthorizationDeniedError):
            await service.approve_content(
                s, world.outsider_id, world.ta, world.wa, asset_id,
                version=version, note=None, key=f"x-{uuid4()}",
            )  # fmt: skip
        with pytest.raises(AuthorizationDeniedError):
            await service.edit_content(
                s, world.outsider_id, world.ta, world.wa, asset_id,
                body="hijack", version=version, idempotency_key=f"x-{uuid4()}",
            )  # fmt: skip
        with pytest.raises(service.ContentError):
            await service.archive_content(
                s, world.outsider_id, world.tb, world.wb, asset_id,
                version=version, key=f"x-{uuid4()}",
            )  # fmt: skip
        with pytest.raises(service.NotPublishableError):
            await service.get_publishable_version(s, world.tb, world.wb, asset_id)
        # viewers read but cannot write or approve
        await service.get_content(s, world.viewer_id, world.ta, world.wa, asset_id)
        with pytest.raises(AuthorizationDeniedError):
            await service.submit_content(
                s, world.viewer_id, world.ta, world.wa, asset_id,
                version=version, key=f"v-{uuid4()}",
            )  # fmt: skip
        page = await service.list_content(
            s, world.outsider_id, world.tb, world.wb, product_id=None, status=None,
            channel=None, limit=10, cursor=None,
        )  # fmt: skip
        assert page["items"] == []


# ---- workflow -------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_workflow_approval_publish_handoff_and_idempotency(world: World) -> None:
    asset_id = await _asset(world)
    async with world.sessions() as s:
        detail = await service.get_content(s, world.owner_id, world.ta, world.wa, asset_id)
        assert detail["status"] == "draft" and detail["qa"]["status"] in {"pass", "warn"}
        with pytest.raises(service.NotPublishableError):
            await service.get_publishable_version(s, world.ta, world.wa, asset_id)
        key = f"submit-{uuid4()}"
        submitted = await service.submit_content(
            s, world.owner_id, world.ta, world.wa, asset_id, version=detail["version"], key=key
        )
        again = await service.submit_content(
            s, world.owner_id, world.ta, world.wa, asset_id, version=detail["version"], key=key
        )
        assert again["version"] == submitted["version"] == detail["version"] + 1
        # stale version is a conflict
        with pytest.raises(service.ContentError) as conflict:
            await service.approve_content(
                s, world.owner_id, world.ta, world.wa, asset_id,
                version=detail["version"], note=None, key=f"a-{uuid4()}",
            )  # fmt: skip
        assert conflict.value.code == "version_conflict"
        approved = await service.approve_content(
            s, world.owner_id, world.ta, world.wa, asset_id,
            version=submitted["version"], note="ok", key=f"a-{uuid4()}",
        )  # fmt: skip
        assert approved["status"] == "approved" and approved["approvals"][0]["note"] == "ok"
        publishable = await service.get_publishable_version(s, world.ta, world.wa, asset_id)
        assert publishable.items == [publishable.body]
        # editing creates a new version, re-runs QA and returns to in_review
        edited = await service.edit_content(
            s, world.owner_id, world.ta, world.wa, asset_id, body="Edited copy v2",
            version=approved["version"], idempotency_key=f"e-{uuid4()}",
        )  # fmt: skip
        assert edited["status"] == "in_review" and len(edited["versions"]) == 2
        with pytest.raises(service.NotPublishableError):
            await service.get_publishable_version(s, world.ta, world.wa, asset_id)
        approved = await service.approve_content(
            s, world.owner_id, world.ta, world.wa, asset_id,
            version=edited["version"], note=None, key=f"a-{uuid4()}",
        )  # fmt: skip
        current = (
            await service.get_publishable_version(s, world.ta, world.wa, asset_id)
        ).version_id
        await service.mark_scheduled(
            s, world.ta, world.wa, asset_id, current,
            actor_user_id=world.owner, idempotency_key=f"s-{uuid4()}",
        )  # fmt: skip
        await service.mark_published(
            s, world.ta, world.wa, asset_id, current,
            actor_user_id=world.owner, idempotency_key=f"p-{uuid4()}",
        )  # fmt: skip
        with pytest.raises(service.NotPublishableError):
            await service.get_publishable_version(s, world.ta, world.wa, asset_id)
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            counts = (
                await session.execute(
                    text(
                        "SELECT (SELECT count(*) FROM approvals), "
                        "(SELECT count(*) FROM policy_decisions), "
                        "(SELECT count(*) FROM audit_events WHERE action LIKE 'content.%')"
                    )
                )
            ).one()
    assert counts[0] == 2 and counts[1] == 2 and counts[2] >= 6


@pytest.mark.asyncio
async def test_qa_fail_blocks_approval_and_self_approval_setting(world: World) -> None:
    bad = await _asset(world, "We guarantee results! Risk-free for everyone")
    async with world.sessions() as s:
        detail = await service.get_content(s, world.owner_id, world.ta, world.wa, bad)
        assert detail["qa_status"] == "fail"
        submitted = await service.submit_content(
            s, world.owner_id, world.ta, world.wa, bad, version=detail["version"],
            key=f"s-{uuid4()}",
        )  # fmt: skip
        with pytest.raises(service.ContentError) as blocked:
            await service.approve_content(
                s, world.owner_id, world.ta, world.wa, bad,
                version=submitted["version"], note=None, key=f"a-{uuid4()}",
            )  # fmt: skip
        assert blocked.value.code == "qa_failed"
        # the denial is still evidenced
        async with tenant_transaction(s, world.ta, world.wa):
            denied = (
                await s.execute(text("SELECT count(*) FROM policy_decisions WHERE decision='deny'"))
            ).scalar_one()
        assert denied >= 1

        good = await _asset(world, "A different and wholesome message about onboarding")
        user_version = await service.edit_content(
            s, world.owner_id, world.ta, world.wa, good, body="User authored onboarding note",
            version=await _version(world, good), idempotency_key=f"e-{uuid4()}",
        )  # fmt: skip
        settings = await service.get_content_settings(s, world.owner_id, world.ta, world.wa)
        assert settings["allow_self_approval"] is True
        await service.put_content_settings(
            s, world.owner_id, world.ta, world.wa, allow_self_approval=False,
            expected_version=settings["version"], idempotency_key=f"c-{uuid4()}",
        )  # fmt: skip
        with pytest.raises(service.ContentError) as denied_self:
            await service.approve_content(
                s, world.owner_id, world.ta, world.wa, good,
                version=user_version["version"], note=None, key=f"a-{uuid4()}",
            )  # fmt: skip
        assert denied_self.value.code == "self_approval_denied"


# ---- agent run end to end with a fake gateway ---------------------------------------------
class FakeGateway:
    def __init__(self, outputs: list[object]) -> None:
        self.outputs, self.requests = outputs, []

    async def generate(self, session, identity, request):
        self.requests.append(request)
        output = self.outputs.pop(0)
        return GatewayResult(
            request_id=uuid4(),
            json_output=output,
            route=RouteExplanation(
                policy_version="t", zero_cost_mode=True, data_classification="internal",
                candidates=[], idempotency_key=request.idempotency_key,
            ),
        )  # fmt: skip


async def _queue_run(world: World, **overrides) -> JobContext:
    run_id = uuid4()
    run_input = {
        "product_id": str(world.product_a), "channel": "mastodon", "format": "post",
        "goal": "Announce the scheduler", "brief": None, "count": 1,
    } | overrides  # fmt: skip
    import json

    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            await session.execute(
                text(
                    "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                    "profile_version, product_id, input, requested_by_user_id, requester_issuer, "
                    "requester_subject, idempotency_key) VALUES (:id, :t, :w, 'content.writer', 1, "
                    ":p, CAST(:i AS jsonb), :u, :iss, :sub, :k)"
                ),
                {"id": run_id, "t": world.ta, "w": world.wa, "p": world.product_a,
                 "i": json.dumps(run_input), "u": world.owner, "iss": world.owner_id.issuer,
                 "sub": world.owner_id.subject, "k": f"run-{run_id}"},
            )  # fmt: skip
    return JobContext(
        uuid4(), world.ta, world.wa, "agent.run", 1, {"run_id": str(run_id)}, 1, world.sessions
    )


async def _run_row(world: World, context: JobContext):
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            return (
                await session.execute(
                    text("SELECT status, error_code, step_count FROM agent_runs WHERE id = :id"),
                    {"id": UUID(context.payload["run_id"])},
                )
            ).one()


@pytest.mark.asyncio
async def test_agent_run_creates_unsupported_claims_without_retrieval(world: World) -> None:
    context = await _queue_run(world)
    gateway = FakeGateway(
        [{"items": [{"body": "Meet the new scheduler.", "claims": [
            {"text": "It is fast", "evidence_chunk_ids": [str(uuid4())]}]}]}]
    )  # fmt: skip
    missing = SimpleNamespace()

    async def no_retrieval(*args, **kwargs):
        raise RuntimeError("retrieval unavailable")

    await execute_agent_run(context, gateway=gateway, services={"retriever": no_retrieval})
    row = await _run_row(world, context)
    assert (row.status, row.error_code) == ("succeeded", None) and row.step_count >= 3
    del missing
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            claims = (await session.execute(text("SELECT status FROM content_claims"))).all()
            assets = (
                await session.execute(
                    text("SELECT id FROM content_assets WHERE created_by_run = :r"),
                    {"r": UUID(context.payload["run_id"])},
                )
            ).all()
    assert [c.status for c in claims][-1] == "unsupported" and len(assets) == 1
    # redelivery never re-executes
    await execute_agent_run(context, gateway=FakeGateway([]))


@pytest.mark.asyncio
async def test_agent_run_fails_deterministically_on_invalid_output_and_stop(world: World) -> None:
    context = await _queue_run(world)
    gateway = FakeGateway([{"nope": 1}, {"still": "bad"}])
    await execute_agent_run(context, gateway=gateway)
    row = await _run_row(world, context)
    assert (row.status, row.error_code) == ("failed", "invalid_model_output")
    assert len(gateway.requests) == 2  # one bounded repair

    admin = create_async_engine(ADMIN_DATABASE_URL)
    async with admin.begin() as connection:
        await connection.execute(
            text(
                "INSERT INTO emergency_stops (id, tenant_id, capability, active, reason) "
                "VALUES (gen_random_uuid(), :t, 'ai', true, 'test')"
            ),
            {"t": world.ta},
        )
    stopped = await _queue_run(world)
    await execute_agent_run(stopped, gateway=FakeGateway([]))
    row = await _run_row(world, stopped)
    assert (row.status, row.error_code) == ("blocked", "emergency_stop")
    async with admin.begin() as connection:
        await connection.execute(
            text("UPDATE emergency_stops SET active = false WHERE tenant_id = :t"), {"t": world.ta}
        )
    await admin.dispose()


@pytest.mark.asyncio
async def test_agent_run_rows_are_scoped_to_their_tenant(world: World) -> None:
    context = await _queue_run(world)
    async with world.sessions() as session:
        async with tenant_transaction(session, world.tb, world.wb):
            visible = (
                await session.execute(
                    text("SELECT count(*) FROM agent_runs WHERE id = :id"),
                    {"id": UUID(context.payload["run_id"])},
                )
            ).scalar_one()
    assert visible == 0
