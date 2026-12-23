"""Beat entry point for audit retention (see migration 20261230_0023)."""

import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.tenancy import RUNTIME_DATABASE_ROLE

logger = logging.getLogger("aura.audit.retention")
PURGE_BATCH = 5000


async def purge_expired_audit(
    session_factory: async_sessionmaker[AsyncSession], batch: int = PURGE_BATCH
) -> int:
    """Delete expired audit events in bounded batches; returns the number of rows removed.

    The SECURITY DEFINER function is the only delete path: it honours each tenant's retention
    setting and writes an ``audit.retention_purged`` summary event in the same transaction.
    """
    async with session_factory() as session, session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        rows = (
            await session.execute(
                text("SELECT out_tenant_id, out_deleted FROM purge_expired_audit_events(:n)"),
                {"n": batch},
            )
        ).all()
    total = sum(row.out_deleted for row in rows)
    if total:
        logger.info("audit retention purged %s events across %s tenants", total, len(rows))
    return total
