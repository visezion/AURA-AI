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
    AUDIT_READ = "audit:read"
    AUDIT_RETENTION_MANAGE = "audit:retention"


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
            Permission.AUDIT_READ,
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
        if identity.token_id is not None:
            role, permissions = restrict_for_token(identity, tenant_id, workspace_id, role)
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


def restrict_for_token(
    identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID, role: MembershipRole
) -> tuple[MembershipRole, frozenset[Permission]]:
    """Intersect the user's CURRENT role with a personal access token's role cap and scopes.

    A token is bound to one workspace, never exceeds the role it was issued with or the user's
    current role, and cannot approve content unless it carries ``content:approve``.
    """
    if identity.token_tenant_id != tenant_id or identity.token_workspace_id != workspace_id:
        raise AuthorizationDeniedError
    try:
        cap = MembershipRole(identity.token_role)
    except ValueError as exc:
        raise AuthorizationDeniedError from exc
    if cap is MembershipRole.OWNER:
        raise AuthorizationDeniedError
    effective = role if ROLE_RANK[role] <= ROLE_RANK[cap] else cap
    permissions = ROLE_PERMISSIONS[effective]
    if "content:approve" not in identity.token_scopes:
        permissions = permissions - {Permission.CONTENT_APPROVE}
    # Tokens never manage membership, billing, tenant export, AI keys, channels or automation.
    permissions = permissions & frozenset(
        {Permission.WORKSPACE_READ, Permission.WORKSPACE_WRITE, Permission.CONTENT_APPROVE}
    )
    return effective, permissions


async def authorize_tenant(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    permission: Permission,
) -> AuthorizationContext:
    """Authorize a tenant-level action using the caller's highest active role in the tenant.

    The returned ``workspace_id`` is a workspace in which the caller holds that role; it is the
    attribution scope for tenant-level audit and quota records. Personal access tokens are
    workspace-bound and never reach tenant-level actions.
    """
    if identity.token_id is not None:
        raise AuthorizationDeniedError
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
