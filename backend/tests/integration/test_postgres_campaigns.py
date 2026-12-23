"""Live-PostgreSQL tests for campaigns, automation policies and the autonomous cycle.

Covers cross-tenant denial for every new table, the SECURITY DEFINER sweeper, the service/API
authorization matrix and the cycle's policy, pause and emergency-stop behaviour.
Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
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
from app.campaigns import service
from app.campaigns.cycle import CycleContext, run_cycle
from app.campaigns.director import run_marketing_director
from app.content import service as content_service
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.config import Settings
from app.core.jobs import JobContext
from app.core.tenancy import tenant_transaction

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL campaign test URLs are not configured",
)

RLS_TABLES = ("campaigns", "campaign_plans", "automation_policies", "campaign_cycles")
START = date.today()


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    admin: AsyncEngine
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    product_a: UUID
    product_b: UUID
    owner_a: IdentityPrincipal
    operator_a: IdentityPrincipal
    viewer_a: IdentityPrincipal
    owner_b: IdentityPrincipal
    owner_a_id: UUID

    @property
    def sessions(self) -> async_sessionmaker[AsyncSession]:
        return async_sessionmaker(self.engine, expire_on_commit=False)


def _identity(name: str, suffix: str) -> IdentityPrincipal:
    return IdentityPrincipal(
        subject=f"{name}-{suffix}",
        issuer="https://identity.example.test/realms/aura",
        audience="aura-api",
    )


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
    users = {k: uuid4() for k in ("owner_a", "operator_a", "viewer_a", "owner_b")}
    idents = {k: _identity(k, suffix) for k in users}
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
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id IS NULL"))
        for key, uid in users.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {"id": uid, "i": idents[key].issuer, "s": idents[key].subject,
                 "e": f"{uid}@example.test"},
            )  # fmt: skip
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"camp-a-{suffix}", "sb": f"camp-b-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for key, tenant, workspace, role in (
            ("owner_a", ta, wa, "owner"),
            ("operator_a", ta, wa, "operator"),
            ("viewer_a", ta, wa, "viewer"),
            ("owner_b", tb, wb, "owner"),
        ):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": users[key], "r": role},
            )
        for product, tenant, workspace in ((pa, ta, wa), (pb, tb, wb)):
            await c.execute(
                text(
                    "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                    "idempotency_key) VALUES (:id, :t, :w, 'prod', 'Product', 'active', :k)"
                ),
                {"id": product, "t": tenant, "w": workspace, "k": f"k-{product}"},
            )
        plan, version = uuid4(), uuid4()
        await c.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"camp-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO plan_versions (id, plan_id, version, status) "
                "VALUES (:id, :p, 1, 'active')"
            ),
            {"id": version, "p": plan},
        )
        await c.execute(
            text(
                "INSERT INTO entitlement_definitions (key, unit, description) VALUES "
                "('campaigns.active', 'campaign', 'Active campaigns') ON CONFLICT DO NOTHING"
            )
        )
        await c.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'campaigns.active', true, 'finite', 2)"
            ),
            {"v": version},
        )
        for tenant in (ta, tb):
            await c.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :t, :v, 'active', "
                    "now() - interval '1 day', now() + interval '30 days')"
                ),
                {"id": uuid4(), "t": tenant, "v": version},
            )
    engine = create_async_engine(APP_DATABASE_URL, pool_size=4, max_overflow=0)
    yield World(
        engine, admin, ta, tb, wa, wb, pa, pb, idents["owner_a"], idents["operator_a"],
        idents["viewer_a"], idents["owner_b"], users["owner_a"],
    )  # fmt: skip
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id IN (:a, :b)"),
                        {"a": ta, "b": tb})  # fmt: skip
    await engine.dispose()
    await admin.dispose()


def body(world: World, **overrides) -> dict:
    return {
        "product_id": world.product_a, "name": "Launch", "objective": "launch",
        "start_date": START, "end_date": None, "channels": ["mastodon"],
        "cadence": {"mastodon": 7}, "audience_notes": "devs", "key_messages": ["Open source"],
        "success_metrics": {"likes": 10}, "cycle_interval_minutes": 60, **overrides,
    }  # fmt: skip


async def create(world: World, key: str | None = None, **overrides) -> dict:
    async with world.sessions() as s:
        return await service.create_campaign(
            s, world.owner_a, world.ta, world.wa, body(world, **overrides), key or str(uuid4())
        )


async def activate(world: World, campaign_id: UUID, who=None) -> dict:
    async with world.sessions() as s:
        return await service.activate_campaign(
            s, who or world.owner_a, world.ta, world.wa, campaign_id, None, str(uuid4())
        )


async def set_level(world: World, campaign_id: UUID, level: str, **kw) -> dict:
    async with world.sessions() as s:
        current = await service.get_campaign(s, world.owner_a, world.ta, world.wa, campaign_id)
    data = {
        "autonomy_level": level, "daily_cap_per_channel": kw.get("cap", 3),
        "allowed_channels": kw.get("allowed", ["mastodon"]),
        "version": current["automation"]["version"],
    }  # fmt: skip
    async with world.sessions() as s:
        return await service.set_automation(
            s, world.owner_a, world.ta, world.wa, campaign_id, data, str(uuid4())
        )


async def tx_scalar(world: World, sql: str, **params):
    async with world.sessions() as s:
        async with tenant_transaction(s, world.ta, world.wa):
            return (await s.execute(text(sql), params)).scalar_one()


async def tx_exec(world: World, sql: str, **params) -> None:
    async with world.sessions() as s:
        async with tenant_transaction(s, world.ta, world.wa):
            await s.execute(text(sql), params)


# --------------------------------------------------------------------------- isolation
async def test_every_table_is_isolated_and_forced(world: World) -> None:
    created = await create(world)
    async with world.sessions() as s:
        flags = (
            await s.execute(
                text(
                    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class "
                    "WHERE relname = ANY(:n)"
                ),
                {"n": list(RLS_TABLES)},
            )
        ).all()
    assert len(flags) == len(RLS_TABLES) and all(f[1] and f[2] for f in flags)
    for table in RLS_TABLES:
        async with world.sessions() as s:  # runtime role, no tenant context: nothing visible
            await s.execute(text("SET LOCAL ROLE aura_runtime"))
            assert (await s.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one() == 0  # noqa: S608
        async with world.sessions() as s:
            async with tenant_transaction(s, world.tb, world.wb):
                count = (
                    await s.execute(
                        text(f"SELECT count(*) FROM {table} WHERE tenant_id = :t"),  # noqa: S608
                        {"t": world.ta},
                    )
                ).scalar_one()
                assert count == 0, table
    # tenant B cannot write rows owned by tenant A, nor reference its campaign
    async with world.sessions() as s:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(s, world.tb, world.wb):
                await s.execute(
                    text(
                        "INSERT INTO automation_policies (id, tenant_id, workspace_id, campaign_id)"
                        " VALUES (gen_random_uuid(), :t, :w, :c)"
                    ),
                    {"t": world.ta, "w": world.wa, "c": created["id"]},
                )


async def test_zero_budget_is_a_database_constraint(world: World) -> None:
    created = await create(world)
    async with world.sessions() as s:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(s, world.ta, world.wa):
                await s.execute(
                    text("UPDATE campaigns SET budget_cents = 100 WHERE id = :id"),
                    {"id": created["id"]},
                )


async def test_due_campaigns_returns_identifiers_only_and_only_active(world: World) -> None:
    draft = await create(world)
    active = await create(world)
    await activate(world, active["id"])
    async with world.sessions() as s:
        async with s.begin():
            await s.execute(text("SET LOCAL ROLE aura_runtime"))
            result = await s.execute(text("SELECT * FROM due_campaigns(1000)"))
            columns = list(result.keys())
            ids = {row.campaign_id for row in result.all()}
    assert columns == ["campaign_id", "tenant_id", "workspace_id", "interval_minutes"]
    assert active["id"] in ids and draft["id"] not in ids


# --------------------------------------------------------------------------- API / service
async def test_create_is_idempotent_and_scoped(world: World) -> None:
    first = await create(world, "same-key")
    again = await create(world, "same-key")
    assert first["id"] == again["id"] and first["status"] == "draft"
    assert first["budget_cents"] == 0 and first["automation"]["autonomy_level"] == "assisted"
    with pytest.raises(service.CampaignError) as conflict:
        await create(world, "same-key", name="Different")
    assert conflict.value.code == "idempotency_conflict"
    with pytest.raises(service.CampaignError) as foreign:  # product of tenant B
        await create(world, product_id=world.product_b)
    assert foreign.value.code == "product_not_found"


async def test_cross_tenant_and_role_denial(world: World) -> None:
    created = await create(world)
    cid = created["id"]
    async with world.sessions() as s:
        for call in (
            service.get_campaign(s, world.owner_b, world.ta, world.wa, cid),
            service.list_campaigns(s, world.owner_b, world.ta, world.wa, status=None, limit=5),
            service.get_performance(s, world.owner_b, world.ta, world.wa, cid),
            service.list_plan(s, world.owner_b, world.ta, world.wa, cid, None, None),
        ):
            with pytest.raises(AuthorizationDeniedError):
                await call
    async with world.sessions() as s:  # tenant B's own scope cannot see the campaign
        with pytest.raises(service.CampaignError) as missing:
            await service.get_campaign(s, world.owner_b, world.tb, world.wb, cid)
    assert missing.value.code == "campaign_not_found"
    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):  # viewer cannot write
            await service.create_campaign(
                s, world.viewer_a, world.ta, world.wa, body(world), str(uuid4())
            )
        assert (await service.list_campaigns(
            s, world.viewer_a, world.ta, world.wa, status="draft", limit=5
        ))  # fmt: skip
    for identity in (world.owner_b, world.viewer_a):
        async with world.sessions() as s:
            with pytest.raises((AuthorizationDeniedError, service.CampaignError)):
                await service.request_strategy(s, identity, world.ta, world.wa, cid, str(uuid4()))


async def test_autopilot_needs_automation_manage(world: World) -> None:
    created = await create(world)
    cid = created["id"]
    version = created["automation"]["version"]
    data = {"autonomy_level": "autopilot", "daily_cap_per_channel": 2,
            "allowed_channels": ["mastodon"], "version": version}  # fmt: skip
    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):  # operator has workspace:write only
            await service.set_automation(s, world.operator_a, world.ta, world.wa, cid, data, "k1")
    async with world.sessions() as s:  # operator may still choose assisted
        assisted = await service.set_automation(
            s, world.operator_a, world.ta, world.wa, cid,
            {**data, "autonomy_level": "assisted"}, "k2",
        )  # fmt: skip
    assert assisted["version"] == version + 1
    async with world.sessions() as s:
        with pytest.raises(service.CampaignError) as stale:
            await service.set_automation(s, world.owner_a, world.ta, world.wa, cid, data, "k3")
    assert stale.value.code == "version_conflict"
    done = await set_level(world, cid, "autopilot", cap=2)
    assert done["autonomy_level"] == "autopilot"
    with pytest.raises(service.CampaignError) as unknown_channel:
        await set_level(world, cid, "autopilot", allowed=["blog"])
    assert unknown_channel.value.code == "invalid_allowed_channels"
    # an operator cannot activate a campaign that runs on autopilot
    with pytest.raises(AuthorizationDeniedError):
        await activate(world, cid, who=world.operator_a)


async def test_lifecycle_versions_and_active_entitlement(world: World) -> None:
    ids = [(await create(world))["id"] for _ in range(3)]
    for cid in ids[:2]:
        assert (await activate(world, cid))["status"] == "active"
    with pytest.raises(service.CampaignError) as over:  # community limit stands at 2 in the test
        await activate(world, ids[2])
    assert over.value.code == "quota_exceeded"
    async with world.sessions() as s:
        paused = await service.pause_campaign(
            s, world.owner_a, world.ta, world.wa, ids[0], None, str(uuid4())
        )
    assert paused["status"] == "paused" and paused["paused_reason"] == "manual"
    assert (await activate(world, ids[2]))["status"] == "active"
    async with world.sessions() as s:
        current = await service.get_campaign(s, world.owner_a, world.ta, world.wa, ids[1])
        with pytest.raises(service.CampaignError) as stale:
            await service.update_campaign(
                s, world.owner_a, world.ta, world.wa, ids[1], {"name": "x"},
                current["version"] - 1, str(uuid4()),
            )  # fmt: skip
        assert stale.value.code == "version_conflict"
        updated = await service.update_campaign(
            s, world.owner_a, world.ta, world.wa, ids[1], {"name": "Renamed"},
            current["version"], "patch-key",
        )  # fmt: skip
        replay = await service.update_campaign(
            s, world.owner_a, world.ta, world.wa, ids[1], {"name": "Renamed"},
            current["version"], "patch-key",
        )  # fmt: skip
    assert updated["name"] == "Renamed" and replay["version"] == updated["version"]
    async with world.sessions() as s:
        dated = await service.update_campaign(
            s, world.owner_a, world.ta, world.wa, ids[1],
            {"end_date": updated["start_date"], "audience_notes": "founders"},
            updated["version"], str(uuid4()),
        )  # fmt: skip
        assert dated["end_date"] is not None and dated["audience_notes"] == "founders"
        cleared = await service.update_campaign(
            s, world.owner_a, world.ta, world.wa, ids[1],
            {"end_date": None, "audience_notes": None, "name": None},
            dated["version"], str(uuid4()),
        )  # fmt: skip
    # explicit null clears optional fields but never blanks a required one
    assert cleared["end_date"] is None and cleared["audience_notes"] is None
    assert cleared["name"] == "Renamed"


async def test_plan_slots_can_be_skipped_and_rescheduled_but_not_collide(world: World) -> None:
    created = await create(world)
    cid = created["id"]
    async with world.sessions() as s:
        async with tenant_transaction(s, world.ta, world.wa):
            assert await service.top_up_slots(s, world.ta, world.wa, cid) > 0
        async with tenant_transaction(s, world.ta, world.wa):
            assert await service.top_up_slots(s, world.ta, world.wa, cid) == 0  # idempotent
    async with world.sessions() as s:
        plan = await service.list_plan(s, world.owner_a, world.ta, world.wa, cid, None, None)
    first, second = plan[0], plan[1]
    async with world.sessions() as s:
        skipped = await service.update_slot(
            s, world.owner_a, world.ta, world.wa, cid, first["id"], action="skip",
            planned_at=None, version=first["version"], key="skip-1",
        )  # fmt: skip
    assert skipped["status"] == "skipped"
    async with world.sessions() as s:
        with pytest.raises(service.CampaignError) as collide:
            await service.update_slot(
                s, world.owner_a, world.ta, world.wa, cid, second["id"], action="reschedule",
                planned_at=first["planned_at"], version=second["version"],
                key="re-1",
            )  # fmt: skip
        assert collide.value.code == "slot_conflict"
    async with world.sessions() as s:
        with pytest.raises(AuthorizationDeniedError):
            await service.update_slot(
                s, world.viewer_a, world.ta, world.wa, cid, second["id"], action="skip",
                planned_at=None, version=second["version"], key="v-1",
            )  # fmt: skip


# --------------------------------------------------------------------------- cycle
class Harness:
    """Fake Content Agent and publishing so the cycle runs without network or models."""

    def __init__(self, world: World, *, qa: str = "pass", fail_generation: bool = False) -> None:
        self.world, self.qa, self.fail = world, qa, fail_generation
        self.generated: list[str] = []
        self.published: list[UUID] = []
        self.clock = datetime.now(UTC)
        self.n = 0

    async def generate(self, session, identity, t, w, product_id, request, key) -> UUID:
        if self.fail:
            raise service.CampaignError("generation_unavailable")
        run_id = uuid4()
        self.generated.append(key)
        async with self.world.sessions() as s:
            async with tenant_transaction(s, t, w):
                await s.execute(
                    text(
                        "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                        "profile_version, product_id, input, status, requested_by_user_id, "
                        "requester_issuer, requester_subject, idempotency_key) VALUES (:id, :t, "
                        ":w, 'content.writer', 1, :p, '{}'::jsonb, 'succeeded', :u, 'i', 's', :k)"
                    ),
                    {"id": run_id, "t": t, "w": w, "p": product_id, "u": self.world.owner_a_id,
                     "k": f"content-generate:{key}"},
                )  # fmt: skip
                await content_service.create_agent_asset(
                    s, tenant_id=t, workspace_id=w, actor_user_id=self.world.owner_a_id,
                    product_id=product_id, channel=request["channel"], format=request["format"],
                    title=None, body=f"Post number {self.n} about open source", claims=[
                        content_service.DraftClaim(
                            "It is open source",
                            "supported",
                            (content_service.DraftEvidence(uuid4(), None, "open source"),),
                        )
                    ], run_id=run_id, index=0,
                )  # fmt: skip
        self.n += 1
        return run_id

    async def publish(self, session, identity, t, w, content_id, channel_id, at, key):
        self.published.append(content_id)
        return SimpleNamespace(id=uuid4())

    async def cycle(self, campaign_id: UUID, **settings) -> dict:
        self.clock += timedelta(hours=2)  # beyond the 60-minute lease
        return await run_cycle(
            CycleContext(
                session_factory=self.world.sessions,
                settings=Settings(_env_file=None, **settings),
                tenant_id=self.world.ta,
                workspace_id=self.world.wa,
                campaign_id=campaign_id,
                cycle_key=f"test:{uuid4()}",
                generate=self.generate,
                publish=self.publish,
                now=self.clock,
            )  # fmt: skip
        )

    async def set_qa(self, status: str) -> None:
        await tx_exec(
            self.world,
            "UPDATE content_assets SET qa_status = :q WHERE tenant_id = :t",
            q=status, t=self.world.ta,
        )  # fmt: skip


async def add_channel(world: World) -> None:
    await tx_exec(
        world,
        "INSERT INTO channel_connections (id, tenant_id, workspace_id, provider, display_name, "
        "account_handle, account_id, instance_url, status, created_by) VALUES (gen_random_uuid(), "
        ":t, :w, 'mastodon', 'M', 'a@x', 'a1', 'https://m.example', 'active', :u)",
        t=world.ta, w=world.wa, u=world.owner_a_id,
    )  # fmt: skip


async def slot_statuses(world: World, cid: UUID) -> list[str]:
    async with world.sessions() as s:
        plan = await service.list_plan(s, world.owner_a, world.ta, world.wa, cid, None, None)
    return [p["status"] for p in plan]


async def test_assisted_cycle_drafts_and_submits_but_never_approves(world: World) -> None:
    cid = (await create(world))["id"]
    await activate(world, cid)
    h = Harness(world)
    await h.cycle(cid)  # slots created, up to 3 drafts started
    assert len(h.generated) == 3
    await h.cycle(cid)  # runs reconciled -> drafted
    assert (await slot_statuses(world, cid)).count("drafted") == 3
    await h.set_qa("pass")
    await h.cycle(cid)
    assert (
        await tx_scalar(world, "SELECT count(*) FROM content_assets WHERE status = 'in_review'")
        == 3
    )
    assert await tx_scalar(world, "SELECT count(*) FROM approvals") == 0
    assert h.published == []


async def test_autopilot_approves_and_schedules_only_when_policy_allows(world: World) -> None:
    await add_channel(world)
    cid = (await create(world))["id"]
    await set_level(world, cid, "autopilot", cap=2, allowed=["mastodon"])
    await activate(world, cid)
    h = Harness(world)
    await h.cycle(cid)
    await h.cycle(cid)
    await h.set_qa("pass")
    await h.cycle(cid)  # submit + auto-approve
    assert (
        await tx_scalar(
            world, "SELECT count(*) FROM approvals WHERE actor_display = 'system:autopilot'"
        )
        == 3
    )
    assert (
        await tx_scalar(
            world,
            "SELECT count(*) FROM policy_decisions WHERE decision = 'allow' "
            "AND policy_version LIKE 'campaign-autopilot%'",
        )
        == 3
    )
    assert (
        await tx_scalar(
            world, "SELECT count(*) FROM audit_events WHERE action = 'content.approved'"
        )
        == 3
    )
    await h.cycle(cid)  # schedule approved items through the publishing service
    assert len(h.published) == 3
    assert (await slot_statuses(world, cid)).count("scheduled") == 3


async def test_autopilot_denies_warn_unlisted_channel_and_cap(world: World) -> None:
    cid = (await create(world))["id"]
    await set_level(world, cid, "autopilot", cap=3, allowed=[])  # nothing allow-listed
    await activate(world, cid)
    h = Harness(world)
    await h.cycle(cid)
    await h.cycle(cid)
    await h.set_qa("pass")
    summary = (await h.cycle(cid))["summary"]
    assert summary.get("autopilot_denied") == 3 and "auto_approved" not in summary
    assert await tx_scalar(world, "SELECT count(*) FROM approvals") == 0
    reasons = await tx_scalar(
        world, "SELECT reasons::text FROM policy_decisions WHERE decision = 'deny' LIMIT 1"
    )
    assert "channel_not_allow_listed" in reasons
    await h.set_qa("warn")  # warn is never auto-approved either
    await set_level(world, cid, "autopilot", cap=3, allowed=["mastodon"])
    summary = (await h.cycle(cid))["summary"]
    assert "auto_approved" not in summary
    await h.set_qa("pass")
    await set_level(world, cid, "autopilot", cap=0, allowed=["mastodon"])
    summary = (await h.cycle(cid))["summary"]
    assert "auto_approved" not in summary  # daily cap of zero


async def test_qa_failures_above_threshold_pause_the_campaign(world: World) -> None:
    cid = (await create(world))["id"]
    await activate(world, cid)
    h = Harness(world)
    await h.cycle(cid)
    await h.cycle(cid)
    await h.set_qa("fail")
    result = await h.cycle(cid)
    assert result["paused_reason"] == "qa_fail_threshold"
    async with world.sessions() as s:
        paused = await service.get_campaign(s, world.owner_a, world.ta, world.wa, cid)
    assert paused["status"] == "paused" and paused["paused_reason"] == "qa_fail_threshold"
    assert (
        await tx_scalar(
            world, "SELECT count(*) FROM audit_events WHERE action = 'campaign.auto_paused'"
        )
        == 1
    )
    assert (await h.cycle(cid))["reason"] == "not_active"  # a paused campaign does nothing


async def test_repeated_failures_auto_pause(world: World) -> None:
    cid = (await create(world))["id"]
    await activate(world, cid)
    h = Harness(world, fail_generation=True)
    results = [await h.cycle(cid) for _ in range(3)]
    assert results[-1]["paused_reason"] == "repeated_failures"


async def test_emergency_stop_blocks_drafting_and_cycles_are_idempotent(world: World) -> None:
    cid = (await create(world))["id"]
    await activate(world, cid)
    async with world.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO emergency_stops (id, tenant_id, capability, reason, engaged_by) "
                "VALUES (gen_random_uuid(), :t, 'ai', 'test', :u)"
            ),
            {"t": world.ta, "u": world.owner_a_id},
        )
    h = Harness(world)
    result = await h.cycle(cid)
    assert result["summary"]["ai_stopped"] == 1 and h.generated == []
    async with world.admin.begin() as c:
        await c.execute(text("DELETE FROM emergency_stops WHERE tenant_id = :t"), {"t": world.ta})
    fixed = SimpleNamespace(key="fixed-cycle")
    cx = CycleContext(
        session_factory=world.sessions, settings=Settings(_env_file=None),
        tenant_id=world.ta, workspace_id=world.wa, campaign_id=cid, cycle_key=fixed.key,
        generate=h.generate, publish=h.publish, now=h.clock + timedelta(hours=5),
    )  # fmt: skip
    first = await run_cycle(cx)
    assert first["outcome"] == "completed"
    again = await run_cycle(cx)
    assert again["reason"] in {"replayed_cycle", "not_due"}
    assert len(h.generated) == 3  # not re-drafted by the replay


async def test_cycle_for_another_tenant_cannot_touch_the_campaign(world: World) -> None:
    cid = (await create(world))["id"]
    await activate(world, cid)
    h = Harness(world)
    result = await run_cycle(
        CycleContext(
            session_factory=world.sessions,
            settings=Settings(_env_file=None),
            tenant_id=world.tb,
            workspace_id=world.wb,
            campaign_id=cid,
            cycle_key="x",
            generate=h.generate,
            publish=h.publish,
        )  # fmt: skip
    )
    assert result == {"outcome": "skipped", "reason": "campaign_not_found"}
    assert h.generated == []


async def test_performance_aggregates_metric_observations_only(world: World) -> None:
    cid = (await create(world))["id"]
    async with world.sessions() as s:
        empty = await service.get_performance(s, world.owner_a, world.ta, world.wa, cid)
    assert empty["data_sufficient"] is False and empty["totals"]["posts"] == 0


# --------------------------------------------------------------------------- strategy
class FakeGateway:
    def __init__(self, output: dict) -> None:
        self.output = output
        self.requests = 0

    async def generate(self, session, identity, request):
        self.requests += 1
        return SimpleNamespace(
            json_output=self.output, text=None, model="fake", request_id=uuid4(),
            usage=SimpleNamespace(input_tokens=1, output_tokens=1),
        )  # fmt: skip


async def test_strategy_run_persists_proposal_and_never_claims_data(world: World) -> None:
    cid = (await create(world, cadence={}, key_messages=[]))["id"]
    key = str(uuid4())
    async with world.sessions() as s:
        run_id = await service.request_strategy(s, world.owner_a, world.ta, world.wa, cid, key)
    async with world.sessions() as s:
        assert run_id == await service.request_strategy(
            s, world.owner_a, world.ta, world.wa, cid, key
        )
    output = {
        "key_messages": ["Open source and self-hostable"],
        "themes": [{"name": "Docs", "rationale": "Developers read docs"}],
        "cadence": {"mastodon": 3, "bluesky": 4},  # bluesky is not a campaign channel
        "data_assessment": {"sufficient": True, "notes": "claims plenty of data"},
    }

    async def retriever(*args, **kwargs):
        return []

    context = JobContext(
        job_id=uuid4(), tenant_id=world.ta, workspace_id=world.wa, job_type="agent.run",
        payload_version=1, payload={"run_id": str(run_id)}, attempt=1,
        session_factory=world.sessions,
    )  # fmt: skip
    await execute_agent_run(
        context, gateway=FakeGateway(output), services={"retriever": retriever},
        implementations={"marketing.director": run_marketing_director},
    )  # fmt: skip
    assert await tx_scalar(world, "SELECT status FROM agent_runs WHERE id = :id", id=run_id) == (
        "succeeded"
    )
    async with world.sessions() as s:
        campaign = await service.get_campaign(s, world.owner_a, world.ta, world.wa, cid)
    strategy = campaign["strategy"]
    assert (
        strategy["data_assessment"]["sufficient"] is False
    )  # decided from observations, not the model
    assert strategy["cadence"] == {"mastodon": 3}
    assert campaign["cadence"] == {"mastodon": 3} and campaign["themes"][0]["name"] == "Docs"
    assert campaign["plan"], "plan slots are generated from the strategy"
    assert (
        await tx_scalar(world, "SELECT count(*) FROM agent_steps WHERE run_id = :id", id=run_id)
        >= 4
    )
    assert json.dumps(strategy)  # serializable, no secrets or prompts stored
