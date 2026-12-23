"""Agent run history, tenant audit trail (with retention) and workspace health."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import IdempotencyKey, Identity
from app.core.database import get_database_session
from app.core.pagination import set_next_cursor
from app.ops import audit, health, performance, runs
from app.ops.common import guard

router = APIRouter(prefix="/tenants/{tenant_id}/workspaces/{workspace_id}", tags=["oversight"])
SessionDep = Annotated[AsyncSession, Depends(get_database_session)]
Limit = Annotated[int, Query(ge=1, le=200)]
ActionPrefix = Annotated[str | None, Query(max_length=120, pattern=r"^[a-z0-9_.:-]+$")]


@router.get("/agent-runs", response_model=list[runs.AgentRunSummary])
async def list_agent_runs(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    response: Response,
    agent_key: Annotated[
        str | None, Query(max_length=80, pattern=r"^[a-z0-9][a-z0-9_.-]*$")
    ] = None,
    status: runs.RunStatus | None = None,
    product_id: UUID | None = None,
    since: datetime | None = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
):
    page = await guard(
        runs.list_runs(
            session,
            identity,
            tenant_id,
            workspace_id,
            agent_key=agent_key,
            status=status,
            product_id=product_id,
            since=since,
            limit=limit,
            cursor=cursor,
        )  # fmt: skip
    )
    set_next_cursor(response, page)
    return list(page)


@router.get("/agent-run-stats", response_model=list[runs.AgentRunStat])
async def agent_run_stats(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
):
    return await guard(runs.run_stats(session, identity, tenant_id, workspace_id, days))


def _audit_filter(
    scope: Literal["workspace", "tenant"] = "workspace",
    action: ActionPrefix = None,
    q: Annotated[str | None, Query(max_length=80)] = None,
    actor_user_id: UUID | None = None,
    resource_type: Annotated[str | None, Query(max_length=80, pattern=r"^[a-z0-9_]+$")] = None,
    resource_id: UUID | None = None,
    since: Annotated[datetime | None, Query(alias="from")] = None,
    until: Annotated[datetime | None, Query(alias="to")] = None,
) -> audit.AuditFilter:
    return audit.AuditFilter(
        scope=scope, action=action, q=q.strip() if q else None, actor_user_id=actor_user_id,
        resource_type=resource_type, resource_id=resource_id, since=since, until=until,
    )  # fmt: skip


AuditFilterDep = Annotated[audit.AuditFilter, Depends(_audit_filter)]


@router.get("/audit-events", response_model=list[audit.AuditEventView])
async def list_audit_events(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    response: Response,
    filters: AuditFilterDep,
    limit: Limit = 50,
    cursor: Annotated[str | None, Query(max_length=300)] = None,
):
    page = await guard(
        audit.list_events(session, identity, tenant_id, workspace_id, filters, limit, cursor)
    )
    set_next_cursor(response, page)
    return list(page)


@router.get("/audit-events/export")
async def export_audit_events(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    filters: AuditFilterDep,
) -> Response:
    body, count = await guard(audit.export_csv(session, identity, tenant_id, workspace_id, filters))
    return Response(
        content=body,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="audit-events.csv"',
            "X-Row-Count": str(count),
            "Cache-Control": "no-store",
        },
    )


class RetentionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    retention_days: int | None = Field(default=None, description="null keeps events forever")
    expected_version: int = Field(ge=0)


@router.get("/audit-retention", response_model=audit.RetentionView)
async def get_audit_retention(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: SessionDep
):
    return await guard(audit.get_retention(session, identity, tenant_id, workspace_id))


@router.put("/audit-retention", response_model=audit.RetentionView)
async def put_audit_retention(
    tenant_id: UUID,
    workspace_id: UUID,
    payload: RetentionBody,
    identity: Identity,
    session: SessionDep,
    idempotency_key: IdempotencyKey,
):
    return await guard(
        audit.put_retention(
            session,
            identity,
            tenant_id,
            workspace_id,
            payload.retention_days,
            payload.expected_version,
            idempotency_key,
        )  # fmt: skip
    )


@router.get("/health", response_model=health.WorkspaceHealthView)
async def get_workspace_health(
    tenant_id: UUID, workspace_id: UUID, identity: Identity, session: SessionDep
):
    return await guard(health.workspace_health(session, identity, tenant_id, workspace_id))


@router.get("/agent-performance", response_model=performance.AgentPerformance)
async def agent_performance(
    tenant_id: UUID,
    workspace_id: UUID,
    identity: Identity,
    session: SessionDep,
    days: Annotated[int, Query(ge=1, le=90)] = 30,
    product_id: UUID | None = None,
):
    return await guard(
        performance.agent_performance(session, identity, tenant_id, workspace_id, days, product_id)
    )
