# ruff: noqa: E501, S105, S106, S608
"""Live-PostgreSQL tests for experiments: CRUD, lifecycle, results on seeded events, RLS, roles.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""

import asyncio
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import Request
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api.deps import request_identity
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.database import get_database_session
from app.core.entitlements import IdempotencyConflictError
from app.core.tenancy import tenant_transaction
from app.experiments import service

ADMIN_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")
pytestmark = pytest.mark.skipif(
    not ADMIN_URL or not APP_URL, reason="PostgreSQL experiment test URLs are not configured"
)
ISSUER = "https://identity.example.test/realms/aura"


@dataclass
class Env:
    engine: object
    admin: object
    http: httpx.AsyncClient
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    product_a: UUID
    users: dict[str, IdentityPrincipal]

    @property
    def factory(self):
        return async_sessionmaker(self.engine, expire_on_commit=False)

    @property
    def owner(self) -> IdentityPrincipal:
        return self.users["owner"]

    @property
    def viewer(self) -> IdentityPrincipal:
        return self.users["viewer"]

    def base(self, tenant: UUID | None = None, workspace: UUID | None = None) -> str:
        return f"/api/v1/tenants/{tenant or self.ta}/workspaces/{workspace or self.wa}/experiments"


@pytest_asyncio.fixture
async def env() -> AsyncIterator[Env]:
    assert ADMIN_URL and APP_URL
    process = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable,
        "-m",
        "alembic",
        "-c",
        "alembic.ini",
        "upgrade",
        "head",
        cwd=Path(__file__).parents[2],
        env={**os.environ, "AURA_MIGRATION_DATABASE_URL": ADMIN_URL},
    )
    assert await process.wait() == 0
    admin = create_async_engine(ADMIN_URL)
    ta, tb, wa, wb, product = (uuid4() for _ in range(5))
    ids = {name: uuid4() for name in ("owner", "viewer", "owner_b")}
    suffix = uuid4().hex[:8]
    users = {
        name: IdentityPrincipal(subject=f"{name}-{suffix}", issuer=ISSUER, audience="aura-api")
        for name in ids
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
        for name, user_id in ids.items():
            await c.execute(
                text(
                    "INSERT INTO platform_users (id, identity_issuer, identity_subject, "
                    "email_normalized, display_name) VALUES (:id, :i, :s, :e, 'U')"
                ),
                {
                    "id": user_id,
                    "i": ISSUER,
                    "s": users[name].subject,
                    "e": f"{user_id}@x.test",
                },
            )
        await c.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'A'), (:b, :sb, 'B')"
            ),
            {"a": ta, "b": tb, "sa": f"ex-a-{suffix}", "sb": f"ex-b-{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO workspaces (id, tenant_id, slug, name) VALUES "
                "(:wa, :a, 'main', 'A'), (:wb, :b, 'main', 'B')"
            ),
            {"wa": wa, "wb": wb, "a": ta, "b": tb},
        )
        for name, tenant, workspace, role in (
            ("owner", ta, wa, "owner"),
            ("viewer", ta, wa, "viewer"),
            ("owner_b", tb, wb, "owner"),
        ):
            await c.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :t, :w, :u, 'active', :r)"
                ),
                {"id": uuid4(), "t": tenant, "w": workspace, "u": ids[name], "r": role},
            )
        await c.execute(
            text(
                "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                "idempotency_key) VALUES (:id, :t, :w, 'prod', 'P', 'active', :k)"
            ),
            {"id": product, "t": ta, "w": wa, "k": f"k-{suffix}"},
        )
    engine = create_async_engine(APP_URL, pool_size=6, max_overflow=4)
    sessions = async_sessionmaker(engine, expire_on_commit=False)

    from app.main import app

    async def session_override() -> AsyncIterator[AsyncSession]:
        async with sessions() as session:
            yield session

    async def identity_override(request: Request) -> IdentityPrincipal:
        return users[request.headers["x-test-user"]]

    app.dependency_overrides[get_database_session] = session_override
    app.dependency_overrides[request_identity] = identity_override
    http = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver", timeout=60
    )
    yield Env(engine, admin, http, ta, tb, wa, wb, product, users)
    app.dependency_overrides.pop(get_database_session, None)
    app.dependency_overrides.pop(request_identity, None)
    await http.aclose()
    async with admin.begin() as c:
        await c.execute(text("DELETE FROM organizations WHERE id IN (:a, :b)"), {"a": ta, "b": tb})
        await c.execute(
            text("DELETE FROM platform_users WHERE id = ANY(:ids)"), {"ids": list(ids.values())}
        )
    await engine.dispose()
    await admin.dispose()


# --- seeding helpers (admin connection, bypasses RLS like a migration owner) -------------------


async def seed_link(
    env: Env, tenant: UUID, workspace: UUID, *, clicks: int, slug: str | None = None, at=None
):
    link_id, slug = uuid4(), slug or uuid4().hex[:10]
    async with env.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO tracked_links (id, tenant_id, workspace_id, slug, label, "
                "destination_url, idempotency_key, created_by) VALUES (:id, :t, :w, :s, :l, "
                "'https://dest.example/', :k, (SELECT id FROM platform_users LIMIT 1))"
            ),
            {"id": link_id, "t": tenant, "w": workspace, "s": slug, "l": f"Link {slug}", "k": slug},
        )
        if clicks:
            await c.execute(
                text(
                    "INSERT INTO tracked_link_clicks (tenant_id, workspace_id, link_id, clicked_at) "
                    "SELECT :t, :w, :l, :at FROM generate_series(1, :n)"
                ),
                {
                    "t": tenant,
                    "w": workspace,
                    "l": link_id,
                    "n": clicks,
                    "at": at or datetime.now(UTC) - timedelta(minutes=30),
                },
            )
    return link_id, slug


async def seed_email(env: Env, *, sent: int, clicked: int, tracking: bool = True) -> UUID:
    suffix = uuid4().hex[:8]
    list_id, campaign_id = uuid4(), uuid4()
    async with env.admin.begin() as c:
        await c.execute(
            text(
                "INSERT INTO email_settings (id, tenant_id, workspace_id, tracking_enabled) "
                "VALUES (:id, :t, :w, :tr) ON CONFLICT (tenant_id, workspace_id) DO UPDATE "
                "SET tracking_enabled = :tr"
            ),
            {"id": uuid4(), "t": env.ta, "w": env.wa, "tr": tracking},
        )
        await c.execute(
            text(
                "INSERT INTO email_lists (id, tenant_id, workspace_id, name, idempotency_key) "
                "VALUES (:id, :t, :w, :n, :k)"
            ),
            {"id": list_id, "t": env.ta, "w": env.wa, "n": f"L{suffix}", "k": f"l{suffix}"},
        )
        await c.execute(
            text(
                "INSERT INTO email_campaigns (id, tenant_id, workspace_id, name, subject, "
                "body_text, list_id, status, created_by, idempotency_key) VALUES (:id, :t, :w, "
                "'C', 'S', 'B', :l, 'sent', (SELECT id FROM platform_users LIMIT 1), :k)"
            ),
            {"id": campaign_id, "t": env.ta, "w": env.wa, "l": list_id, "k": f"c{suffix}"},
        )
        for i in range(sent):
            contact, message = uuid4(), uuid4()
            await c.execute(
                text(
                    "INSERT INTO contacts (id, tenant_id, workspace_id, email, email_hash, source) "
                    "VALUES (:id, :t, :w, :e, :h, 'manual')"
                ),
                {
                    "id": contact,
                    "t": env.ta,
                    "w": env.wa,
                    "e": f"{i}-{suffix}@x.test",
                    "h": f"{i}{suffix}{uuid4().hex}",
                },
            )
            await c.execute(
                text(
                    "INSERT INTO email_messages (id, tenant_id, workspace_id, campaign_id, "
                    "contact_id, status, sent_at) VALUES (:id, :t, :w, :c, :ct, 'sent', :at)"
                ),
                {
                    "id": message,
                    "t": env.ta,
                    "w": env.wa,
                    "c": campaign_id,
                    "ct": contact,
                    "at": datetime.now(UTC) - timedelta(minutes=30),
                },
            )
            if i < clicked:
                await c.execute(
                    text(
                        "INSERT INTO email_events (id, tenant_id, workspace_id, message_id, type, "
                        "occurred_at) VALUES (:id, :t, :w, :m, 'click', :at)"
                    ),
                    {
                        "id": uuid4(),
                        "t": env.ta,
                        "w": env.wa,
                        "m": message,
                        "at": datetime.now(UTC) - timedelta(minutes=20),
                    },
                )
    return campaign_id


def definition(variants, metric="link_clicks", **overrides):
    now = datetime.now(UTC)
    fields = {
        "name": "Message test",
        "hypothesis": "A direct headline drives more clicks",
        "product_id": None,
        "metric": metric,
        "goal_name": None,
        "alpha": 0.05,
        "min_sample": 50,
        "stop_rule": "end_date",
        "starts_at": now - timedelta(hours=2),
        "ends_at": now + timedelta(days=2),
    }
    fields.update(overrides)
    return fields, variants


def two_links(a, b, kind="tracked_link"):
    return [
        {"name": "Control", "is_control": True, "artifact_kind": kind, "artifact_id": a},
        {"name": "Variant B", "is_control": False, "artifact_kind": kind, "artifact_id": b},
    ]


async def create(
    env: Env, fields, variants, key="exp-1", identity=None, tenant=None, workspace=None
):
    async with AsyncSession(env.engine) as session:
        return await service.create_experiment(
            session,
            identity or env.owner,
            tenant or env.ta,
            workspace or env.wa,
            fields=fields,
            variants=variants,
            idempotency_key=key,
        )


async def prepared(env: Env, a_clicks=100, b_clicks=180, key="exp-1", **overrides):
    a, _ = await seed_link(env, env.ta, env.wa, clicks=a_clicks)
    b, _ = await seed_link(env, env.ta, env.wa, clicks=b_clicks)
    fields, variants = definition(two_links(a, b), **overrides)
    view, _ = await create(env, fields, variants, key=key)
    return view, (a, b)


async def audit_actions(env: Env) -> list[str]:
    async with env.admin.begin() as c:
        rows = await c.execute(
            text(
                "SELECT action FROM audit_events WHERE tenant_id = :t AND action LIKE 'experiment.%'"
            ),
            {"t": env.ta},
        )
        return [r.action for r in rows]


# --- tests -------------------------------------------------------------------------------------


async def test_crud_idempotency_roles_and_validation(env: Env) -> None:
    view, (a, b) = await prepared(env)
    assert view["status"] == "draft" and len(view["variants"]) == 2
    assert view["variants"][0]["artifact_label"].startswith("Link ")
    fields, variants = definition(two_links(a, b))
    again, replay = await create(env, fields, variants)
    assert replay is True and again["id"] == view["id"]
    changed, variants2 = definition(two_links(a, b), name="Different")
    with pytest.raises(IdempotencyConflictError):
        await create(env, changed, variants2)
    async with AsyncSession(env.engine) as session:
        # viewer: read only
        with pytest.raises(AuthorizationDeniedError):
            await create(env, fields, variants, key="viewer", identity=env.viewer)
        assert (await service.get_experiment(session, env.viewer, env.ta, env.wa, view["id"]))[
            "id"
        ] == view["id"]
        assert len(await service.list_experiments(session, env.viewer, env.ta, env.wa)) == 1
        with pytest.raises(AuthorizationDeniedError):
            await service.start_experiment(
                session, env.viewer, env.ta, env.wa, view["id"], idempotency_key="v"
            )
        # unknown artifact / product / bad metric pairing
        bad, bad_variants = definition(two_links(a, uuid4()))
        with pytest.raises(service.ExperimentError) as caught:
            await create(env, bad, bad_variants, key="missing-artifact")
        assert caught.value.code == "artifact_not_found"
        bad, bad_variants = definition(two_links(a, b), product_id=uuid4())
        with pytest.raises(service.ExperimentError) as caught:
            await create(env, bad, bad_variants, key="missing-product")
        assert caught.value.code == "product_not_found"
        # draft edit with version check, replay by key, then frozen once running
        updated, _ = await service.update_experiment(
            session, env.owner, env.ta, env.wa, view["id"], version=1,
            changes={"name": "Renamed", "product_id": env.product_a}, variants=None, idempotency_key="u1",
        )  # fmt: skip
        assert (
            updated["name"] == "Renamed"
            and updated["version"] == 2
            and updated["product_id"] == env.product_a
        )
        _, replay = await service.update_experiment(
            session, env.owner, env.ta, env.wa, view["id"], version=1,
            changes={"name": "Renamed"}, variants=None, idempotency_key="u1",
        )  # fmt: skip
        assert replay is True
        with pytest.raises(service.ExperimentError) as caught:
            await service.update_experiment(
                session, env.owner, env.ta, env.wa, view["id"], version=1,
                changes={"name": "X"}, variants=None, idempotency_key="u2",
            )  # fmt: skip
        assert caught.value.code == "version_conflict"
        started, _ = await service.start_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s1"
        )
        assert started["status"] == "running" and started["started_at"] is not None
        _, replay = await service.start_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s1"
        )
        assert replay is True
        with pytest.raises(service.ExperimentError) as caught:
            await service.update_experiment(
                session, env.owner, env.ta, env.wa, view["id"], version=started["version"],
                changes={"name": "Tuned"}, variants=None, idempotency_key="u3",
            )  # fmt: skip
        assert caught.value.code == "experiment_not_editable"
        with pytest.raises(service.ExperimentError) as caught:
            await service.delete_experiment(
                session, env.owner, env.ta, env.wa, view["id"], idempotency_key="d"
            )
        assert caught.value.code == "experiment_not_deletable"
        with pytest.raises(service.ExperimentError) as caught:
            await service.start_experiment(
                session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s2"
            )
        assert caught.value.code == "invalid_transition"
    actions = await audit_actions(env)
    assert {"experiment.create", "experiment.update", "experiment.start"} <= set(actions)


async def test_draft_delete_and_variant_replacement(env: Env) -> None:
    view, (a, b) = await prepared(env)
    c, _ = await seed_link(env, env.ta, env.wa, clicks=0)
    async with AsyncSession(env.engine) as session:
        changed, _ = await service.update_experiment(
            session, env.owner, env.ta, env.wa, view["id"], version=1, changes={},
            variants=[*two_links(a, b), {"name": "Variant C", "is_control": False, "artifact_kind": "tracked_link", "artifact_id": c}],
            idempotency_key="v3",
        )  # fmt: skip
        assert len(changed["variants"]) == 3
        assert await service.delete_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="d1"
        )
        assert not await service.delete_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="d2"
        )
    async with env.admin.begin() as conn:
        left = (
            await conn.execute(
                text("SELECT count(*) FROM experiment_variants WHERE experiment_id = :e"),
                {"e": view["id"]},
            )
        ).scalar_one()
    assert left == 0


async def test_link_click_results_lifecycle_and_frozen_decision(env: Env) -> None:
    view, (a, b) = await prepared(env, a_clicks=100, b_clicks=180)
    experiment_id = view["id"]
    async with AsyncSession(env.engine) as session:
        draft = await service.get_results(session, env.owner, env.ta, env.wa, experiment_id)
        assert draft["result"] is None
        await service.start_experiment(
            session, env.owner, env.ta, env.wa, experiment_id, idempotency_key="s"
        )
        live = await service.get_results(session, env.owner, env.ta, env.wa, experiment_id)
        result = live["result"]
        assert live["frozen"] is False
        assert [arm["count"] for arm in result["arms"]] == [100, 180]
        assert result["comparisons"][0]["status"] == "significantly_better"
        # significant already, but the end date has not been reached: no winner declared
        assert result["verdict"] == "in_progress" and result["winner_variant_id"] is None
        # the beat leaves it running until the stopping condition is met
        assert (
            await service.evaluate_experiment(session, env.ta, env.wa, experiment_id) == "running"
        )
        # cannot conclude a running experiment
        with pytest.raises(service.ExperimentError):
            await service.conclude_experiment(
                session, env.owner, env.ta, env.wa, experiment_id, decision="inconclusive",
                note="Trying to conclude early", idempotency_key="c0",
            )  # fmt: skip
        ends = view["ends_at"]
        assert (
            await service.evaluate_experiment(
                session, env.ta, env.wa, experiment_id, now=ends + timedelta(minutes=1)
            )
            == "ready_to_conclude"
        )
        # more clicks after readiness must not change the frozen decision
        await seed_link(env, env.ta, env.wa, clicks=0)
        async with env.admin.begin() as conn:
            await conn.execute(
                text(
                    "INSERT INTO tracked_link_clicks (tenant_id, workspace_id, link_id, clicked_at) SELECT :t, :w, :l, now() - interval '5 minutes' FROM generate_series(1, 500)"
                ),
                {"t": env.ta, "w": env.wa, "l": a},
            )
        assert (
            await service.evaluate_experiment(session, env.ta, env.wa, experiment_id)
            == "ready_to_conclude"
        )  # idempotent
        frozen = await service.get_results(session, env.owner, env.ta, env.wa, experiment_id)
        assert frozen["frozen"] is True and frozen["status"] == "ready_to_conclude"
        assert frozen["result"]["verdict"] == "winner"
        assert [arm["count"] for arm in frozen["result"]["arms"]] == [100, 180]
        assert frozen["result"]["winner_variant_id"] == str(view["variants"][1]["id"])
        assert frozen["result"]["stop_condition"]["reason"] == "end_date_reached"
        concluded, _ = await service.conclude_experiment(
            session, env.owner, env.ta, env.wa, experiment_id, decision="adopt_winner",
            note="Variant B headline adopted for the next send", idempotency_key="c1",
        )  # fmt: skip
        assert concluded["status"] == "concluded"
        assert concluded["conclusion_variant_id"] == view["variants"][1]["id"]
        assert concluded["conclusion_note"].startswith("Variant B")
        with pytest.raises(service.ExperimentError) as caught:
            await service.stop_experiment(
                session, env.owner, env.ta, env.wa, experiment_id, idempotency_key="x"
            )
        assert caught.value.code == "invalid_transition"
    actions = await audit_actions(env)
    assert {"experiment.ready_to_conclude", "experiment.conclude"} <= set(actions)


async def test_beat_sweep_marks_ready_and_never_declares_winner_on_thin_data(env: Env) -> None:
    thin, _ = await prepared(env, a_clicks=5, b_clicks=9, key="thin", min_sample=50)
    async with AsyncSession(env.engine) as session:
        await service.start_experiment(
            session, env.owner, env.ta, env.wa, thin["id"], idempotency_key="s"
        )
        # fast-forward the clock by moving the experiment window into the past (admin only)
    async with env.admin.begin() as conn:
        await conn.execute(
            text(
                "UPDATE experiments SET "
                "starts_at = now() - interval '3 hours', ends_at = now() - interval '1 minute' "
                "WHERE id = :id"
            ),
            {"id": thin["id"]},
        )
    ready = await service.sweep_experiments(env.factory)
    assert ready >= 1
    async with AsyncSession(env.engine) as session:
        stored = await service.get_experiment(session, env.owner, env.ta, env.wa, thin["id"])
        assert (
            stored["status"] == "ready_to_conclude" and stored["ready_reason"] == "end_date_reached"
        )
        results = await service.get_results(session, env.owner, env.ta, env.wa, thin["id"])
        assert results["result"]["verdict"] == "insufficient_data"
        assert results["result"]["winner_variant_id"] is None
        # a winner cannot be adopted from insufficient data
        with pytest.raises(service.ExperimentError) as caught:
            await service.conclude_experiment(
                session, env.owner, env.ta, env.wa, thin["id"], decision="adopt_winner",
                note="Attempting to adopt anyway", idempotency_key="c",
            )  # fmt: skip
        assert caught.value.code == "no_significant_winner"
        done, _ = await service.conclude_experiment(
            session, env.owner, env.ta, env.wa, thin["id"], decision="inconclusive",
            note="Not enough clicks to decide anything", idempotency_key="c2",
        )  # fmt: skip
        assert (
            done["conclusion_decision"] == "inconclusive" and done["conclusion_variant_id"] is None
        )


async def test_manual_stop_before_condition_gives_stopped_early(env: Env) -> None:
    view, _ = await prepared(env, a_clicks=100, b_clicks=180, key="stop")
    async with AsyncSession(env.engine) as session:
        await service.start_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s"
        )
        stopped, _ = await service.stop_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="x"
        )
        assert stopped["status"] == "stopped" and stopped["stopped_at"] is not None
        results = await service.get_results(session, env.owner, env.ta, env.wa, view["id"])
        assert results["frozen"] and results["result"]["verdict"] == "stopped_early"
        assert results["result"]["winner_variant_id"] is None
        with pytest.raises(service.ExperimentError):
            await service.conclude_experiment(
                session, env.owner, env.ta, env.wa, view["id"], decision="adopt_winner",
                note="Early look looked great", idempotency_key="c",
            )  # fmt: skip
        done, _ = await service.conclude_experiment(
            session, env.owner, env.ta, env.wa, view["id"], decision="keep_control",
            note="Stopped early; keeping control for now", idempotency_key="c2",
        )  # fmt: skip
        assert done["status"] == "concluded"


async def test_landing_conversion_counts_same_day_goal_after_landing_only(env: Env) -> None:
    a, slug_a = await seed_link(env, env.ta, env.wa, clicks=0)
    b, slug_b = await seed_link(env, env.ta, env.wa, clicks=0)
    site = uuid4()
    async with env.admin.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO analytics_sites (id, tenant_id, workspace_id, name, site_key, domains, "
                "idempotency_key, created_by) VALUES (:id, :t, :w, 'S', :k, '[\"example.com\"]', :ik, "
                "(SELECT id FROM platform_users LIMIT 1))"
            ),
            {"id": site, "t": env.ta, "w": env.wa, "k": f"ak_{uuid4().hex}", "ik": uuid4().hex},
        )
        base = datetime.now(UTC) - timedelta(minutes=10)

        async def event(kind, name, utm, visitor, offset):
            await conn.execute(
                text(
                    "INSERT INTO analytics_events (tenant_id, workspace_id, site_id, occurred_at, "
                    "event_type, name, path, utm_id, visitor_hash) VALUES (:t, :w, :s, :at, :k, :n, '/', :u, :v)"
                ),
                {
                    "t": env.ta,
                    "w": env.wa,
                    "s": site,
                    "at": base + timedelta(seconds=offset),
                    "k": kind,
                    "n": name,
                    "u": utm,
                    "v": visitor,
                },
            )

        # A: 30 landings, 6 convert after landing
        for i in range(30):
            await event("pageview", None, slug_a, f"a{i}", i)
            if i < 6:
                await event("event", "signup", None, f"a{i}", i + 60)
        # B: 30 landings, 10 convert after landing, plus 3 whose goal happened BEFORE landing
        for i in range(30):
            await event("pageview", None, slug_b, f"b{i}", 100 + i)
            if i < 10:
                await event("event", "signup", None, f"b{i}", 200 + i)
            elif i < 13:
                await event("event", "signup", None, f"b{i}", 50 + i)
    fields, variants = definition(
        two_links(a, b), metric="landing_conversion_rate", goal_name="signup", min_sample=20
    )
    view, _ = await create(env, fields, variants, key="landing")
    async with AsyncSession(env.engine) as session:
        await service.start_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s"
        )
        result = (await service.get_results(session, env.owner, env.ta, env.wa, view["id"]))[
            "result"
        ]
    assert [(arm["count"], arm["trials"]) for arm in result["arms"]] == [(6, 30), (10, 30)]
    assert result["arms"][0]["rate"] == pytest.approx(0.2)
    assert result["comparisons"][0]["status"] == "not_significant"  # honest: 20% vs 33% on n=30
    assert result["verdict"] == "in_progress"


async def test_email_click_rate_and_tracking_disabled_is_unavailable_not_zero(env: Env) -> None:
    ca = await seed_email(env, sent=60, clicked=6, tracking=False)
    cb = await seed_email(env, sent=60, clicked=30, tracking=False)
    fields, variants = definition(
        two_links(ca, cb, "email_campaign"), metric="email_click_rate", min_sample=50
    )
    view, _ = await create(env, fields, variants, key="email")
    async with AsyncSession(env.engine) as session:
        await service.start_experiment(
            session, env.owner, env.ta, env.wa, view["id"], idempotency_key="s"
        )
        result = (await service.get_results(session, env.owner, env.ta, env.wa, view["id"]))[
            "result"
        ]
        assert all(not arm["available"] for arm in result["arms"])
        assert result["arms"][0]["note"] == "email_tracking_disabled"
        assert result["comparisons"][0]["reason"] == "artifact_unavailable"
    await seed_email(env, sent=0, clicked=0, tracking=True)  # enable tracking for the workspace
    async with AsyncSession(env.engine) as session:
        result = (await service.get_results(session, env.owner, env.ta, env.wa, view["id"]))[
            "result"
        ]
    assert [(arm["count"], arm["trials"]) for arm in result["arms"]] == [(6, 60), (30, 60)]
    assert result["comparisons"][0]["status"] == "significantly_better"
    assert result["verdict"] == "in_progress"


async def test_cross_tenant_denial_db_rls_and_api(env: Env) -> None:
    view, (a, _) = await prepared(env)
    # Tenant B's own link, used to try cross-scope artifact references.
    b_link, _ = await seed_link(env, env.tb, env.wb, clicks=3)
    async with AsyncSession(env.engine) as session:
        # DB / RLS: B cannot see A's rows in either table; writes carrying A's tenant id are rejected.
        for table in ("experiments", "experiment_variants"):
            async with tenant_transaction(session, env.tb):
                assert (
                    await session.execute(text(f"SELECT count(*) FROM {table}"))
                ).scalar_one() == 0
            async with tenant_transaction(session, env.ta):
                assert (
                    await session.execute(text(f"SELECT count(*) FROM {table}"))
                ).scalar_one() >= 1
    async with AsyncSession(env.engine) as session:
        with pytest.raises(DBAPIError):
            async with tenant_transaction(session, env.tb, env.wb):
                await session.execute(
                    text(
                        "INSERT INTO experiments (id, tenant_id, workspace_id, name, hypothesis, metric, "
                        "min_sample, starts_at, ends_at, idempotency_key, created_by) VALUES (:id, :t, :w, 'x', "
                        "'hypothesis text', 'link_clicks', 20, now(), now() + interval '1 day', 'k', "
                        "(SELECT id FROM platform_users LIMIT 1))"
                    ),
                    {"id": uuid4(), "t": env.ta, "w": env.wa},
                )
        # Service: A's owner has no access to B's scope, and B's artifact is not referenceable from A.
        with pytest.raises(AuthorizationDeniedError):
            await service.list_experiments(session, env.owner, env.tb, env.wb)
        with pytest.raises(AuthorizationDeniedError):
            await service.get_results(session, env.owner, env.tb, env.wb, view["id"])
        bad, bad_variants = definition(two_links(a, b_link))
        with pytest.raises(service.ExperimentError) as caught:
            await create(env, bad, bad_variants, key="cross-artifact")
        assert caught.value.code == "artifact_not_found"
        # B's owner cannot read A's experiment through B's scope (RLS hides it) nor A's scope.
        with pytest.raises(service.ExperimentError):
            await service.get_experiment(session, env.users["owner_b"], env.tb, env.wb, view["id"])
        with pytest.raises(AuthorizationDeniedError):
            await service.get_experiment(session, env.users["owner_b"], env.ta, env.wa, view["id"])
    # API level
    headers = {"x-test-user": "owner_b"}
    for method, path in (
        ("GET", env.base()),
        ("GET", f"{env.base()}/{view['id']}"),
        ("GET", f"{env.base()}/{view['id']}/results"),
        ("GET", f"{env.base()}/metrics"),
    ):
        response = await env.http.request(method, path, headers=headers)
        assert response.status_code == 403, (path, response.text)
    response = await env.http.get(f"{env.base(env.tb, env.wb)}/{view['id']}", headers=headers)
    assert response.status_code == 404
    assert (await env.http.get(env.base(env.tb, env.wb), headers=headers)).json() == []
    response = await env.http.post(
        f"{env.base()}/{view['id']}/start", headers={**headers, "Idempotency-Key": "x"}
    )
    assert response.status_code == 403


async def test_api_roles_idempotent_create_metrics_and_lifecycle(env: Env) -> None:
    a, _ = await seed_link(env, env.ta, env.wa, clicks=60)
    b, _ = await seed_link(env, env.ta, env.wa, clicks=120)
    now = datetime.now(UTC)
    body = {
        "name": "API test",
        "hypothesis": "Variant B wording outperforms the control",
        "metric": "link_clicks",
        "min_sample": 50,
        "starts_at": (now - timedelta(hours=1)).isoformat(),
        "ends_at": (now + timedelta(days=1)).isoformat(),
        "variants": [
            {
                "name": "Control",
                "is_control": True,
                "artifact_kind": "tracked_link",
                "artifact_id": str(a),
            },
            {"name": "B", "artifact_kind": "tracked_link", "artifact_id": str(b)},
        ],
    }
    owner = {"x-test-user": "owner", "Idempotency-Key": "api-1"}
    viewer = {"x-test-user": "viewer", "Idempotency-Key": "api-v"}
    metrics = await env.http.get(f"{env.base()}/metrics", headers={"x-test-user": "viewer"})
    assert metrics.status_code == 200
    assert {m["key"] for m in metrics.json()} == {
        "link_clicks",
        "landing_conversion_rate",
        "email_click_rate",
        "email_open_rate",
    }
    assert (await env.http.post(env.base(), json=body, headers=viewer)).status_code == 403
    created = await env.http.post(env.base(), json=body, headers=owner)
    assert created.status_code == 201, created.text
    replay = await env.http.post(env.base(), json=body, headers=owner)
    assert replay.status_code == 200 and replay.json()["id"] == created.json()["id"]
    conflict = await env.http.post(env.base(), json={**body, "name": "Other"}, headers=owner)
    assert conflict.status_code == 409
    invalid = await env.http.post(
        env.base(), json={**body, "min_sample": 5}, headers={**owner, "Idempotency-Key": "api-2"}
    )
    assert invalid.status_code == 422
    experiment_id = created.json()["id"]
    assert (
        await env.http.post(f"{env.base()}/{experiment_id}/start", headers=viewer)
    ).status_code == 403
    started = await env.http.post(
        f"{env.base()}/{experiment_id}/start", headers={**owner, "Idempotency-Key": "api-s"}
    )
    assert started.status_code == 200 and started.json()["status"] == "running"
    listing = await env.http.get(f"{env.base()}?status=running", headers={"x-test-user": "viewer"})
    assert [e["id"] for e in listing.json()] == [experiment_id]
    results = await env.http.get(
        f"{env.base()}/{experiment_id}/results", headers={"x-test-user": "viewer"}
    )
    assert results.status_code == 200 and results.json()["result"]["verdict"] == "in_progress"
    assert (
        await env.http.delete(
            f"{env.base()}/{experiment_id}", headers={**owner, "Idempotency-Key": "api-d"}
        )
    ).status_code == 409
    stopped = await env.http.post(
        f"{env.base()}/{experiment_id}/stop", headers={**owner, "Idempotency-Key": "api-x"}
    )
    assert stopped.json()["status"] == "stopped"
    no_winner = await env.http.post(
        f"{env.base()}/{experiment_id}/conclude",
        json={"decision": "adopt_winner", "note": "Early stop but looks great"},
        headers={**owner, "Idempotency-Key": "api-c1"},
    )
    assert (
        no_winner.status_code == 409
        and no_winner.json()["detail"]["code"] == "no_significant_winner"
    )


async def test_lifecycle_export_includes_experiments(env: Env) -> None:
    from app.core import lifecycle

    view, _ = await prepared(env)
    async with AsyncSession(env.engine) as session:
        bundle = await lifecycle.export_tenant(session, env.owner, env.ta)
    assert [e["id"] for e in bundle["experiments"]] == [view["id"]]
    assert len(bundle["experiment_variants"]) == 2
    async with AsyncSession(env.engine) as session:
        other = await lifecycle.export_tenant(session, env.users["owner_b"], env.tb)
    assert other["experiments"] == [] and other["experiment_variants"] == []
