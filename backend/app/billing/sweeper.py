"""Grace-period and trial expiry sweeper (cross-tenant, identifiers only)."""

import logging

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.tenancy import RUNTIME_DATABASE_ROLE

logger = logging.getLogger("aura.billing.sweeper")


async def expire_grace(
    session_factory: async_sessionmaker[AsyncSession], *, limit: int = 500
) -> int:
    """Suspend subscriptions whose grace window elapsed and expire unconverted trials.

    The SECURITY DEFINER function appends a ``subscription_events`` row per transition.
    """
    async with session_factory() as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            rows = (
                await session.execute(
                    text("SELECT tenant_id FROM billing_expire_grace(:limit)"), {"limit": limit}
                )
            ).all()
    if rows:
        logger.info("subscriptions moved by sweeper", extra={"count": len(rows)})
    return len(rows)
