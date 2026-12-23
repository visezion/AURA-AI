# ruff: noqa: S608, E501 - SQL fragments are module constants, never user input
"""In-app feedback and issue reports (tenant-owned; docs/BETA.md).

Owner: organization (``tenant_id``), attributed to the workspace the member was acting in.
Roles: any active member submits and sees their own reports; owners and admins
(``membership:manage``) see all of the organization's reports and move them
new -> triaged -> resolved. Platform admins see metadata only (migration 20261231_0026) and the
message only under an approved support-access grant. Reports are removed with the organization
(FK cascade) and included in the owner export.
"""

from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.admin import support_access
from app.admin.service import AdminContext, _call
from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import AuthorizationContext, Permission, authorize_tenant
from app.core.config import Settings
from app.core.lifecycle import LifecycleError
from app.core.tenancy import tenant_transaction

COLUMNS = (
    "id, kind AS type, severity, message, page_url, status, submitted_by_user_id, "
    "status_changed_at, created_at, updated_at"
)
TRANSITIONS = {
    "new": {"triaged", "resolved"},
    "triaged": {"resolved"},
    "resolved": {"triaged"},
}


async def create_report(
    session: AsyncSession,
    settings: Settings,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    kind: str,
    message: str,
    page_url: str | None,
    severity: str | None,
    key: str,
) -> tuple[Any, bool]:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id, ctx.workspace_id):
        existing = (
            await session.execute(
                text(
                    f"SELECT {COLUMNS}, workspace_id FROM feedback_reports "
                    "WHERE tenant_id = :t AND idempotency_key = :k"
                ),
                {"t": tenant_id, "k": key},
            )
        ).one_or_none()
        if existing is not None:
            same = (
                existing.type == kind
                and existing.message == message
                and existing.page_url == page_url
                and existing.severity == severity
                and existing.submitted_by_user_id == ctx.user_id
            )
            if not same:
                raise LifecycleError("idempotency_conflict", 409)
            return existing, True
        recent = (
            await session.execute(
                text(
                    "SELECT count(*) FROM feedback_reports WHERE tenant_id = :t "
                    "AND submitted_by_user_id = :u AND created_at > now() - interval '1 hour'"
                ),
                {"t": tenant_id, "u": ctx.user_id},
            )
        ).scalar_one()
        if recent >= settings.feedback_max_per_user_per_hour:
            raise LifecycleError("rate_limited", 429)
        report_id = uuid4()
        row = (
            await session.execute(
                text(
                    "INSERT INTO feedback_reports (id, tenant_id, workspace_id, "
                    "submitted_by_user_id, kind, severity, message, page_url, idempotency_key) "
                    "VALUES (:id, :t, :w, :u, :kind, :sev, :msg, :url, :k) "
                    f"RETURNING {COLUMNS}"
                ),
                {
                    "id": report_id,
                    "t": tenant_id,
                    "w": ctx.workspace_id,
                    "u": ctx.user_id,
                    "kind": kind,
                    "sev": severity,
                    "msg": message,
                    "url": page_url,
                    "k": key,
                },
            )
        ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=ctx.workspace_id,
            actor_user_id=ctx.user_id,
            action="feedback.submitted",
            resource_type="feedback_report",
            resource_id=report_id,
            idempotency_key=key,
        )
    return row, False


def _can_manage(ctx: AuthorizationContext) -> bool:
    return Permission.MEMBERSHIP_MANAGE in ctx.permissions


async def list_reports(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    *,
    status: str | None,
    limit: int,
    offset: int,
) -> list[Any]:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.WORKSPACE_READ)
    async with tenant_transaction(session, tenant_id):
        return list(
            (
                await session.execute(
                    text(
                        f"SELECT {COLUMNS} FROM feedback_reports WHERE tenant_id = :t "
                        "AND (CAST(:all AS boolean) OR submitted_by_user_id = :u) "
                        "AND (CAST(:s AS text) IS NULL OR status = :s) "
                        "ORDER BY created_at DESC, id LIMIT :l OFFSET :o"
                    ),
                    {
                        "t": tenant_id,
                        "all": _can_manage(ctx),
                        "u": ctx.user_id,
                        "s": status,
                        "l": limit,
                        "o": offset,
                    },
                )
            ).all()
        )


async def set_status(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    report_id: UUID,
    target: str,
    key: str,
) -> Any:
    ctx = await authorize_tenant(session, identity, tenant_id, Permission.MEMBERSHIP_MANAGE)
    async with tenant_transaction(session, tenant_id, ctx.workspace_id):
        row = (
            await session.execute(
                text(
                    f"SELECT {COLUMNS} FROM feedback_reports WHERE tenant_id = :t AND id = :i FOR UPDATE"
                ),
                {"t": tenant_id, "i": report_id},
            )
        ).one_or_none()
        if row is None:
            raise LifecycleError("feedback_not_found", 404)
        if row.status == target:  # idempotent replay
            return row
        if target not in TRANSITIONS.get(row.status, set()):
            raise LifecycleError("invalid_transition", 409)
        updated = (
            await session.execute(
                text(
                    "UPDATE feedback_reports SET status = :s, status_changed_by = :u, "
                    "status_changed_at = now(), updated_at = now() "
                    f"WHERE tenant_id = :t AND id = :i RETURNING {COLUMNS}"
                ),
                {"s": target, "u": ctx.user_id, "t": tenant_id, "i": report_id},
            )
        ).one()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=ctx.workspace_id,
            actor_user_id=ctx.user_id,
            action=f"feedback.{target}",
            resource_type="feedback_report",
            resource_id=report_id,
            idempotency_key=key,
        )
    return updated


# --- platform admin ------------------------------------------------------------------------


async def admin_list(
    session: AsyncSession,
    admin: AdminContext,
    *,
    tenant_id: UUID | None,
    status: str | None,
    limit: int,
    offset: int,
) -> list[Any]:
    return await _call(
        session,
        "SELECT * FROM admin_list_feedback(:a, :t, :s, :l, :o)",
        {"a": admin.user_id, "t": tenant_id, "s": status, "l": limit, "o": offset},
    )


async def admin_set_status(
    session: AsyncSession, admin: AdminContext, report_id: UUID, target: str, reason: str, key: str
) -> bool:
    rows = await _call(
        session,
        "SELECT admin_set_feedback_status(:a, :i, :s, :r, :k) AS applied",
        {"a": admin.user_id, "i": report_id, "s": target, "r": reason, "k": key},
    )
    return bool(rows[0].applied)


async def admin_read_content(
    session: AsyncSession, admin: AdminContext, tenant_id: UUID, report_id: UUID
) -> Any:
    """Message content: only for support/super_admin with an approved, unexpired grant."""
    if admin.role == "readonly":
        raise LifecycleError("support_access_required", 403)
    if not await support_access.has_active_support_grant(session, tenant_id, admin.user_id):
        raise LifecycleError("support_access_required", 403)
    await _call(
        session,
        "SELECT admin_record_action(:a, 'support', 'feedback.content_read', :t, "
        "'feedback_report', :i, 'support access grant', :k)",
        {"a": admin.user_id, "t": tenant_id, "i": str(report_id), "k": uuid4().hex},
    )
    async with tenant_transaction(session, tenant_id):
        row = (
            await session.execute(
                text(f"SELECT {COLUMNS} FROM feedback_reports WHERE tenant_id = :t AND id = :i"),
                {"t": tenant_id, "i": report_id},
            )
        ).one_or_none()
    if row is None:
        raise LifecycleError("feedback_not_found", 404)
    return row
