"""Workspace health snapshot: stops, providers, channels, queues, failures, agent runs."""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.health import cache_is_ready, database_is_ready
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.tenancy import tenant_transaction

HISTORY_POINTS = 48
FAILURE_LIMIT = 10
JOB_STATES = ("queued", "running", "succeeded", "failed", "dead_lettered", "cancelled")


class HealthStop(BaseModel):
    scope: Literal["tenant", "platform"]
    capability: str
    reason: str
    since: datetime


class HealthHistoryPoint(BaseModel):
    checked_at: datetime
    healthy: bool
    latency_ms: int
    source: str


class HealthProvider(BaseModel):
    id: UUID
    display_name: str
    connector_type: str
    enabled: bool
    last_health_status: str | None
    last_health_at: datetime | None
    checks_24h: int
    uptime_24h: float | None
    avg_latency_ms_24h: int | None
    history: list[HealthHistoryPoint]


class HealthChannel(BaseModel):
    id: UUID
    provider: str
    display_name: str
    status: str


class HealthJobFailure(BaseModel):
    id: UUID
    type: str
    status: str
    attempts: int
    error_code: str | None
    at: datetime


class HealthAgentRuns(BaseModel):
    runs_24h: int
    failed_24h: int
    failure_rate_24h: float | None


class WorkspaceHealthView(BaseModel):
    generated_at: datetime
    status: Literal["ok", "attention"]
    attention: list[str]
    stops: list[HealthStop]
    dependencies: dict[str, Literal["up", "down"]]
    providers: list[HealthProvider]
    channels: list[HealthChannel]
    jobs: dict[str, int]
    oldest_queued_seconds: int | None
    recent_failures: list[HealthJobFailure]
    agent_runs: HealthAgentRuns


async def workspace_health(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> WorkspaceHealthView:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    scope = {"t": tenant_id, "w": workspace_id}
    async with tenant_transaction(session, tenant_id, workspace_id):
        now = (await session.execute(text("SELECT now()"))).scalar_one()
        stops = (
            await session.execute(
                text(
                    "SELECT tenant_id IS NULL AS platform, capability, reason, created_at "
                    "FROM emergency_stops WHERE active "
                    "AND (tenant_id IS NULL OR tenant_id = :t) ORDER BY created_at"
                ),
                scope,
            )
        ).all()
        providers = (
            await session.execute(
                text(
                    "SELECT c.id, c.display_name, c.connector_type, c.enabled, "
                    "c.last_health_status, c.last_health_at, "
                    "count(h.id)::int AS checks_24h, "
                    "avg(CASE WHEN h.healthy THEN 1.0 ELSE 0.0 END) AS uptime_24h, "
                    "avg(h.latency_ms)::int AS avg_latency_ms_24h "
                    "FROM ai_provider_configs c LEFT JOIN ai_provider_health_checks h "
                    "ON h.tenant_id = c.tenant_id AND h.provider_id = c.id "
                    "AND h.checked_at >= now() - interval '24 hours' "
                    "WHERE c.tenant_id = :t GROUP BY c.id ORDER BY c.display_name, c.id"
                ),
                scope,
            )
        ).all()
        history_rows = (
            await session.execute(
                text(
                    "SELECT provider_id, checked_at, healthy, latency_ms, source FROM ("
                    "SELECT h.*, row_number() OVER (PARTITION BY provider_id "
                    "ORDER BY checked_at DESC, id DESC) AS rn "
                    "FROM ai_provider_health_checks h WHERE tenant_id = :t) x "
                    "WHERE rn <= :n ORDER BY provider_id, checked_at"
                ),
                {"t": tenant_id, "n": HISTORY_POINTS},
            )
        ).all()
        channels = (
            await session.execute(
                text(
                    "SELECT id, provider, display_name, status FROM channel_connections "
                    "WHERE tenant_id = :t AND workspace_id = :w ORDER BY display_name, id"
                ),
                scope,
            )
        ).all()
        job_rows = (
            await session.execute(
                text(
                    "SELECT status, count(*)::int AS n FROM jobs "
                    "WHERE tenant_id = :t AND workspace_id = :w GROUP BY status"
                ),
                scope,
            )
        ).all()
        oldest = (
            await session.execute(
                text(
                    "SELECT extract(epoch FROM now() - min(next_run_at))::int FROM jobs "
                    "WHERE tenant_id = :t AND workspace_id = :w AND status = 'queued'"
                ),
                scope,
            )
        ).scalar_one()
        failures = (
            await session.execute(
                text(
                    "SELECT id, type, status, attempts, last_error_code, "
                    "COALESCE(finished_at, updated_at) AS at FROM jobs "
                    "WHERE tenant_id = :t AND workspace_id = :w "
                    "AND status IN ('failed', 'dead_lettered') "
                    "ORDER BY COALESCE(finished_at, updated_at) DESC, id DESC LIMIT :n"
                ),
                {**scope, "n": FAILURE_LIMIT},
            )
        ).all()
        runs = (
            await session.execute(
                text(
                    "SELECT count(*)::int AS runs, "
                    "count(*) FILTER (WHERE status IN ('failed', 'blocked'))::int AS failed "
                    "FROM agent_runs WHERE tenant_id = :t AND workspace_id = :w "
                    "AND created_at >= now() - interval '24 hours'"
                ),
                scope,
            )
        ).one()

    by_provider: dict[UUID, list[HealthHistoryPoint]] = {}
    for row in history_rows:
        by_provider.setdefault(row.provider_id, []).append(
            HealthHistoryPoint(
                checked_at=row.checked_at,
                healthy=row.healthy,
                latency_ms=row.latency_ms,
                source=row.source,
            )
        )
    provider_views = [
        HealthProvider(
            id=row.id,
            display_name=row.display_name,
            connector_type=row.connector_type,
            enabled=row.enabled,
            last_health_status=row.last_health_status,
            last_health_at=row.last_health_at,
            checks_24h=row.checks_24h,
            uptime_24h=float(row.uptime_24h) if row.uptime_24h is not None else None,
            avg_latency_ms_24h=row.avg_latency_ms_24h,
            history=by_provider.get(row.id, []),
        )
        for row in providers
    ]
    jobs = {state: 0 for state in JOB_STATES} | {row.status: row.n for row in job_rows}
    rate = round(runs.failed / runs.runs, 4) if runs.runs else None
    dependencies: dict[str, Literal["up", "down"]] = {
        "database": "up" if await database_is_ready() else "down",
        "cache": "up" if await cache_is_ready() else "down",
    }

    attention: list[str] = []
    if stops:
        attention.append("emergency_stop_active")
    attention += [
        f"dependency_{name}_down" for name, state in dependencies.items() if state == "down"
    ]
    if any(p.enabled and p.last_health_status == "unhealthy" for p in provider_views):
        attention.append("ai_provider_unhealthy")
    if any(c.status != "active" for c in channels):
        attention.append("channel_needs_attention")
    if any((now - f.at).total_seconds() < 86400 for f in failures):
        attention.append("failed_jobs")
    if runs.runs >= 5 and rate is not None and rate >= 0.5:
        attention.append("agent_runs_failing")

    return WorkspaceHealthView(
        generated_at=now,
        status="attention" if attention else "ok",
        attention=attention,
        stops=[
            HealthStop(
                scope="platform" if s.platform else "tenant",
                capability=s.capability,
                reason=s.reason,
                since=s.created_at,
            )
            for s in stops
        ],
        dependencies=dependencies,
        providers=provider_views,
        channels=[HealthChannel.model_validate(dict(c._mapping)) for c in channels],
        jobs=jobs,
        oldest_queued_seconds=max(oldest, 0) if oldest is not None else None,
        recent_failures=[
            HealthJobFailure(
                id=f.id,
                type=f.type,
                status=f.status,
                attempts=f.attempts,
                error_code=f.last_error_code,
                at=f.at,
            )  # fmt: skip
            for f in failures
        ],
        agent_runs=HealthAgentRuns(
            runs_24h=runs.runs, failed_24h=runs.failed, failure_rate_24h=rate
        ),
    )
