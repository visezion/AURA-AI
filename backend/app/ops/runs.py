"""Agent run history (workspace scoped, read-only)."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.pagination import Page, decode_time_id, make_page
from app.core.tenancy import tenant_transaction

RunStatus = Literal["queued", "running", "succeeded", "failed", "blocked", "cancelled"]


class AgentRunSummary(BaseModel):
    id: UUID
    agent_key: str
    status: str
    error_code: str | None
    product_id: UUID
    product_name: str | None
    step_count: int
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None
    asset_ids: list[UUID]


class AgentRunStat(BaseModel):
    agent_key: str
    runs: int
    succeeded: int
    failed: int
    last_run_at: datetime
    last_status: str


async def list_runs(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    agent_key: str | None,
    status: RunStatus | None,
    product_id: UUID | None,
    since: datetime | None,
    limit: int,
    cursor: str | None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after = decode_time_id(cursor)
    clauses = ["r.tenant_id = :t", "r.workspace_id = :w"]
    params: dict = {"t": tenant_id, "w": workspace_id, "lim": limit + 1}
    if agent_key:
        clauses.append("r.agent_key = :agent_key")
        params["agent_key"] = agent_key
    if status:
        clauses.append("r.status = :status")
        params["status"] = status
    if product_id:
        clauses.append("r.product_id = :product_id")
        params["product_id"] = product_id
    if since:
        clauses.append("r.created_at >= :since")
        params["since"] = since
    if after:
        clauses.append("(r.created_at, r.id) < (:c_at, :c_id)")
        params["c_at"], params["c_id"] = after
    sql = (
        "SELECT r.id, r.agent_key, r.status, r.error_code, r.product_id, p.name AS product_name, "  # noqa: S608
        "r.step_count, r.created_at, r.started_at, r.finished_at, "
        "COALESCE((SELECT array_agg(a.id ORDER BY a.created_at, a.id) FROM content_assets a "
        "WHERE a.created_by_run = r.id AND a.tenant_id = r.tenant_id "
        "AND a.workspace_id = r.workspace_id), '{}') AS asset_ids "
        "FROM agent_runs r LEFT JOIN products p ON p.id = r.product_id "
        "AND p.tenant_id = r.tenant_id AND p.workspace_id = r.workspace_id "
        f"WHERE {' AND '.join(clauses)} "
        "ORDER BY r.created_at DESC, r.id DESC LIMIT :lim"
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (await session.execute(text(sql), params)).all()
    views = [AgentRunSummary.model_validate(dict(row._mapping)) for row in rows[:limit]]
    return make_page(rows, limit, views, lambda row: (row.created_at, row.id))


async def run_stats(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    days: int,
) -> list[AgentRunStat]:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    "SELECT agent_key, count(*)::int AS runs, "
                    "count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded, "
                    "count(*) FILTER (WHERE status IN ('failed', 'blocked'))::int AS failed, "
                    "max(created_at) AS last_run_at, "
                    "(array_agg(status ORDER BY created_at DESC, id DESC))[1] AS last_status "
                    "FROM agent_runs WHERE tenant_id = :t AND workspace_id = :w "
                    "AND created_at >= now() - make_interval(days => :d) "
                    "GROUP BY agent_key ORDER BY agent_key"
                ),
                {"t": tenant_id, "w": workspace_id, "d": days},
            )
        ).all()
    return [AgentRunStat.model_validate(dict(row._mapping)) for row in rows]
