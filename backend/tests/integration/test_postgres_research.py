"""Live-PostgreSQL tests: research RLS, authorization, runs, findings and cross-tenant denial.

Skipped unless AURA_TEST_ADMIN_DATABASE_URL and AURA_TEST_APP_DATABASE_URL are set (CI sets them).
"""
# ruff: noqa: S608 - table names come from a constant tuple.

import asyncio
import functools
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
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

from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.entitlements import EntitlementDeniedError, IdempotencyConflictError
from app.core.jobs import JobContext, JobPermanentError, enqueue_job
from app.core.tenancy import tenant_transaction
from app.gateway.contracts import GatewayResult, RouteExplanation
from app.research import service
from app.research.jobs import execute_research_run
from app.research.search import FakeSearchProvider, SearchResult

ADMIN_DATABASE_URL = os.getenv("AURA_TEST_ADMIN_DATABASE_URL")
APP_DATABASE_URL = os.getenv("AURA_TEST_APP_DATABASE_URL")

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL research test URLs are not configured",
)

TABLES = ("competitors", "research_runs", "research_findings", "finding_sources", "keyword_ideas")
ISSUER = "https://identity.example.test/realms/aura"


@dataclass(frozen=True)
class World:
    engine: AsyncEngine
    ta: UUID
    tb: UUID
    wa: UUID
    wb: UUID
    product_a: UUID
    product_b: UUID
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
async def world(monkeypatch) -> AsyncIterator[World]:
    assert ADMIN_DATABASE_URL and APP_DATABASE_URL
    environment = os.environ.copy()
    environment["AURA_MIGRATION_DATABASE_URL"] = ADMIN_DATABASE_URL
    migration = await asyncio.create_subprocess_exec(  # noqa: S603
        sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head",
        cwd=Path(__file__).parents[2], env=environment,
    )  # fmt: skip
    if await migration.wait() != 0:
        raise RuntimeError("migration failed")

    async def noop_publisher(*args, **kwargs) -> None:
        return None

    monkeypatch.setattr(
        service, "enqueue_job", functools.partial(enqueue_job, publisher=noop_publisher)
    )
    admin = create_async_engine(ADMIN_DATABASE_URL)
    suffix = uuid4().hex[:8]
    ta, tb, wa, wb, pa, pb = uuid4(), uuid4(), uuid4(), uuid4(), uuid4(), uuid4()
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
        owner, owner_id = await _user(connection, suffix, "research-owner")
        viewer, viewer_id = await _user(connection, suffix, "research-viewer")
        other, outsider_id = await _user(connection, suffix, "research-outsider")
        await connection.execute(
            text(
                "INSERT INTO organizations (id, slug, name) VALUES (:a, :sa, 'RA'), (:b, :sb, 'RB')"
            ),
            {"a": ta, "b": tb, "sa": f"ra-{suffix}", "sb": f"rb-{suffix}"},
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
        for product, tenant, workspace in ((pa, ta, wa), (pb, tb, wb)):
            await connection.execute(
                text(
                    "INSERT INTO products (id, tenant_id, workspace_id, slug, name, status, "
                    "idempotency_key) VALUES (:id, :t, :w, 'prod', 'Acme CRM', 'active', :k)"
                ),
                {"id": product, "t": tenant, "w": workspace, "k": f"k-{product}"},
            )
        plan, version = uuid4(), uuid4()
        await connection.execute(
            text("INSERT INTO plans (id, code, name) VALUES (:id, :c, 'P')"),
            {"id": plan, "c": f"research-{suffix}"},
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
                "('research.runs.monthly', 'run', 'r') ON CONFLICT DO NOTHING"
            )
        )
        await connection.execute(
            text(
                "INSERT INTO plan_entitlements (plan_version_id, entitlement_key, enabled, "
                "limit_mode, limit_value) VALUES (:v, 'research.runs.monthly', true, 'finite', 3)"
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
    yield World(engine, ta, tb, wa, wb, pa, pb, owner, owner_id, viewer_id, outsider_id)
    await engine.dispose()
    await admin.dispose()


class FakeGateway:
    def __init__(self, outputs: list[object]) -> None:
        self.outputs, self.requests = outputs, []

    async def generate(self, session, identity, request):
        self.requests.append(request)
        return GatewayResult(
            request_id=uuid4(),
            json_output=self.outputs.pop(0),
            route=RouteExplanation(
                policy_version="t", zero_cost_mode=True, data_classification="internal",
                candidates=[], idempotency_key=request.idempotency_key,
            ),
        )  # fmt: skip


async def _competitor(world: World, website: str = "https://rival.example") -> dict:
    async with world.sessions() as s:
        return await service.create_competitor(
            s, world.owner_id, world.ta, world.wa, world.product_a,
            name="Rival", website=website, notes=None, idempotency_key=f"c-{uuid4()}",
        )  # fmt: skip


async def _run(world: World, kind: str = "seo", key: str | None = None) -> UUID:
    async with world.sessions() as s:
        return await service.create_run(
            s, world.owner_id, world.ta, world.wa, world.product_a,
            kind=kind, focus="crm", idempotency_key=key or f"r-{uuid4()}",
        )  # fmt: skip


async def _job(world: World, run_id: UUID, tenant: UUID | None = None, ws: UUID | None = None):
    return JobContext(
        job_id=uuid4(), tenant_id=tenant or world.ta, workspace_id=ws or world.wa,
        job_type="research.run", payload_version=1, payload={"research_run_id": str(run_id)},
        attempt=1, session_factory=world.sessions,
    )  # fmt: skip


async def _retriever(*args, **kwargs):
    return []


def _services() -> dict:
    return {
        "retriever": _retriever,
        "search_provider": FakeSearchProvider(
            {
                "crm": [
                    SearchResult("https://serp.example/crm", "Best CRM tips", "How to pick a CRM")
                ]
            }
        ),
    }


SEO_OUTPUT = {
    "findings": [
        {"title": "Gap: onboarding", "summary": "No SERP result covers onboarding.",
         "confidence": "high", "evidence": [{"id": "E1", "quote": "how to pick a crm"}]},
        {"title": "Unsupported", "summary": "Guess.", "confidence": "high", "evidence": []},
    ],
    "keywords": [
        {"keyword": "crm onboarding", "intent": "informational", "rationale": "gap",
         "evidence_ids": ["E1"]},
    ],
}  # fmt: skip


# ---- RLS: every table denies the other tenant ---------------------------------------------
@pytest.mark.asyncio
async def test_every_research_table_is_invisible_and_unwritable_across_tenants(
    world: World,
) -> None:
    await _competitor(world)
    run_id = await execute_and_get_run(world)
    async with world.sessions() as session:
        async with tenant_transaction(session, world.tb, world.wb):
            for table in TABLES:
                count = (
                    await session.execute(text(f'SELECT count(*) FROM "{table}"'))
                ).scalar_one()
                assert count == 0, table
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            for table in TABLES:
                assert (
                    await session.execute(text(f'SELECT count(*) FROM "{table}"'))
                ).scalar_one() > 0, table
    # tenant B context cannot write a row claiming tenant A (RLS WITH CHECK)
    with pytest.raises(DBAPIError):
        async with world.sessions() as session:
            async with tenant_transaction(session, world.tb, world.wb):
                await session.execute(
                    text(
                        "INSERT INTO competitors (id, tenant_id, workspace_id, product_id, name, "
                        "website) VALUES (gen_random_uuid(), :t, :w, :p, 'x', 'https://x.example/')"
                    ),
                    {"t": world.ta, "w": world.wa, "p": world.product_a},
                )
    # tenant B cannot reference tenant A's run through a composite foreign key either
    with pytest.raises(DBAPIError):
        async with world.sessions() as session:
            async with tenant_transaction(session, world.tb, world.wb):
                await session.execute(
                    text(
                        "INSERT INTO keyword_ideas (id, tenant_id, workspace_id, product_id, "
                        "run_id, keyword, intent, rationale) VALUES (gen_random_uuid(), :t, :w, "
                        ":p, :r, 'k', 'commercial', 'r')"
                    ),
                    {"t": world.tb, "w": world.wb, "p": world.product_b, "r": run_id},
                )


async def execute_and_get_run(world: World) -> UUID:
    run_id = await _run(world)
    await execute_research_run(
        await _job(world, run_id), gateway=FakeGateway([SEO_OUTPUT]), services=_services()
    )
    return run_id


# ---- authorization and tenant denial across every route family -----------------------------
@pytest.mark.asyncio
async def test_research_services_deny_other_tenant_and_viewer_writes(world: World) -> None:
    competitor = await _competitor(world)
    run_id = await execute_and_get_run(world)
    async with world.sessions() as s:
        findings = await service.list_findings(
            s, world.owner_id, world.ta, world.wa, world.product_a, kind=None
        )
        finding_id = findings[0]["id"]
        # outsider (tenant B owner) is not a member of tenant A: every route family is denied
        for call in (
            service.list_competitors(s, world.outsider_id, world.ta, world.wa, world.product_a),
            service.get_competitor(
                s, world.outsider_id, world.ta, world.wa, world.product_a, competitor["id"]
            ),
            service.list_runs(s, world.outsider_id, world.ta, world.wa, world.product_a),
            service.get_run(s, world.outsider_id, world.ta, world.wa, world.product_a, run_id),
            service.list_findings(
                s, world.outsider_id, world.ta, world.wa, world.product_a, kind=None
            ),
            service.list_keywords(s, world.outsider_id, world.ta, world.wa, world.product_a),
            service.create_competitor(
                s, world.outsider_id, world.ta, world.wa, world.product_a,
                name="x", website="https://x.example", notes=None, idempotency_key="x1",
            ),
            service.update_competitor(
                s, world.outsider_id, world.ta, world.wa, world.product_a, competitor["id"],
                changes={"name": "hijack"}, idempotency_key="x2",
            ),
            service.delete_competitor(
                s, world.outsider_id, world.ta, world.wa, world.product_a, competitor["id"],
                idempotency_key="x3",
            ),
            service.create_run(
                s, world.outsider_id, world.ta, world.wa, world.product_a,
                kind="seo", focus=None, idempotency_key="x4",
            ),
            service.delete_finding(
                s, world.outsider_id, world.ta, world.wa, world.product_a, finding_id,
                idempotency_key="x5",
            ),
        ):  # fmt: skip
            with pytest.raises(AuthorizationDeniedError):
                await call
        # outsider inside its own tenant sees nothing of tenant A
        assert (
            await service.list_runs(s, world.outsider_id, world.tb, world.wb, world.product_a) == []
        )
        with pytest.raises(service.ResearchError) as missing:
            await service.get_run(s, world.outsider_id, world.tb, world.wb, world.product_b, run_id)
        assert missing.value.status == 404
        with pytest.raises(service.ResearchError):
            await service.delete_finding(
                s, world.outsider_id, world.tb, world.wb, world.product_b, finding_id,
                idempotency_key="x6",
            )  # fmt: skip
        with pytest.raises(service.ResearchError):  # product of another tenant
            await service.create_run(
                s, world.outsider_id, world.tb, world.wb, world.product_a,
                kind="seo", focus=None, idempotency_key="x7",
            )  # fmt: skip
        # the integration hook is tenant-scoped too
        assert await service.latest_findings(s, world.tb, world.wb, world.product_a) == []
        assert await service.latest_findings(s, world.tb, world.wb, world.product_b) == []
        # viewers read but cannot write
        await service.list_findings(
            s, world.viewer_id, world.ta, world.wa, world.product_a, kind=None
        )
        for call in (
            service.create_competitor(
                s, world.viewer_id, world.ta, world.wa, world.product_a,
                name="x", website="https://x.example", notes=None, idempotency_key="v1",
            ),
            service.create_run(
                s, world.viewer_id, world.ta, world.wa, world.product_a,
                kind="seo", focus=None, idempotency_key="v2",
            ),
            service.delete_finding(
                s, world.viewer_id, world.ta, world.wa, world.product_a, finding_id,
                idempotency_key="v3",
            ),
        ):  # fmt: skip
            with pytest.raises(AuthorizationDeniedError):
                await call
    # a worker job of tenant B can never execute tenant A's run
    with pytest.raises(JobPermanentError):
        await execute_research_run(
            await _job(world, run_id, world.tb, world.wb), gateway=FakeGateway([])
        )


# ---- competitors ------------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_competitor_crud_is_idempotent_and_ssrf_guarded(world: World) -> None:
    async with world.sessions() as s:
        key = f"c-{uuid4()}"
        args = (s, world.owner_id, world.ta, world.wa, world.product_a)
        first = await service.create_competitor(
            *args, name="Rival", website="https://Rival.example", notes="n", idempotency_key=key
        )
        replay = await service.create_competitor(
            *args, name="Rival", website="https://rival.example/", notes="n", idempotency_key=key
        )
        assert replay["id"] == first["id"] and first["website"] == "https://rival.example/"
        with pytest.raises(IdempotencyConflictError):
            await service.create_competitor(
                *args,
                name="Other",
                website="https://other.example",
                notes=None,
                idempotency_key=key,
            )
        with pytest.raises(service.ResearchError) as dup:
            await service.create_competitor(
                *args,
                name="Dup",
                website="https://rival.example",
                notes=None,
                idempotency_key=f"c-{uuid4()}",
            )
        assert dup.value.status == 409
        for bad in (
            "http://127.0.0.1/",
            "http://localhost/",
            "ftp://x.example",
            "http://10.0.0.1/",
        ):
            with pytest.raises(service.ResearchError):
                await service.create_competitor(
                    *args, name="Bad", website=bad, notes=None, idempotency_key=f"c-{uuid4()}"
                )
        updated = await service.update_competitor(
            *args,
            first["id"],
            changes={"status": "archived", "notes": None},
            idempotency_key=f"u-{uuid4()}",
        )
        assert updated["status"] == "archived" and updated["notes"] is None
        assert await service.list_competitors(*args, status="active") == []
        await service.delete_competitor(*args, first["id"], idempotency_key=f"d-{uuid4()}")
        with pytest.raises(service.ResearchError) as gone:
            await service.get_competitor(*args, first["id"])
        assert gone.value.status == 404


# ---- runs, findings, sources, keywords, quota -----------------------------------------------
@pytest.mark.asyncio
async def test_run_pipeline_persists_sourced_findings_and_keywords(world: World) -> None:
    key = f"r-{uuid4()}"
    run_id = await _run(world, key=key)
    assert await _run(world, key=key) == run_id  # idempotent replay
    async with world.sessions() as s:
        with pytest.raises(IdempotencyConflictError):
            await service.create_run(
                s, world.owner_id, world.ta, world.wa, world.product_a,
                kind="market", focus="crm", idempotency_key=key,
            )  # fmt: skip
        assert (
            await service.get_run(s, world.owner_id, world.ta, world.wa, world.product_a, run_id)
        )["status"] == "queued"
    gateway = FakeGateway([SEO_OUTPUT])
    job = await _job(world, run_id)
    await execute_research_run(job, gateway=gateway, services=_services())
    await execute_research_run(job, gateway=FakeGateway([]), services=_services())  # redelivery
    async with world.sessions() as s:
        args = (s, world.owner_id, world.ta, world.wa, world.product_a)
        run = await service.get_run(*args, run_id)
        assert (run["status"], run["error_code"], run["findings_count"]) == ("succeeded", None, 2)
        findings = {f["title"]: f for f in await service.list_findings(*args, kind="seo")}
        sourced, unsupported = findings["Gap: onboarding"], findings["Unsupported"]
        assert [x["url"] for x in sourced["sources"]] == ["https://serp.example/crm"]
        assert sourced["sources"][0]["quote"] == "how to pick a crm"
        assert sourced["confidence"] == "medium"  # one source never yields "high"
        assert unsupported["sources"] == [] and unsupported["inferred_from_product_knowledge"]
        assert unsupported["confidence"] == "low"
        assert await service.list_findings(*args, kind="market") == []
        keywords = await service.list_keywords(*args)
        assert [k["keyword"] for k in keywords] == ["crm onboarding"]
        assert keywords[0]["search_volume"] is None
        assert keywords[0]["source_urls"] == ["https://serp.example/crm"]
        hook = await service.latest_findings(
            s, world.ta, world.wa, world.product_a, kinds=["seo"], limit=5
        )
        assert {f.title for f in hook} == set(findings) and all(
            f.sources or f.inferred_from_product_knowledge for f in hook
        )
        await service.delete_finding(*args, sourced["id"], idempotency_key=f"d-{uuid4()}")
        assert len(await service.list_findings(*args, kind=None)) == 1
    async with world.sessions() as session:
        async with tenant_transaction(session, world.ta, world.wa):
            orphans = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM finding_sources fs WHERE NOT EXISTS "
                        "(SELECT 1 FROM research_findings f WHERE f.id = fs.finding_id)"
                    )
                )
            ).scalar_one()
            audited = (
                await session.execute(
                    text("SELECT count(*) FROM audit_events WHERE action LIKE 'research.%'")
                )
            ).scalar_one()
            used = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM quota_reservations WHERE status = 'committed' "
                        "AND entitlement_key = 'research.runs.monthly'"
                    )
                )
            ).scalar_one()
    assert orphans == 0 and audited >= 3 and used == 1


@pytest.mark.asyncio
async def test_failed_run_releases_quota_and_quota_is_enforced(world: World) -> None:
    run_id = await _run(world)
    await execute_research_run(
        await _job(world, run_id),
        gateway=FakeGateway([{"bad": 1}, {"still": "bad"}]),
        services=_services(),
    )
    async with world.sessions() as s:
        run = await service.get_run(s, world.owner_id, world.ta, world.wa, world.product_a, run_id)
        assert (run["status"], run["error_code"]) == ("failed", "invalid_model_output")
    # the failed run's reservation was released: three more runs fit the limit of 3
    for _ in range(3):
        await _run(world)
    with pytest.raises(EntitlementDeniedError):
        await _run(world)
