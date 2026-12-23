# ruff: noqa: S608 - interpolated SQL fragments are module constants, never user input
"""Emergency stops: platform-wide (null tenant) and tenant-level, optionally per capability."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError
from app.core.tenancy import tenant_transaction
from app.models import StopCapability


@dataclass(frozen=True)
class EmergencyStopRecord:
    id: UUID
    tenant_id: UUID | None
    capability: str
    reason: str
    engaged_at: datetime
    scope: str  # "tenant" or "platform"
    idempotent_replay: bool = False


_STOP_SQL = (
    "SELECT 1 FROM emergency_stops WHERE active "
    "AND capability IN ('all', :capability) "
    "AND (tenant_id IS NULL OR tenant_id = :tenant_id) LIMIT 1"
)


async def is_stopped_in_transaction(
    session: AsyncSession, tenant_id: UUID, capability: StopCapability | str
) -> bool:
    """Check inside an already-open tenant transaction. Callers must fail closed on errors."""
    row = await session.execute(
        text(_STOP_SQL), {"tenant_id": tenant_id, "capability": StopCapability(capability).value}
    )
    return row.first() is not None


async def is_stopped(
    session: AsyncSession, tenant_id: UUID, capability: StopCapability | str
) -> bool:
    """True when a platform-wide or tenant stop covers ``capability`` (or ``all``).

    Database errors propagate: callers must treat an unknown state as stopped.
    """
    async with tenant_transaction(session, tenant_id):
        return await is_stopped_in_transaction(session, tenant_id, capability)


async def _authorize_tenant_admin(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> tuple[UUID, UUID]:
    """Owner/admin of the tenant; returns (user_id, a workspace id for audit scoping)."""
    async with tenant_transaction(session, tenant_id):
        resolved = (
            await session.execute(
                text("SELECT user_id, is_active FROM resolve_platform_user(:issuer, :subject)"),
                {"issuer": identity.issuer, "subject": identity.subject},
            )
        ).one_or_none()
        if resolved is None or not resolved.is_active:
            raise AuthorizationDeniedError
        membership = (
            await session.execute(
                text(
                    "SELECT workspace_id FROM memberships WHERE tenant_id = :tenant_id "
                    "AND user_id = :user_id AND status = 'active' "
                    "AND role IN ('owner', 'admin') ORDER BY workspace_id LIMIT 1"
                ),
                {"tenant_id": tenant_id, "user_id": resolved.user_id},
            )
        ).one_or_none()
        if membership is None:
            raise AuthorizationDeniedError
        return resolved.user_id, membership.workspace_id


def _record(row, tenant_id: UUID, *, replay: bool = False) -> EmergencyStopRecord:
    return EmergencyStopRecord(
        id=row.id,
        tenant_id=row.tenant_id,
        capability=row.capability,
        reason=row.reason,
        engaged_at=row.created_at,
        scope="platform" if row.tenant_id is None else "tenant",
        idempotent_replay=replay,
    )


_COLUMNS = "id, tenant_id, capability, reason, created_at"


async def list_active_stops(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[EmergencyStopRecord]:
    await _authorize_tenant_admin(session, identity, tenant_id)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(f"SELECT {_COLUMNS} FROM emergency_stops WHERE active ORDER BY created_at, id")
            )
        ).all()
    return [_record(row, tenant_id) for row in rows]


async def engage_stop(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    capability: StopCapability,
    reason: str,
    idempotency_key: str,
) -> EmergencyStopRecord:
    user_id, workspace_id = await _authorize_tenant_admin(session, identity, tenant_id)
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(
                    "INSERT INTO emergency_stops (id, tenant_id, capability, reason, engaged_by) "
                    "VALUES (:id, :tenant_id, :capability, :reason, :user_id) "
                    "ON CONFLICT (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'"
                    "::uuid), capability) WHERE active DO NOTHING "
                    f"RETURNING {_COLUMNS}"
                ),
                {
                    "id": uuid4(),
                    "tenant_id": tenant_id,
                    "capability": capability.value,
                    "reason": reason,
                    "user_id": user_id,
                },
            )
        ).one_or_none()
        replay = row is None
        if row is None:
            row = (
                await session.execute(
                    text(
                        f"SELECT {_COLUMNS} FROM emergency_stops WHERE active "
                        "AND tenant_id = :tenant_id AND capability = :capability"
                    ),
                    {"tenant_id": tenant_id, "capability": capability.value},
                )
            ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=user_id,
            action="emergency_stop.engaged",
            resource_type="emergency_stop",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
    return _record(row, tenant_id, replay=replay)


async def release_stop(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    capability: StopCapability,
    idempotency_key: str,
) -> bool:
    """Release the tenant's own stop. Platform-wide stops cannot be released here."""
    user_id, workspace_id = await _authorize_tenant_admin(session, identity, tenant_id)
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(
                    "UPDATE emergency_stops SET active = false, released_at = now(), "
                    "released_by = :user_id, updated_at = now() "
                    "WHERE active AND tenant_id = :tenant_id AND capability = :capability "
                    "RETURNING id"
                ),
                {"tenant_id": tenant_id, "capability": capability.value, "user_id": user_id},
            )
        ).one_or_none()
        if row is None:
            return False
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=user_id,
            action="emergency_stop.released",
            resource_type="emergency_stop",
            resource_id=row.id,
            idempotency_key=idempotency_key,
        )
    return True
