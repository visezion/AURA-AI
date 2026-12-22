from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

RUNTIME_DATABASE_ROLE = "aura_runtime"
TENANT_SETTING = "aura.tenant_id"
WORKSPACE_SETTING = "aura.workspace_id"


@asynccontextmanager
async def tenant_transaction(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID | None = None
) -> AsyncIterator[AsyncSession]:
    """Open a transaction under the restricted role and transaction-local tenant context."""
    async with session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        await session.execute(
            text("SELECT set_config(:setting, :value, true)"),
            {"setting": TENANT_SETTING, "value": str(tenant_id)},
        )
        await session.execute(
            text("SELECT set_config(:setting, :value, true)"),
            {"setting": WORKSPACE_SETTING, "value": str(workspace_id or "")},
        )
        yield session
