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
    AI_MANAGE = "ai:manage"


ROLE_PERMISSIONS: dict[MembershipRole, frozenset[Permission]] = {
    MembershipRole.OWNER: frozenset(Permission),
    MembershipRole.ADMIN: frozenset(
        {
            Permission.WORKSPACE_READ,
            Permission.WORKSPACE_WRITE,
            Permission.MEMBERSHIP_MANAGE,
            Permission.AI_MANAGE,
        }
    ),
    MembershipRole.OPERATOR: frozenset({Permission.WORKSPACE_READ, Permission.WORKSPACE_WRITE}),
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
                    "SELECT role FROM memberships "
                    "WHERE tenant_id = :tenant_id AND workspace_id = :workspace_id "
                    "AND user_id = :user_id AND status = 'active'"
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
