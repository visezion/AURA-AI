"""Organization, workspace, membership and invitation lifecycle (AURA-018)."""
# ruff: noqa: S608 - SQL fragments are static column lists; all values are bound parameters.

import asyncio
import hashlib
import logging
import re
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import (
    AuthorizationDeniedError,
    Permission,
    authorize_tenant,
)
from app.core.catalog import identity_workspaces
from app.core.config import DeploymentModel, Settings
from app.core.entitlements import EntitlementDeniedError, commit_reservation, reserve_quota
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.models import MembershipRole

logger = logging.getLogger("aura.lifecycle")

WORKSPACE_ENTITLEMENT = "workspaces.count"
MEMBER_ENTITLEMENT = "members.count"
INVITATION_TTL_DAYS = 7
DEFAULT_SUBSCRIPTION_DAYS = 3650


class LifecycleError(Exception):
    def __init__(self, code: str, status_code: int = 409) -> None:
        self.code = code
        self.status_code = status_code
        super().__init__(code)


class WorkspaceView(BaseModel):
    id: UUID
    name: str
    slug: str
    status: str
    version: int


class MemberView(BaseModel):
    membership_id: UUID
    user_id: UUID
    display_name: str
    email: str
    role: str
    workspace_id: UUID
    status: str
    version: int


class InvitationView(BaseModel):
    invitation_id: UUID
    email: str
    role: str
    workspace_id: UUID
    expires_at: datetime
    created_at: datetime


@dataclass(frozen=True)
class OrganizationCreated:
    tenant_id: UUID
    tenant_name: str
    workspace_id: UUID
    workspace_name: str
    membership_role: str
    idempotent_replay: bool


@dataclass(frozen=True)
class InvitationCreated:
    invitation_id: UUID
    expires_at: datetime
    accept_token: str | None
    idempotent_replay: bool


@dataclass(frozen=True)
class AcceptedInvitation:
    membership_id: UUID
    tenant_id: UUID
    workspace_id: UUID
    role: str


@asynccontextmanager
async def runtime_transaction(session: AsyncSession) -> AsyncIterator[AsyncSession]:
    """Restricted-role transaction without tenant context (identity functions only)."""
    async with session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        yield session


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def slugify(value: str, fallback: str = "main") -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:80].strip("-")
    return slug if len(slug) >= 2 else fallback


async def record_audit(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    actor_user_id: UUID,
    action: str,
    resource_type: str,
    resource_id: UUID,
    idempotency_key: str | None = None,
) -> None:
    await session.execute(
        text(
            "INSERT INTO audit_events "
            "(id, tenant_id, workspace_id, actor_user_id, action, resource_type, resource_id, "
            "idempotency_key) VALUES (:id, :tenant_id, :workspace_id, :actor_user_id, :action, "
            ":resource_type, :resource_id, :idempotency_key)"
        ),
        {
            "id": uuid4(),
            "tenant_id": tenant_id,
            "workspace_id": workspace_id,
            "actor_user_id": actor_user_id,
            "action": action,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "idempotency_key": idempotency_key or str(uuid4()),
        },
    )


async def ensure_stock_capacity(
    session: AsyncSession, tenant_id: UUID, entitlement_key: str, active_count: int
) -> None:
    """Read-only check that one more active unit fits the entitlement (call in a tenant tx)."""
    subscription = (
        await session.execute(
            text(
                "SELECT plan_version_id FROM subscriptions WHERE tenant_id = :tenant_id "
                "AND status IN ('trial', 'active', 'grace') "
                "AND current_period_start <= now() AND current_period_end > now()"
            ),
            {"tenant_id": tenant_id},
        )
    ).one_or_none()
    if subscription is None:
        raise EntitlementDeniedError("subscription_inactive")
    entitlement = (
        await session.execute(
            text(
                "SELECT COALESCE(o.enabled_override, p.enabled) AS enabled, "
                "COALESCE(o.limit_mode, p.limit_mode) AS limit_mode, "
                "CASE WHEN o.limit_mode IS NULL THEN p.limit_value ELSE o.limit_value END "
                "AS limit_value FROM plan_entitlements p LEFT JOIN entitlement_overrides o "
                "ON o.tenant_id = :tenant_id AND o.entitlement_key = p.entitlement_key "
                "WHERE p.plan_version_id = :plan_version_id AND p.entitlement_key = :key"
            ),
            {
                "tenant_id": tenant_id,
                "plan_version_id": subscription.plan_version_id,
                "key": entitlement_key,
            },
        )
    ).one_or_none()
    if entitlement is None or not entitlement.enabled:
        raise EntitlementDeniedError("entitlement_disabled")
    if (
        entitlement.limit_mode == "finite"
        and entitlement.limit_value is not None
        and active_count + 1 > entitlement.limit_value
    ):
        raise EntitlementDeniedError("quota_exceeded")


async def provision_user(session: AsyncSession, identity: IdentityPrincipal) -> UUID:
    """Create or refresh the platform user for a verified identity through the DB function."""
    if not identity.email:
        raise LifecycleError("identity_email_required", 403)
    display_name = identity.display_name or identity.email.split("@")[0]
    try:
        async with runtime_transaction(session):
            user_id = (
                await session.execute(
                    text("SELECT provision_platform_user(:issuer, :subject, :email, :name)"),
                    {
                        "issuer": identity.issuer,
                        "subject": identity.subject,
                        # An unverified claim must never reserve or squat a mailbox address.
                        "email": identity.email if identity.email_verified else None,
                        "name": display_name,
                    },
                )
            ).scalar_one_or_none()
    except IntegrityError as exc:
        raise LifecycleError("identity_conflict", 409) from exc
    if user_id is None:
        raise AuthorizationDeniedError
    return user_id


# ---------------------------------------------------------------------------------------------
# Organizations
# ---------------------------------------------------------------------------------------------


async def create_organization(
    session: AsyncSession,
    identity: IdentityPrincipal,
    settings: Settings,
    *,
    name: str,
    slug: str,
    workspace_name: str,
    idempotency_key: str,
) -> OrganizationCreated:
    user_id = await provision_user(session, identity)
    replay = await _existing_organization(
        session, user_id, idempotency_key, slug=slug, name=name, workspace_name=workspace_name
    )
    if replay is not None:
        return replay
    await _ensure_registration_allowed(session, identity, settings)

    async with runtime_transaction(session):
        plan_version_id = (
            await session.execute(
                text(
                    "SELECT pv.id FROM plans p JOIN plan_versions pv ON pv.plan_id = p.id "
                    "WHERE p.code = :code AND pv.status = 'active' "
                    "ORDER BY pv.version DESC LIMIT 1"
                ),
                {"code": settings.default_plan_code},
            )
        ).scalar_one_or_none()
    if plan_version_id is None:
        raise LifecycleError("default_plan_unavailable", 409)

    tenant_id, workspace_id, membership_id = uuid4(), uuid4(), uuid4()
    try:
        async with tenant_transaction(session, tenant_id, workspace_id):
            await session.execute(
                text(
                    "INSERT INTO organizations (id, slug, name, creation_user_id, "
                    "creation_idempotency_key) VALUES (:id, :slug, :name, :user_id, :key)"
                ),
                {
                    "id": tenant_id,
                    "slug": slug,
                    "name": name,
                    "user_id": user_id,
                    "key": idempotency_key,
                },
            )
            await session.execute(
                text(
                    "INSERT INTO workspaces (id, tenant_id, slug, name) "
                    "VALUES (:id, :tenant_id, :slug, :name)"
                ),
                {
                    "id": workspace_id,
                    "tenant_id": tenant_id,
                    "slug": slugify(workspace_name),
                    "name": workspace_name,
                },
            )
            await session.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :tenant_id, :workspace_id, :user_id, 'active', 'owner')"
                ),
                {
                    "id": membership_id,
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "user_id": user_id,
                },
            )
            await session.execute(
                text(
                    "INSERT INTO subscriptions (id, tenant_id, plan_version_id, status, "
                    "current_period_start, current_period_end) VALUES (:id, :tenant_id, "
                    ":plan_version_id, CAST(:status AS subscription_status), now(), "
                    "now() + make_interval(days => :days))"
                ),
                {
                    "id": uuid4(),
                    "tenant_id": tenant_id,
                    "plan_version_id": plan_version_id,
                    "status": "trial" if settings.trial_days > 0 else "active",
                    "days": settings.trial_days or DEFAULT_SUBSCRIPTION_DAYS,
                },
            )
            for entitlement_key in (WORKSPACE_ENTITLEMENT, MEMBER_ENTITLEMENT):
                await session.execute(
                    text(
                        "INSERT INTO usage_events (id, tenant_id, workspace_id, entitlement_key, "
                        "quantity, idempotency_key, occurred_at) "
                        "SELECT CAST(:id AS uuid), CAST(:tenant_id AS uuid), "
                        "CAST(:workspace_id AS uuid), CAST(:key AS varchar), 1, "
                        "CAST(:usage_key AS varchar), now() "
                        "WHERE EXISTS (SELECT 1 FROM plan_entitlements "
                        "WHERE plan_version_id = :plan_version_id "
                        "AND entitlement_key = CAST(:key AS varchar) "
                        "AND enabled)"
                    ),
                    {
                        "id": uuid4(),
                        "tenant_id": tenant_id,
                        "workspace_id": workspace_id,
                        "key": entitlement_key,
                        "usage_key": f"onboarding:{tenant_id}",
                        "plan_version_id": plan_version_id,
                    },
                )
            await record_audit(
                session,
                tenant_id,
                workspace_id,
                user_id,
                "organization.created",
                "organization",
                tenant_id,
                idempotency_key,
            )
    except IntegrityError as exc:
        message = str(exc.orig)
        if "uq_organizations_creation_idempotency" in message:
            replay = await _existing_organization(
                session,
                user_id,
                idempotency_key,
                slug=slug,
                name=name,
                workspace_name=workspace_name,
            )
            if replay is not None:
                return replay
        if "uq_organizations_slug" in message:
            raise LifecycleError("slug_taken", 409) from exc
        raise
    await _enqueue_bundled_brain(settings, tenant_id)
    return OrganizationCreated(tenant_id, name, workspace_id, workspace_name, "owner", False)


async def _enqueue_bundled_brain(settings: Settings, tenant_id: UUID) -> None:
    """Hint the worker to provision the bundled local brain. Best effort: never fails or delays
    organization creation (a lost hint is picked up by the periodic sweep)."""
    if not settings.ai_bundled_local_brain_url:
        return
    try:
        from app.worker.celery_app import celery_app

        await asyncio.wait_for(
            asyncio.to_thread(
                celery_app.send_task, "aura.provision_bundled_brain", args=[str(tenant_id)]
            ),
            timeout=2.0,
        )
    except Exception as exc:
        logger.warning("bundled local brain enqueue skipped: %s", type(exc).__name__)


async def _ensure_registration_allowed(
    session: AsyncSession, identity: IdentityPrincipal, settings: Settings
) -> None:
    if settings.public_registration_enabled:
        return
    if (
        settings.bootstrap_allowed
        and settings.deployment_model
        in (DeploymentModel.SELF_HOSTED, DeploymentModel.PRIVATE_ENTERPRISE)
        and not await identity_workspaces(session, identity)
    ):
        return
    raise LifecycleError("registration_disabled", 403)


async def _existing_organization(
    session: AsyncSession,
    user_id: UUID,
    idempotency_key: str,
    *,
    slug: str,
    name: str,
    workspace_name: str,
) -> OrganizationCreated | None:
    async with runtime_transaction(session):
        tenant_id = (
            await session.execute(
                text("SELECT lookup_org_creation(:user_id, :key)"),
                {"user_id": user_id, "key": idempotency_key},
            )
        ).scalar_one_or_none()
    if tenant_id is None:
        return None
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(
                    "SELECT o.slug, o.name, w.id AS workspace_id, w.name AS workspace_name "
                    "FROM organizations o JOIN workspaces w ON w.tenant_id = o.id "
                    "WHERE o.id = :tenant_id ORDER BY w.created_at, w.id LIMIT 1"
                ),
                {"tenant_id": tenant_id},
            )
        ).one_or_none()
    if row is None:
        return None
    if (row.slug, row.name, row.workspace_name) != (slug, name, workspace_name):
        raise LifecycleError("idempotency_conflict", 409)
    return OrganizationCreated(
        tenant_id, row.name, row.workspace_id, row.workspace_name, "owner", True
    )


# ---------------------------------------------------------------------------------------------
# Workspaces
# ---------------------------------------------------------------------------------------------

_WORKSPACE_COLUMNS = "id, name, slug, status::text AS status, version"


async def list_workspaces(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[WorkspaceView]:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id):
        if Permission.WORKSPACE_MANAGE in ctx.permissions:
            rows = (
                await session.execute(
                    text(
                        f"SELECT {_WORKSPACE_COLUMNS} FROM workspaces "
                        "WHERE tenant_id = :tenant_id ORDER BY name, id LIMIT 500"
                    ),
                    {"tenant_id": tenant_id},
                )
            ).all()
        else:
            rows = (
                await session.execute(
                    text(
                        "SELECT w.id, w.name, w.slug, w.status::text AS status, w.version "
                        "FROM workspaces w JOIN memberships m ON m.workspace_id = w.id "
                        "AND m.tenant_id = w.tenant_id WHERE w.tenant_id = :tenant_id "
                        "AND m.user_id = :user_id AND m.status = 'active' "
                        "ORDER BY w.name, w.id LIMIT 500"
                    ),
                    {"tenant_id": tenant_id, "user_id": ctx.user_id},
                )
            ).all()
    return [WorkspaceView.model_validate(row._mapping) for row in rows]


async def create_workspace(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    name: str,
    slug: str,
    idempotency_key: str,
) -> tuple[WorkspaceView, bool]:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_MANAGE)
    reservation_key = f"workspace:create:{idempotency_key}"
    existing = await _workspace_by_key(session, tenant_id, idempotency_key)
    if existing is not None:
        if (existing.slug, existing.name) != (slug, name):
            raise LifecycleError("idempotency_conflict", 409)
        reservation = await reserve_quota(
            session, tenant_id, ctx.workspace_id, WORKSPACE_ENTITLEMENT, 1, reservation_key
        )
        await commit_reservation(session, tenant_id, ctx.workspace_id, reservation.reservation_id)
        return WorkspaceView.model_validate(existing._mapping), True

    reservation = await reserve_quota(
        session, tenant_id, ctx.workspace_id, WORKSPACE_ENTITLEMENT, 1, reservation_key
    )
    workspace_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id, ctx.workspace_id):
            created = (
                await session.execute(
                    text(
                        "INSERT INTO workspaces (id, tenant_id, slug, name, idempotency_key) "
                        "VALUES (:id, :tenant_id, :slug, :name, :key) "
                        f"RETURNING {_WORKSPACE_COLUMNS}"
                    ),
                    {
                        "id": workspace_id,
                        "tenant_id": tenant_id,
                        "slug": slug,
                        "name": name,
                        "key": idempotency_key,
                    },
                )
            ).one()
            await session.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :tenant_id, :workspace_id, :user_id, 'active', "
                    "CAST(:role AS membership_role))"
                ),
                {
                    "id": uuid4(),
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "user_id": ctx.user_id,
                    "role": ctx.role.value,
                },
            )
            await record_audit(
                session,
                tenant_id,
                workspace_id,
                ctx.user_id,
                "workspace.created",
                "workspace",
                workspace_id,
                idempotency_key,
            )
    except IntegrityError as exc:
        existing = await _workspace_by_key(session, tenant_id, idempotency_key)
        if existing is None:
            raise LifecycleError("workspace_slug_conflict", 409) from exc
        if (existing.slug, existing.name) != (slug, name):
            raise LifecycleError("idempotency_conflict", 409) from exc
        created = existing
    await commit_reservation(session, tenant_id, ctx.workspace_id, reservation.reservation_id)
    return WorkspaceView.model_validate(created._mapping), reservation.idempotent_replay


async def _workspace_by_key(session: AsyncSession, tenant_id: UUID, key: str):
    async with tenant_transaction(session, tenant_id):
        return (
            await session.execute(
                text(
                    f"SELECT {_WORKSPACE_COLUMNS} FROM workspaces "
                    "WHERE tenant_id = :tenant_id AND idempotency_key = :key"
                ),
                {"tenant_id": tenant_id, "key": key},
            )
        ).one_or_none()


async def change_workspace(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    version: int,
    action: str,
    name: str | None = None,
) -> WorkspaceView:
    """Rename (``update``), ``archive`` or ``restore`` a workspace with optimistic concurrency."""
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_MANAGE)
    async with tenant_transaction(session, tenant_id):
        current = (
            await session.execute(
                text(
                    f"SELECT {_WORKSPACE_COLUMNS} FROM workspaces "
                    "WHERE id = :id AND tenant_id = :tenant_id FOR UPDATE"
                ),
                {"id": workspace_id, "tenant_id": tenant_id},
            )
        ).one_or_none()
        if current is None:
            raise LifecycleError("not_found", 404)
        if current.version != version:
            raise LifecycleError("version_conflict", 409)
        new_status = current.status
        if action == "archive":
            if current.status != "active":
                raise LifecycleError("invalid_state", 409)
            new_status = "archived"
        elif action == "restore":
            if current.status != "archived":
                raise LifecycleError("invalid_state", 409)
            active = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM workspaces "
                        "WHERE tenant_id = :tenant_id AND status = 'active'"
                    ),
                    {"tenant_id": tenant_id},
                )
            ).scalar_one()
            await ensure_stock_capacity(session, tenant_id, WORKSPACE_ENTITLEMENT, active)
            new_status = "active"
        elif current.status != "active":
            raise LifecycleError("workspace_archived", 409)
        updated = (
            await session.execute(
                text(
                    "UPDATE workspaces SET name = COALESCE(:name, name), "
                    "status = CAST(:status AS record_status), version = version + 1, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :tenant_id "
                    f"RETURNING {_WORKSPACE_COLUMNS}"
                ),
                {"name": name, "status": new_status, "id": workspace_id, "tenant_id": tenant_id},
            )
        ).one()
        await record_audit(
            session,
            tenant_id,
            workspace_id,
            ctx.user_id,
            f"workspace.{'updated' if action == 'update' else action + 'd'}",
            "workspace",
            workspace_id,
        )
    return WorkspaceView.model_validate(updated._mapping)


# ---------------------------------------------------------------------------------------------
# Members
# ---------------------------------------------------------------------------------------------


async def list_members(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[MemberView]:
    await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id):
        return await _members(session)


async def _members(session: AsyncSession) -> list[MemberView]:
    rows = (await session.execute(text("SELECT * FROM list_tenant_members()"))).all()
    return [MemberView.model_validate(row._mapping) for row in rows]


async def _lock_membership_for_change(
    session: AsyncSession,
    tenant_id: UUID,
    membership_id: UUID,
    *,
    new_role: str | None,
    actor_role: MembershipRole,
):
    # Serialise owner changes by locking every active owner row in a stable order first.
    await session.execute(
        text(
            "SELECT id FROM memberships WHERE tenant_id = :tenant_id AND role = 'owner' "
            "AND status = 'active' ORDER BY id FOR UPDATE"
        ),
        {"tenant_id": tenant_id},
    )
    row = (
        await session.execute(
            text(
                "SELECT id, user_id, workspace_id, role::text AS role, status::text AS status, "
                "version FROM memberships WHERE id = :id AND tenant_id = :tenant_id FOR UPDATE"
            ),
            {"id": membership_id, "tenant_id": tenant_id},
        )
    ).one_or_none()
    if row is None:
        raise LifecycleError("not_found", 404)
    touches_owner = row.role == "owner" or new_role == "owner"
    if touches_owner and actor_role != MembershipRole.OWNER:
        raise AuthorizationDeniedError
    if row.role == "owner" and row.status == "active" and new_role != "owner":
        other_owners = (
            await session.execute(
                text(
                    "SELECT count(DISTINCT user_id) FROM memberships "
                    "WHERE tenant_id = :tenant_id AND role = 'owner' AND status = 'active' "
                    "AND id <> :id AND user_id <> :user_id"
                ),
                {"tenant_id": tenant_id, "id": membership_id, "user_id": row.user_id},
            )
        ).scalar_one()
        if other_owners == 0:
            raise LifecycleError("last_owner", 409)
    return row


async def update_member_role(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    membership_id: UUID,
    *,
    role: str,
    version: int,
) -> MemberView:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id):
        row = await _lock_membership_for_change(
            session, tenant_id, membership_id, new_role=role, actor_role=ctx.role
        )
        if row.version != version:
            raise LifecycleError("version_conflict", 409)
        await session.execute(
            text(
                "UPDATE memberships SET role = CAST(:role AS membership_role), "
                "version = version + 1, updated_at = now() "
                "WHERE id = :id AND tenant_id = :tenant_id"
            ),
            {"role": role, "id": membership_id, "tenant_id": tenant_id},
        )
        await record_audit(
            session,
            tenant_id,
            row.workspace_id,
            ctx.user_id,
            "membership.role_changed",
            "membership",
            membership_id,
        )
        members = await _members(session)
    return next(member for member in members if member.membership_id == membership_id)


async def remove_member(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    membership_id: UUID,
) -> None:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id):
        row = await _lock_membership_for_change(
            session, tenant_id, membership_id, new_role=None, actor_role=ctx.role
        )
        await session.execute(
            text("DELETE FROM memberships WHERE id = :id AND tenant_id = :tenant_id"),
            {"id": membership_id, "tenant_id": tenant_id},
        )
        await record_audit(
            session,
            tenant_id,
            row.workspace_id,
            ctx.user_id,
            "membership.removed",
            "membership",
            membership_id,
        )


# ---------------------------------------------------------------------------------------------
# Invitations
# ---------------------------------------------------------------------------------------------


async def create_invitation(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    email: str,
    role: str,
    workspace_id: UUID,
    idempotency_key: str,
) -> InvitationCreated:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    if role == "owner" and ctx.role != MembershipRole.OWNER:
        raise AuthorizationDeniedError
    normalized = email.strip().lower()
    token = secrets.token_urlsafe(32)
    invitation_id = uuid4()
    try:
        async with tenant_transaction(session, tenant_id):
            existing = (
                await session.execute(
                    text(
                        "SELECT id, expires_at, email_normalized, role::text AS role, "
                        "workspace_id FROM invitations "
                        "WHERE tenant_id = :tenant_id AND idempotency_key = :key"
                    ),
                    {"tenant_id": tenant_id, "key": idempotency_key},
                )
            ).one_or_none()
            if existing is not None:
                if (existing.email_normalized, existing.role, existing.workspace_id) != (
                    normalized,
                    role,
                    workspace_id,
                ):
                    raise LifecycleError("idempotency_conflict", 409)
                return InvitationCreated(existing.id, existing.expires_at, None, True)
            target = (
                await session.execute(
                    text(
                        "SELECT 1 FROM workspaces WHERE id = :id AND tenant_id = :tenant_id "
                        "AND status = 'active'"
                    ),
                    {"id": workspace_id, "tenant_id": tenant_id},
                )
            ).one_or_none()
            if target is None:
                raise LifecycleError("workspace_not_found", 404)
            await session.execute(
                text(
                    "UPDATE invitations SET status = 'revoked', updated_at = now() "
                    "WHERE tenant_id = :tenant_id AND workspace_id = :workspace_id "
                    "AND email_normalized = :email AND status = 'pending' AND expires_at <= now()"
                ),
                {"tenant_id": tenant_id, "workspace_id": workspace_id, "email": normalized},
            )
            created = (
                await session.execute(
                    text(
                        "INSERT INTO invitations (id, tenant_id, workspace_id, email_normalized, "
                        "role, token_hash, expires_at, invited_by_user_id, idempotency_key) "
                        "VALUES (:id, :tenant_id, :workspace_id, :email, "
                        "CAST(:role AS membership_role), :token_hash, "
                        "now() + make_interval(days => :days), :actor, :key) "
                        "RETURNING expires_at"
                    ),
                    {
                        "id": invitation_id,
                        "tenant_id": tenant_id,
                        "workspace_id": workspace_id,
                        "email": normalized,
                        "role": role,
                        "token_hash": hash_token(token),
                        "days": INVITATION_TTL_DAYS,
                        "actor": ctx.user_id,
                        "key": idempotency_key,
                    },
                )
            ).one()
            await record_audit(
                session,
                tenant_id,
                workspace_id,
                ctx.user_id,
                "invitation.created",
                "invitation",
                invitation_id,
                idempotency_key,
            )
    except IntegrityError as exc:
        raise LifecycleError("invitation_exists", 409) from exc
    return InvitationCreated(invitation_id, created.expires_at, token, False)


async def list_invitations(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> list[InvitationView]:
    await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id):
        rows = (
            await session.execute(
                text(
                    "SELECT id AS invitation_id, email_normalized AS email, role::text AS role, "
                    "workspace_id, expires_at, created_at FROM invitations "
                    "WHERE tenant_id = :tenant_id AND status = 'pending' AND expires_at > now() "
                    "ORDER BY created_at DESC, id LIMIT 500"
                ),
                {"tenant_id": tenant_id},
            )
        ).all()
    return [InvitationView.model_validate(row._mapping) for row in rows]


async def revoke_invitation(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, invitation_id: UUID
) -> None:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(
                    "UPDATE invitations SET status = 'revoked', version = version + 1, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :tenant_id "
                    "AND status = 'pending' RETURNING workspace_id, role::text AS role"
                ),
                {"id": invitation_id, "tenant_id": tenant_id},
            )
        ).one_or_none()
        if row is None:
            raise LifecycleError("not_found", 404)
        if row.role == "owner" and ctx.role != MembershipRole.OWNER:
            raise AuthorizationDeniedError
        await record_audit(
            session,
            tenant_id,
            row.workspace_id,
            ctx.user_id,
            "invitation.revoked",
            "invitation",
            invitation_id,
        )


async def accept_invitation(
    session: AsyncSession, identity: IdentityPrincipal, token: str
) -> AcceptedInvitation:
    # The invitation is bound to an email address: a leaked or forwarded token must not grant
    # access to anyone except the verified owner of that address.
    if not identity.email_verified or not identity.email:
        raise LifecycleError("email_verification_required", 403)
    user_id = await provision_user(session, identity)
    async with runtime_transaction(session):
        found = (
            await session.execute(
                text("SELECT id, tenant_id, workspace_id FROM lookup_invitation(:hash)"),
                {"hash": hash_token(token)},
            )
        ).one_or_none()
    if found is None:
        raise LifecycleError("invitation_invalid", 410)
    tenant_id, workspace_id = found.tenant_id, found.workspace_id

    async with tenant_transaction(session, tenant_id, workspace_id):
        addressed = (
            await session.execute(
                text(
                    "SELECT 1 FROM invitations WHERE id = :id AND tenant_id = :tenant_id "
                    "AND email_normalized = :email"
                ),
                {"id": found.id, "tenant_id": tenant_id, "email": identity.email.strip().lower()},
            )
        ).one_or_none()
        if addressed is None:
            # Same opaque answer as an unknown token so tokens cannot be probed per identity.
            raise LifecycleError("invitation_invalid", 410)
        already_member = (
            await session.execute(
                text(
                    "SELECT 1 FROM memberships WHERE tenant_id = :tenant_id "
                    "AND user_id = :user_id AND status = 'active' LIMIT 1"
                ),
                {"tenant_id": tenant_id, "user_id": user_id},
            )
        ).one_or_none()
    reservation = None
    if already_member is None:
        reservation = await reserve_quota(
            session,
            tenant_id,
            workspace_id,
            MEMBER_ENTITLEMENT,
            1,
            f"member:accept:{found.id}",
        )

    async with tenant_transaction(session, tenant_id, workspace_id):
        invitation = (
            await session.execute(
                text(
                    "UPDATE invitations SET status = 'accepted', accepted_by_user_id = :user_id, "
                    "accepted_at = now(), version = version + 1, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :tenant_id AND status = 'pending' "
                    "AND email_normalized = :email AND expires_at > now() "
                    "RETURNING role::text AS role"
                ),
                {
                    "id": found.id,
                    "tenant_id": tenant_id,
                    "user_id": user_id,
                    "email": identity.email.strip().lower(),
                },
            )
        ).one_or_none()
        if invitation is None:
            raise LifecycleError("invitation_invalid", 410)
        membership_id = uuid4()
        inserted = (
            await session.execute(
                text(
                    "INSERT INTO memberships (id, tenant_id, workspace_id, user_id, status, role) "
                    "VALUES (:id, :tenant_id, :workspace_id, :user_id, 'active', "
                    "CAST(:role AS membership_role)) "
                    "ON CONFLICT (tenant_id, workspace_id, user_id) DO NOTHING RETURNING id"
                ),
                {
                    "id": membership_id,
                    "tenant_id": tenant_id,
                    "workspace_id": workspace_id,
                    "user_id": user_id,
                    "role": invitation.role,
                },
            )
        ).one_or_none()
        if inserted is None:
            # Raising rolls the single-use update back so the invitation stays pending.
            raise LifecycleError("already_member", 409)
        await record_audit(
            session,
            tenant_id,
            workspace_id,
            user_id,
            "invitation.accepted",
            "membership",
            membership_id,
            f"invitation:{found.id}",
        )
    if reservation is not None:
        await commit_reservation(session, tenant_id, workspace_id, reservation.reservation_id)
    return AcceptedInvitation(membership_id, tenant_id, workspace_id, invitation.role)


# ---------------------------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------------------------


async def export_tenant(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID
) -> dict[str, Any]:
    """Owner-only tenant bundle: no tokens, token hashes, credentials or session data."""
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.TENANT_EXPORT)
    params = {"tenant_id": tenant_id}

    async def rows(sql: str) -> list[dict[str, Any]]:
        result = await session.execute(text(sql), params)
        return [dict(row._mapping) for row in result.all()]

    async with tenant_transaction(session, tenant_id):
        organization = (
            await rows(
                "SELECT id, slug, name, status::text AS status, created_at "
                "FROM organizations WHERE id = :tenant_id"
            )
        )[0]
        bundle = {
            "format_version": 1,
            "organization": organization,
            "workspaces": await rows(
                "SELECT id, slug, name, status::text AS status, version, created_at "
                "FROM workspaces WHERE tenant_id = :tenant_id ORDER BY created_at, id"
            ),
            "members": [member.model_dump() for member in await _members(session)],
            "invitations": await rows(
                "SELECT id, workspace_id, email_normalized AS email, role::text AS role, "
                "status, expires_at, created_at FROM invitations "
                "WHERE tenant_id = :tenant_id ORDER BY created_at, id"
            ),
            "products": await rows(
                "SELECT id, workspace_id, slug, name, description, status::text AS status, "
                "version, created_at FROM products WHERE tenant_id = :tenant_id "
                "ORDER BY created_at, id"
            ),
            "product_profiles": await rows(
                "SELECT product_id, workspace_id, website_url, value_proposition, "
                "target_audiences, tone, languages, version FROM product_profiles "
                "WHERE tenant_id = :tenant_id ORDER BY product_id"
            ),
            "social_engagements": await rows(
                "SELECT id, workspace_id, channel_id, publication_id, provider, external_id, "
                "kind, author_handle, author_display_name, text, url, created_at_remote, "
                "status, handled_at, reply_content_id, created_at FROM social_engagements "
                "WHERE tenant_id = :tenant_id ORDER BY created_at_remote, id LIMIT 10000"
            ),
            "feedback_reports": await rows(
                "SELECT id, workspace_id, submitted_by_user_id, kind AS type, severity, message, "
                "page_url, status, status_changed_at, created_at FROM feedback_reports "
                "WHERE tenant_id = :tenant_id ORDER BY created_at, id LIMIT 10000"
            ),
            "experiments": await rows(
                "SELECT id, workspace_id, product_id, name, hypothesis, metric, goal_name, alpha, "
                "min_sample, stop_rule, starts_at, ends_at, status, origin, started_at, ready_at, "
                "ready_reason, stopped_at, concluded_at, result_snapshot, conclusion_decision, "
                "conclusion_variant_id, conclusion_note, created_at FROM experiments "
                "WHERE tenant_id = :tenant_id ORDER BY created_at, id LIMIT 10000"
            ),
            "experiment_variants": await rows(
                "SELECT id, workspace_id, experiment_id, name, is_control, artifact_kind, "
                "artifact_id, position FROM experiment_variants "
                "WHERE tenant_id = :tenant_id ORDER BY experiment_id, position LIMIT 40000"
            ),
            "audit_retention": await rows(
                "SELECT retention_days, version, last_purged_at, last_purged_count "
                "FROM audit_retention_policies WHERE tenant_id = :tenant_id"
            ),
            "audit_events": await rows(
                "SELECT id, workspace_id, actor_user_id, action, resource_type, resource_id, "
                "created_at FROM audit_events WHERE tenant_id = :tenant_id "
                "ORDER BY created_at, id LIMIT 10000"
            ),
        }
        await record_audit(
            session,
            tenant_id,
            ctx.workspace_id,
            ctx.user_id,
            "tenant.exported",
            "organization",
            tenant_id,
        )
    return bundle
