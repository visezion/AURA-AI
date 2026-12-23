"""Job handler and hourly sweeper for ``analytics.rollup``; imported by ``app.worker.handlers``."""

import logging
from datetime import UTC, date, datetime
from uuid import UUID

from redis.asyncio import Redis
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.analytics.rollup import rollup_workspace
from app.core.cache import tenant_key
from app.core.config import get_settings
from app.core.jobs import JobContext, enqueue_job, register_handler
from app.core.tenancy import RUNTIME_DATABASE_ROLE

logger = logging.getLogger("aura.analytics")
ROLLUP_JOB = "analytics.rollup"
SWEEP_LIMIT = 2000


@register_handler(ROLLUP_JOB)
async def analytics_rollup(context: JobContext) -> None:
    redis = Redis.from_url(
        get_settings().valkey_url, decode_responses=True, socket_connect_timeout=2, socket_timeout=5
    )

    async def dropped(site_id: UUID, day: date) -> int:
        key = tenant_key(
            context.tenant_id, context.workspace_id, "ana-drop", f"{site_id}-{day.isoformat()}"
        )
        try:
            return int(await redis.get(key) or 0)
        except (RedisError, OSError, ValueError):
            return 0

    try:
        async with context.session_factory() as session:
            summary = await rollup_workspace(
                session, context.tenant_id, context.workspace_id, dropped_lookup=dropped
            )
        logger.info(
            "analytics rollup complete",
            extra={"sites": summary.sites, "days": summary.days_written},
        )
    finally:
        await redis.aclose()


async def sweep_analytics(
    session_factory: async_sessionmaker[AsyncSession], *, now: datetime | None = None
) -> int:
    """Enqueue one rollup job per workspace that owns sites or tracked links (idempotent/hour)."""
    now = now or datetime.now(UTC)
    async with session_factory() as session, session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        rows = (
            await session.execute(
                text("SELECT tenant_id, workspace_id FROM due_analytics_workspaces(:limit)"),
                {"limit": SWEEP_LIMIT},
            )
        ).all()
    hour = now.strftime("%Y%m%d%H")
    enqueued = 0
    for row in rows:
        async with session_factory() as session:
            await enqueue_job(
                session,
                row.tenant_id,
                row.workspace_id,
                ROLLUP_JOB,
                {"hour": hour},
                f"{ROLLUP_JOB}:{row.workspace_id}:{hour}",
            )
        enqueued += 1
    return enqueued
