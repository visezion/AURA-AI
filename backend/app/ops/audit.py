"""Tenant audit trail: filtered timeline, bounded CSV export and the retention policy."""

import csv
import io
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction
from app.ops.common import OpsError, like_escape

EXPORT_MAX_ROWS = 10_000
RETENTION_MIN_DAYS = 90
RETENTION_MAX_DAYS = 3650
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


@dataclass(frozen=True)
class AuditFilter:
    scope: str = "workspace"  # "workspace" | "tenant"
    action: str | None = None  # prefix
    q: str | None = None  # contains, over action and resource type
    actor_user_id: UUID | None = None
    resource_type: str | None = None
    resource_id: UUID | None = None
    since: datetime | None = None
    until: datetime | None = None


class AuditEventView(BaseModel):
    id: UUID
    workspace_id: UUID
    actor_user_id: UUID
    actor_name: str | None = None
    actor_email: str | None = None
    action: str
    resource_type: str
    resource_id: UUID
    via_token_id: UUID | None
    via_token_name: str | None
    created_at: datetime


class RetentionView(BaseModel):
    retention_days: int | None
    version: int
    min_days: int = RETENTION_MIN_DAYS
    max_days: int = RETENTION_MAX_DAYS
    last_purged_at: datetime | None
    last_purged_count: int | None
    idempotent_replay: bool = False


def csv_safe(value: Any) -> str:
    """Neutralise spreadsheet formula injection: such cells are prefixed with an apostrophe."""
    cell = "" if value is None else str(value)
    return "'" + cell if cell.startswith(_FORMULA_PREFIXES) else cell


def _where(filters: AuditFilter, tenant_id: UUID, workspace_id: UUID) -> tuple[str, dict]:
    clauses = ["e.tenant_id = :t"]
    params: dict[str, Any] = {"t": tenant_id}
    if filters.scope != "tenant":
        clauses.append("e.workspace_id = :w")
        params["w"] = workspace_id
    if filters.action:
        clauses.append("e.action LIKE :action ESCAPE '\\'")
        params["action"] = like_escape(filters.action) + "%"
    if filters.q:
        clauses.append("(e.action ILIKE :q ESCAPE '\\' OR e.resource_type ILIKE :q ESCAPE '\\')")
        params["q"] = "%" + like_escape(filters.q) + "%"
    if filters.actor_user_id:
        clauses.append("e.actor_user_id = :actor")
        params["actor"] = filters.actor_user_id
    if filters.resource_type:
        clauses.append("e.resource_type = :rtype")
        params["rtype"] = filters.resource_type
    if filters.resource_id:
        clauses.append("e.resource_id = :rid")
        params["rid"] = filters.resource_id
    if filters.since:
        clauses.append("e.created_at >= :since")
        params["since"] = filters.since
    if filters.until:
        clauses.append("e.created_at < :until")
        params["until"] = filters.until
    return " AND ".join(clauses), params


_SELECT = (
    "SELECT e.id, e.workspace_id, e.actor_user_id, e.action, e.resource_type, e.resource_id, "
    "e.via_token_id, k.name AS via_token_name, e.created_at "
    "FROM audit_events e LEFT JOIN access_tokens k "
    "ON k.id = e.via_token_id AND k.tenant_id = e.tenant_id "
)


async def _actors(session: AsyncSession) -> dict[UUID, tuple[str | None, str | None]]:
    rows = (
        await session.execute(
            text("SELECT user_id, display_name, email FROM list_tenant_members()")
        )
    ).all()
    return {row.user_id: (row.display_name, row.email) for row in rows}


def _view(row: Any, actors: dict[UUID, tuple[str | None, str | None]]) -> AuditEventView:
    name, email = actors.get(row.actor_user_id, (None, None))
    return AuditEventView(
        **{k: v for k, v in row._mapping.items()}, actor_name=name, actor_email=email
    )


async def list_events(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    filters: AuditFilter,
    limit: int,
    cursor: str | None,
) -> Page:
    await authorize_membership(session, identity, tenant_id, workspace_id, Permission.AUDIT_READ)
    after = decode_time_id(cursor)
    where, params = _where(filters, tenant_id, workspace_id)
    params["lim"] = limit + 1
    if after:
        where += " AND (e.created_at, e.id) < (:c_at, :c_id)"
        params["c_at"], params["c_id"] = after
    sql = f"{_SELECT} WHERE {where} ORDER BY e.created_at DESC, e.id DESC LIMIT :lim"  # noqa: S608
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (await session.execute(text(sql), params)).all()
        actors = await _actors(session)
    views = [_view(row, actors) for row in rows[:limit]]
    return make_page(rows, limit, views, lambda row: (row.created_at, row.id))


EXPORT_COLUMNS = (
    "created_at", "action", "actor_user_id", "actor_name", "actor_email", "resource_type",
    "resource_id", "workspace_id", "via_token_id", "via_token_name",
)  # fmt: skip


async def export_csv(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    filters: AuditFilter,
) -> tuple[str, int]:
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.AUDIT_READ
    )
    where, params = _where(filters, tenant_id, workspace_id)
    params["lim"] = EXPORT_MAX_ROWS
    sql = f"{_SELECT} WHERE {where} ORDER BY e.created_at DESC, e.id DESC LIMIT :lim"  # noqa: S608
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (await session.execute(text(sql), params)).all()
        actors = await _actors(session)
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=auth.user_id,
            action="audit.exported",
            resource_type="audit_events",
            resource_id=workspace_id,
            idempotency_key=f"audit-export:{uuid4()}",
        )
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(EXPORT_COLUMNS)
    for row in rows:
        data = _view(row, actors).model_dump(mode="json")
        writer.writerow([csv_safe(data[column]) for column in EXPORT_COLUMNS])
    return buffer.getvalue(), len(rows)


# ------------------------------------------------------------------ retention policy


def _retention(row: Any, *, replay: bool = False) -> RetentionView:
    if row is None:
        return RetentionView(
            retention_days=None, version=0, last_purged_at=None, last_purged_count=None
        )
    return RetentionView(
        retention_days=row.retention_days,
        version=row.version,
        last_purged_at=row.last_purged_at,
        last_purged_count=row.last_purged_count,
        idempotent_replay=replay,
    )


_RETENTION_SQL = (
    "SELECT retention_days, version, last_purged_at, last_purged_count "
    "FROM audit_retention_policies WHERE tenant_id = :t"
)


async def get_retention(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> RetentionView:
    await authorize_membership(session, identity, tenant_id, workspace_id, Permission.AUDIT_READ)
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (await session.execute(text(_RETENTION_SQL), {"t": tenant_id})).one_or_none()
    return _retention(row)


async def put_retention(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    retention_days: int | None,
    expected_version: int,
    idempotency_key: str,
) -> RetentionView:
    if retention_days is not None and not (
        RETENTION_MIN_DAYS <= retention_days <= RETENTION_MAX_DAYS
    ):
        raise OpsError("invalid_retention_days", 422)
    auth = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.AUDIT_RETENTION_MANAGE
    )
    action = "audit.retention_changed"
    async with tenant_transaction(session, tenant_id, workspace_id):
        replay = (
            await session.execute(
                text(
                    "SELECT 1 FROM audit_events WHERE tenant_id = :t AND action = :a "
                    "AND idempotency_key = :k"
                ),
                {"t": tenant_id, "a": action, "k": idempotency_key},
            )
        ).first()
        current = (
            await session.execute(text(_RETENTION_SQL + " FOR UPDATE"), {"t": tenant_id})
        ).one_or_none()
        if replay:
            return _retention(current, replay=True)
        current_version = current.version if current else 0
        if current_version != expected_version:
            raise OpsError("version_conflict", 409)
        if current is None:
            await session.execute(
                text(
                    "INSERT INTO audit_retention_policies (tenant_id, retention_days, "
                    "updated_by_user_id) VALUES (:t, :d, :u)"
                ),
                {"t": tenant_id, "d": retention_days, "u": auth.user_id},
            )
        else:
            await session.execute(
                text(
                    "UPDATE audit_retention_policies SET retention_days = :d, "
                    "version = version + 1, updated_by_user_id = :u, updated_at = now() "
                    "WHERE tenant_id = :t"
                ),
                {"t": tenant_id, "d": retention_days, "u": auth.user_id},
            )
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=auth.user_id,
            action=action,
            resource_type="audit_retention",
            resource_id=tenant_id,
            idempotency_key=idempotency_key,
        )
        row = (await session.execute(text(_RETENTION_SQL), {"t": tenant_id})).one()
    return _retention(row)
