# ruff: noqa: S608, E501 - interpolated SQL fragments are module constants, never user input
"""Time-boxed, reasoned, owner-approved support access to tenant content.

Flow: a support/super_admin requests access (reason + duration, audited to the platform audit
log) -> a tenant owner approves or declines -> access ends at ``expires_at`` or on revoke by
either side. Every step is audited (platform audit for the admin, tenant audit for the owner).

Enforcement hook: any future platform endpoint that reads tenant content MUST call
``has_active_support_grant`` and, only when it returns true, open a regular
``tenant_transaction`` for that tenant. No such endpoint exists today; admins have no content
access path, and the grant record is the prerequisite for building one.
"""

from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin.service import AdminContext, _call, translate_database_error
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationDeniedError, Permission, authorize_tenant
from app.core.lifecycle import LifecycleError
from app.core.tenancy import tenant_transaction
from app.models import MembershipRole

COLUMNS = (
    "id, tenant_id, requested_by, reason, duration_minutes, status, approved_by, approved_at, "
    "expires_at, revoked_at, created_at"
)


class SupportGrant(BaseModel):
    id: UUID
    tenant_id: UUID
    requested_by: UUID
    reason: str
    duration_minutes: int
    status: str
    approved_by: UUID | None
    approved_at: datetime | None
    expires_at: datetime | None
    revoked_at: datetime | None
    created_at: datetime
    effective: bool = False


def _grant(row: Any) -> SupportGrant:
    grant = SupportGrant.model_validate(row, from_attributes=True)
    grant.effective = (
        grant.status == "approved" and grant.expires_at is not None and bool(row.is_effective)
    )
    return grant


SELECT = f"SELECT {COLUMNS}, (status = 'approved' AND expires_at > now()) AS is_effective"


async def has_active_support_grant(
    session: AsyncSession, tenant_id: UUID, admin_user_id: UUID
) -> bool:
    async with tenant_transaction(session, tenant_id):
        row = await session.execute(
            text(
                "SELECT 1 FROM support_access_grants WHERE tenant_id = :t AND requested_by = :u "
                "AND status = 'approved' AND expires_at > now() LIMIT 1"
            ),
            {"t": tenant_id, "u": admin_user_id},
        )
        return row.first() is not None


async def request_access(
    session: AsyncSession,
    admin: AdminContext,
    tenant_id: UUID,
    reason: str,
    duration_minutes: int,
    key: str,
) -> SupportGrant:
    """Audited on the platform log first (also verifies the admin role), then recorded."""
    await _call(
        session,
        "SELECT admin_record_action(:a, 'support', 'support_access.request', :t, "
        "'support_access', NULL, :r, :k)",
        {"a": admin.user_id, "t": tenant_id, "r": reason, "k": key},
    )
    grant_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id):
            exists = await session.execute(
                text("SELECT 1 FROM organizations WHERE id = :t"), {"t": tenant_id}
            )
            if exists.first() is None:
                raise LifecycleError("tenant_not_found", 404)
            # Idempotent: the same admin/tenant/key resolves to the same pending request.
            row = (
                await session.execute(
                    text(
                        "INSERT INTO support_access_grants (id, tenant_id, requested_by, reason, "
                        "duration_minutes) SELECT :id, :t, :u, :r, :d WHERE NOT EXISTS ("
                        "SELECT 1 FROM support_access_grants WHERE tenant_id = :t "
                        "AND requested_by = :u AND status = 'pending') "
                        f"RETURNING {COLUMNS}, false AS is_effective"
                    ),
                    {
                        "id": grant_id,
                        "t": tenant_id,
                        "u": admin.user_id,
                        "r": reason,
                        "d": duration_minutes,
                    },
                )
            ).one_or_none()
            if row is None:
                row = (
                    await session.execute(
                        text(
                            f"{SELECT} FROM support_access_grants WHERE tenant_id = :t "
                            "AND requested_by = :u AND status = 'pending' ORDER BY created_at LIMIT 1"
                        ),
                        {"t": tenant_id, "u": admin.user_id},
                    )
                ).one()
    except DBAPIError as exc:
        raise translate_database_error(exc) from exc
    return _grant(row)


async def admin_revoke(
    session: AsyncSession, admin: AdminContext, tenant_id: UUID, grant_id: UUID, key: str
) -> SupportGrant:
    await _call(
        session,
        "SELECT admin_record_action(:a, 'support', 'support_access.revoke', :t, "
        "'support_access', :g, NULL, :k)",
        {"a": admin.user_id, "t": tenant_id, "g": str(grant_id), "k": key},
    )
    return await _set_status(session, tenant_id, grant_id, "revoked", requested_by=admin.user_id)


async def _owner_context(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> Any:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_READ)
    if ctx.role is not MembershipRole.OWNER:
        raise AuthorizationDeniedError
    return ctx


async def list_for_tenant(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[SupportGrant]:
    await _owner_context(session, identity, tenant_id)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(
                    f"{SELECT} FROM support_access_grants WHERE tenant_id = :t "
                    "ORDER BY created_at DESC, id LIMIT 50"
                ),
                {"t": tenant_id},
            )
        ).all()
    return [_grant(row) for row in rows]


async def owner_decide(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    grant_id: UUID,
    decision: str,
    key: str,
) -> SupportGrant:
    """decision: approve | decline | revoke. Only an owner of the tenant may decide."""
    ctx = await _owner_context(session, identity, tenant_id)
    target = {"approve": "approved", "decline": "declined", "revoke": "revoked"}[decision]
    grant = await _set_status(session, tenant_id, grant_id, target, approver=ctx.user_id)
    async with tenant_transaction(session, tenant_id, ctx.workspace_id):
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=ctx.workspace_id,
            actor_user_id=ctx.user_id,
            action=f"support_access.{decision}",
            resource_type="support_access_grant",
            resource_id=grant_id,
            idempotency_key=key,
        )
    return grant


async def _set_status(
    session: AsyncSession,
    tenant_id: UUID,
    grant_id: UUID,
    target: str,
    *,
    approver: UUID | None = None,
    requested_by: UUID | None = None,
) -> SupportGrant:
    allowed_from = {
        "approved": ("pending",),
        "declined": ("pending",),
        "revoked": ("pending", "approved"),
    }[target]
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(
                    "UPDATE support_access_grants SET status = CAST(:target AS varchar), updated_at = now(), "
                    "approved_by = CASE WHEN CAST(:target AS varchar) = 'approved' THEN :approver "
                    "ELSE approved_by END, "
                    "approved_at = CASE WHEN CAST(:target AS varchar) = 'approved' THEN now() ELSE approved_at END, "
                    "expires_at = CASE WHEN CAST(:target AS varchar) = 'approved' "
                    "THEN now() + make_interval(mins => duration_minutes) ELSE expires_at END, "
                    "revoked_at = CASE WHEN CAST(:target AS varchar) = 'revoked' THEN now() ELSE revoked_at END "
                    "WHERE id = :id AND tenant_id = :t AND status = ANY(CAST(:allowed AS varchar[])) "
                    "AND (CAST(:requested_by AS uuid) IS NULL OR requested_by = :requested_by) "
                    f"RETURNING {COLUMNS}, (status = 'approved' AND expires_at > now()) "
                    "AS is_effective"
                ),
                {
                    "target": target,
                    "approver": approver,
                    "id": grant_id,
                    "t": tenant_id,
                    "allowed": list(allowed_from),
                    "requested_by": requested_by,
                },
            )
        ).one_or_none()
        if row is None:  # replay (already in target state) or unknown id
            row = (
                await session.execute(
                    text(
                        f"{SELECT} FROM support_access_grants WHERE id = :id AND tenant_id = :t "
                        "AND status = :target"
                    ),
                    {"id": grant_id, "t": tenant_id, "target": target},
                )
            ).one_or_none()
        if row is None:
            raise LifecycleError("support_grant_unavailable", 409)
    return _grant(row)
