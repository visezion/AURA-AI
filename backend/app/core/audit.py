from contextvars import ContextVar
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

# Set by personal-access-token authentication so every audit event written while serving the
# request records the token it was performed with (``via_token_id``).
current_token_id: ContextVar[UUID | None] = ContextVar("aura_current_token_id", default=None)


async def write_audit_event(
    session: AsyncSession,
    *,
    tenant_id: UUID,
    workspace_id: UUID,
    actor_user_id: UUID,
    action: str,
    resource_type: str,
    resource_id: UUID,
    idempotency_key: str,
) -> None:
    """Append an audit event inside the caller's open tenant transaction.

    Replays of the same (tenant, action, idempotency_key) are absorbed so retried mutations
    never create duplicate evidence.
    """
    await session.execute(
        text(
            "INSERT INTO audit_events (id, tenant_id, workspace_id, actor_user_id, action, "
            "resource_type, resource_id, idempotency_key, via_token_id) VALUES (:id, "
            ":tenant_id, :workspace_id, :actor_user_id, :action, :resource_type, :resource_id, "
            ":idempotency_key, :via_token_id) "
            "ON CONFLICT (tenant_id, action, idempotency_key) DO NOTHING"
        ),
        {
            "id": uuid4(),
            "tenant_id": tenant_id,
            "workspace_id": workspace_id,
            "actor_user_id": actor_user_id,
            "action": action,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "idempotency_key": idempotency_key,
            "via_token_id": current_token_id.get(),
        },
    )
