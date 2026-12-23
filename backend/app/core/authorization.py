from enum import StrEnum
from uuid import UUID

from pydantic import BaseModel, ConfigDict
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.tenancy import tenant_transaction
from app.models import MembershipRole


class Permission(StrEnum):
    WORKSPACE_READ = "workspace:read"
    WORKSPACE_WRITE = "workspace:write"
    MEMBERSHIP_MANAGE = "membership:manage"
    BILLING_MANAGE = "billing:manage"
    WORKSPACE_MANAGE = "workspace:manage"
    TENANT_EXPORT = "tenant:export"
    AI_MANAGE = "ai:manage"
    EMAIL_MANAGE = "email:manage"
    CONTENT_APPROVE = "content:approve"
    CHANNEL_MANAGE = "channel:manage"
    AUTOMATION_MANAGE = "automation:manage"


ROLE_PERMISSIONS: dict[MembershipRole, frozenset[Permission]] = {
    MembershipRole.OWNER: frozenset(Permission),
    MembershipRole.ADMIN: frozenset(
        {
            Permission.WORKSPACE_READ,
            Permission.WORKSPACE_WRITE,
            Permission.MEMBERSHIP_MANAGE,
            Permission.WORKSPACE_MANAGE,
            Permission.AI_MANAGE,
            Permission.EMAIL_MANAGE,
            Permission.CONTENT_APPROVE,
            Permission.CHANNEL_MANAGE,
            Permission.AUTOMATION_MANAGE,
        }
    ),
    MembershipRole.OPERATOR: frozenset(
        {Permission.WORKSPACE_READ, Permission.WORKSPACE_WRITE, Permission.CONTENT_APPROVE}
    ),
    MembershipRole.VIEWER: frozenset({Permission.WORKSPACE_READ}),
}


class AuthorizationContext(BaseModel):
    model_config = ConfigDict(frozen=True)

    user_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    role: MembershipRole
    permissions: frozenset[Permission]


class AuthorizationDeniedError(Exception):
    """Opaque default-deny result; callers must not reveal which lookup failed."""


async def authorize_membership(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    permission: Permission,
) -> AuthorizationContext:
    async with tenant_transaction(session, tenant_id, workspace_id):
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
                    "SELECT m.role FROM memberships m "
                    "JOIN workspaces w ON w.id = m.workspace_id AND w.tenant_id = m.tenant_id "
                    "WHERE m.tenant_id = :tenant_id AND m.workspace_id = :workspace_id "
                    "AND m.user_id = :user_id AND m.status = 'active' AND w.status = 'active'"
                ),
                {
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "user_id": resolved.user_id,
                },
            )
        ).one_or_none()
        if membership is None:
            raise AuthorizationDeniedError

        role = MembershipRole(membership.role)
        permissions = ROLE_PERMISSIONS[role]
        if permission not in permissions:
            raise AuthorizationDeniedError

        return AuthorizationContext(
            user_id=resolved.user_id,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            role=role,
            permissions=permissions,
        )


ROLE_RANK = {
    MembershipRole.VIEWER: 0,
    MembershipRole.OPERATOR: 1,
    MembershipRole.ADMIN: 2,
    MembershipRole.OWNER: 3,
}


async def authorize_tenant(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    permission: Permission,
) -> AuthorizationContext:
    """Authorize a tenant-level action using the caller's highest active role in the tenant.

    The returned ``workspace_id`` is a workspace in which the caller holds that role; it is the
    attribution scope for tenant-level audit and quota records.
    """
    async with tenant_transaction(session, tenant_id):
        resolved = (
            await session.execute(
                text("SELECT user_id, is_active FROM resolve_platform_user(:issuer, :subject)"),
                {"issuer": identity.issuer, "subject": identity.subject},
            )
        ).one_or_none()
        if resolved is None or not resolved.is_active:
            raise AuthorizationDeniedError
        rows = (
            await session.execute(
                text(
                    "SELECT m.workspace_id, m.role FROM memberships m "
                    "JOIN workspaces w ON w.id = m.workspace_id AND w.tenant_id = m.tenant_id "
                    "WHERE m.tenant_id = :tenant_id AND m.user_id = :user_id "
                    "AND m.status = 'active' AND w.status = 'active' "
                    "ORDER BY m.created_at, m.id"
                ),
                {"tenant_id": tenant_id, "user_id": resolved.user_id},
            )
        ).all()
        if not rows:
            raise AuthorizationDeniedError
        best = max(rows, key=lambda row: ROLE_RANK[MembershipRole(row.role)])
        role = MembershipRole(best.role)
        permissions = ROLE_PERMISSIONS[role]
        if permission not in permissions:
            raise AuthorizationDeniedError
        return AuthorizationContext(
            user_id=resolved.user_id,
            tenant_id=tenant_id,
            workspace_id=best.workspace_id,
            role=role,
            permissions=permissions,
        )
