"""Live-PostgreSQL worker-loss recovery: stale running jobs are retried once or settled.

Simulates a worker that died mid-run (job claimed, domain rows ``running``, stale timestamps),
then runs the real sweeper and the real redelivery. Skipped without the live test URLs.
"""
# ruff: noqa: F811 - the imported ``world`` fixture is shadowed by helper parameters.

import functools
import json
from uuid import UUID, uuid4

import pytest
import pytest_asyncio
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

# The research fixtures (migrated database, two tenants, plans, fake gateway) are reused.
from test_postgres_research import (  # noqa: F401
    ADMIN_DATABASE_URL,
    APP_DATABASE_URL,
    SEO_OUTPUT,
    FakeGateway,
    World,
    _run,
    _services,
    world,
)

import app.agents.jobs  # noqa: F401 - registers agent.run
import app.research.jobs as research_jobs
from app.core.config import Settings
from app.core.jobs import JobContext, enqueue_job, execute_job, sweep_stale_jobs
from app.core.tenancy import tenant_transaction
from app.research import service

pytestmark = pytest.mark.skipif(
    not ADMIN_DATABASE_URL or not APP_DATABASE_URL,
    reason="PostgreSQL test URLs are not configured",
)


class FakeRedis:
    async def eval(self, *args, **kwargs):
        return 1

    async def zrem(self, *args, **kwargs):
        return 1


@pytest_asyncio.fixture
async def admin() -> AsyncEngine:
    assert ADMIN_DATABASE_URL
    engine = create_async_engine(ADMIN_DATABASE_URL)
    yield engine
    await engine.dispose()


async def _scalar(world: World, tenant: UUID, workspace: UUID, sql: str, **params):
    async with world.sessions() as session:
        async with tenant_transaction(session, tenant, workspace):
            return (await session.execute(text(sql), params)).one_or_none()


async def _research_row(world: World, run_id: UUID, tenant=None, workspace=None):
    return await _scalar(
        world, tenant or world.ta, workspace or world.wa,
        "SELECT r.status, r.error_code, r.agent_run_id, r.reservation_id, a.status AS a_status, "
        "a.error_code AS a_code, a.idempotency_key AS a_key, q.status AS q_status "
        "FROM research_runs r JOIN agent_runs a ON a.id = r.agent_run_id "
        "LEFT JOIN quota_reservations q ON q.id = r.reservation_id WHERE r.id = :id",
        id=run_id,
    )  # fmt: skip


async def _job_row(world: World, run_id: UUID, tenant=None, workspace=None):
    return await _scalar(
        world, tenant or world.ta, workspace or world.wa,
        "SELECT id, status, attempts, max_attempts, last_error_code FROM jobs "
        "WHERE idempotency_key = :k",
        k=f"research-run:{run_id}",
    )  # fmt: skip


async def _audit_count(world: World, action: str, run_id: UUID, tenant=None, workspace=None):
    row = await _scalar(
        world, tenant or world.ta, workspace or world.wa,
        "SELECT count(*) AS n FROM audit_events WHERE action = :a AND resource_id = :r",
        a=action, r=run_id,
    )  # fmt: skip
    return row.n


async def _simulate_loss(admin: AsyncEngine, run_id: UUID, attempts: int) -> None:
    """Worker died mid-run: job claimed long ago, domain rows still ``running``."""
    async with admin.begin() as c:
        await c.execute(
            text(
                "UPDATE jobs SET status = 'running', attempts = :n, "
                "updated_at = now() - interval '1 hour' WHERE idempotency_key = :k"
            ),
            {"n": attempts, "k": f"research-run:{run_id}"},
        )
        await c.execute(
            text("UPDATE research_runs SET status = 'running', started_at = now() WHERE id = :id"),
            {"id": run_id},
        )
        await c.execute(
            text(
                "UPDATE agent_runs SET status = 'running', started_at = now() WHERE id = "
                "(SELECT agent_run_id FROM research_runs WHERE id = :id)"
            ),
            {"id": run_id},
        )


def _patch_handler(monkeypatch, gateway: FakeGateway) -> None:
    monkeypatch.setattr(
        research_jobs,
        "execute_research_run",
        functools.partial(
            research_jobs.execute_research_run, gateway=gateway, services=_services()
        ),
    )


async def _sweep(world: World) -> list[UUID]:
    seen: list[UUID] = []

    async def recorder(job_id, *_args, **_kwargs):
        seen.append(job_id)

    await sweep_stale_jobs(world.sessions, Settings(), publisher=recorder)
    return seen


async def _redeliver(world: World, job_id: UUID, tenant=None, workspace=None) -> str:
    async def noop(*_a, **_k):
        return None

    return await execute_job(
        job_id, tenant or world.ta, workspace or world.wa,
        session_factory=world.sessions, redis=FakeRedis(), settings=Settings(), publisher=noop,
    )  # fmt: skip


@pytest.mark.asyncio
async def test_worker_loss_is_retried_once_then_succeeds(world, admin, monkeypatch) -> None:
    run_id = await _run(world)
    before = await _research_row(world, run_id)
    job = await _job_row(world, run_id)
    assert job.max_attempts == 2
    await _simulate_loss(admin, run_id, attempts=1)

    assert job.id in await _sweep(world)  # requeued and re-published immediately
    assert (await _job_row(world, run_id)).status == "queued"

    gateway = FakeGateway([SEO_OUTPUT])
    _patch_handler(monkeypatch, gateway)
    assert await _redeliver(world, job.id) == "succeeded"

    after = await _research_row(world, run_id)
    assert (after.status, after.error_code, after.q_status) == ("succeeded", None, "committed")
    assert after.agent_run_id != before.agent_run_id
    assert after.a_key == f"{before.a_key}:retry1" and after.a_status == "succeeded"
    old = await _scalar(
        world, world.ta, world.wa,
        "SELECT status, error_code FROM agent_runs WHERE id = :id", id=before.agent_run_id,
    )  # fmt: skip
    assert (old.status, old.error_code) == ("failed", "interrupted")
    assert len(gateway.requests) == 1  # the retry executed exactly once
    # its gateway key is derived from the new run, never the interrupted one
    assert str(after.agent_run_id) in gateway.requests[0].idempotency_key
    assert await _audit_count(world, "research.run.retried", run_id) == 1
    # a duplicate delivery of the finished job is a no-op
    assert await _redeliver(world, job.id) == "skipped"


@pytest.mark.asyncio
async def test_second_loss_settles_failed_interrupted_and_releases_reservation(
    world, admin, monkeypatch
) -> None:
    run_id = await _run(world)
    job = await _job_row(world, run_id)
    await _simulate_loss(admin, run_id, attempts=1)
    await _sweep(world)
    # attempt 2 starts the retry, then the worker dies again before finishing
    from app.core.jobs import JobContext as Ctx

    ctx = Ctx(job.id, world.ta, world.wa, "research.run", 1, {"research_run_id": str(run_id)},
              2, world.sessions)  # fmt: skip
    assert await research_jobs._begin_retry(
        ctx, run_id, (await _research_row(world, run_id)).agent_run_id
    )
    await _simulate_loss(admin, run_id, attempts=2)

    assert job.id not in await _sweep(world)  # dead-lettered, not republished
    row = await _research_row(world, run_id)
    assert (row.status, row.error_code) == ("failed", "interrupted")
    assert (row.a_status, row.a_code, row.q_status) == ("failed", "interrupted", "released")
    assert (await _job_row(world, run_id)).status == "dead_lettered"
    assert await _audit_count(world, "research.run.failed", run_id) == 1
    assert await _audit_count(world, "agent.run.failed", row.agent_run_id) == 1
    # nothing re-executes on a stray redelivery and the sweeper is now quiet for this job
    assert await _redeliver(world, job.id) == "skipped"
    assert job.id not in await _sweep(world)


@pytest.mark.asyncio
async def test_legacy_job_redelivered_after_retry_was_used_settles_without_executing(
    world, admin, monkeypatch
) -> None:
    run_id = await _run(world)
    job = await _job_row(world, run_id)
    await _simulate_loss(admin, run_id, attempts=1)
    ctx = JobContext(job.id, world.ta, world.wa, "research.run", 1,
                     {"research_run_id": str(run_id)}, 2, world.sessions)  # fmt: skip
    await research_jobs._begin_retry(ctx, run_id, (await _research_row(world, run_id)).agent_run_id)
    async with admin.begin() as c:  # job row from before the fix: max_attempts 5, requeued
        await c.execute(
            text(
                "UPDATE jobs SET status = 'queued', max_attempts = 5, attempts = 2 WHERE id = :id"
            ),
            {"id": job.id},
        )
        await c.execute(
            text("UPDATE agent_runs SET status = 'running' WHERE tenant_id = :t "
                 "AND idempotency_key ~ 'retry1$'"),
            {"t": world.ta},
        )  # fmt: skip
    gateway = FakeGateway([])
    _patch_handler(monkeypatch, gateway)
    assert await _redeliver(world, job.id) == "succeeded"  # handler returned after settling
    row = await _research_row(world, run_id)
    assert (row.status, row.error_code, row.q_status) == ("failed", "interrupted", "released")
    assert gateway.requests == []


@pytest.mark.asyncio
async def test_agent_run_is_never_retried_and_is_settled(world, admin, monkeypatch) -> None:
    """agent.run is the non-retryable path: loss settles failed/interrupted, no re-execution."""
    run_id, key = uuid4(), f"content-generate:{uuid4()}"
    async with world.sessions() as s:
        async with tenant_transaction(s, world.ta, world.wa):
            owner = (await s.execute(text("SELECT user_id FROM memberships WHERE tenant_id = :t "
                     "AND role = 'owner'"), {"t": world.ta})).scalar_one()  # fmt: skip
            await s.execute(
                text(
                    "INSERT INTO agent_runs (id, tenant_id, workspace_id, agent_key, "
                    "profile_version, product_id, input, requested_by_user_id, requester_issuer, "
                    "requester_subject, idempotency_key, status, started_at) VALUES (:id, :t, "
                    ":w, 'content.writer', 1, :p, CAST(:i AS jsonb), :u, 'i', 's', :k, "
                    "'running', now())"
                ),
                {"id": run_id, "t": world.ta, "w": world.wa, "p": world.product_a,
                 "i": json.dumps({}), "u": owner, "k": key},
            )  # fmt: skip
    async with world.sessions() as s:
        job = await enqueue_job(
            s, world.ta, world.wa, "agent.run", {"run_id": str(run_id)}, f"agent-run:{run_id}",
            max_attempts=1, publisher=_noop,
        )  # fmt: skip
    async with admin.begin() as c:
        await c.execute(
            text("UPDATE jobs SET status = 'running', attempts = 1, "
                 "updated_at = now() - interval '1 hour' WHERE id = :id"),
            {"id": job.job_id},
        )  # fmt: skip
    assert job.job_id not in await _sweep(world)
    run = await _scalar(
        world,
        world.ta,
        world.wa,
        "SELECT status, error_code FROM agent_runs WHERE id = :id",
        id=run_id,
    )
    assert (run.status, run.error_code) == ("failed", "interrupted")
    assert await _audit_count(world, "agent.run.failed", run_id) == 1
    assert await _redeliver(world, job.job_id) == "skipped"


async def _noop(*_a, **_k) -> None:
    return None


@pytest.mark.asyncio
async def test_recovery_is_tenant_scoped(world, admin) -> None:
    run_a = await _run(world)
    async with world.sessions() as s:
        run_b = await service.create_run(
            s, world.outsider_id, world.tb, world.wb, world.product_b,
            kind="seo", focus="crm", idempotency_key=f"b-{uuid4()}",
        )  # fmt: skip
    job_a, job_b = await _job_row(world, run_a), await _job_row(world, run_b, world.tb, world.wb)
    await _simulate_loss(admin, run_a, attempts=2)
    await _simulate_loss(admin, run_b, attempts=2)
    await _sweep(world)
    for run, tenant, workspace in ((run_a, world.ta, world.wa), (run_b, world.tb, world.wb)):
        row = await _research_row(world, run, tenant, workspace)
        assert (row.status, row.error_code, row.q_status) == ("failed", "interrupted", "released")
        assert await _audit_count(world, "research.run.failed", run, tenant, workspace) == 1
    # tenant A's identifiers never reach tenant B's rows: a hook given A's run id under B is inert
    run_c = await _run(world)
    await _simulate_loss(admin, run_c, attempts=1)
    foreign = JobContext(job_b.id, world.tb, world.wb, "research.run", 1,
                         {"research_run_id": str(run_c)}, 2, world.sessions)  # fmt: skip
    await research_jobs.settle_interrupted_research(foreign)
    still = await _research_row(world, run_c)
    assert (still.status, still.q_status) == ("running", "active")
    # B's context cannot even see A's rows through RLS
    assert await _research_row(world, run_c, world.tb, world.wb) is None
    # the SQL function returns identifiers only (no domain columns), including for the other tenant
    async with world.sessions() as s:
        async with s.begin():
            await s.execute(text("SET LOCAL ROLE aura_runtime"))
            cols = (
                await s.execute(text("SELECT * FROM sweep_stale_jobs(100000, 100000, 10)"))
            ).keys()
    assert set(cols) == {"job_id", "tenant_id", "workspace_id", "job_type", "job_payload",
                         "job_attempts", "outcome"}  # fmt: skip
    assert job_a.id != job_b.id
