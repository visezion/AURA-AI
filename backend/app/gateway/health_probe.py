"""Scheduled, zero-cost provider health probe (health endpoint only; never generation)."""

import asyncio
import logging
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import Settings
from app.core.emergency import is_stopped
from app.core.secrets import SecretStore
from app.core.tenancy import RUNTIME_DATABASE_ROLE, tenant_transaction
from app.gateway.executor import GatewayRuntime, circuit_key
from app.gateway.health_history import record_health_check
from app.gateway.service import (
    GatewayServiceError,
    _load_provider,
    credential_scope,
    resolve_credentials,
    target_from_row,
)
from app.models import StopCapability

logger = logging.getLogger("aura.gateway.health")


async def probe_provider(
    session_factory: async_sessionmaker[AsyncSession],
    tenant_id: UUID,
    provider_id: UUID,
    runtime: GatewayRuntime,
    settings: Settings,
    store: SecretStore | None = None,
) -> bool | None:
    """Probe one provider and record the result. None when skipped (stop engaged, gone)."""
    async with session_factory() as session:
        try:
            if await is_stopped(session, tenant_id, StopCapability.AI):
                return None
            async with tenant_transaction(session, tenant_id):
                row = await _load_provider(session, tenant_id, provider_id)
            if not row.enabled:
                return None
            connector = runtime.registry.get(row.connector_type)
            target = target_from_row(row)
            resolved = await resolve_credentials(session, tenant_id, None, [target], store)
            with credential_scope(resolved):
                report = await asyncio.wait_for(
                    connector.health(target), timeout=settings.ai_request_timeout_seconds + 5
                )
        except GatewayServiceError:
            return None
        except Exception as exc:  # a probe failure is a health result, never a crash
            logger.warning("provider probe failed: %s", type(exc).__name__)
            report = None
        healthy = bool(report and report.healthy)
        latency = report.latency_ms if report else 0
        detail = report.detail if report else "probe_error"
        if report is None:
            await runtime.breaker.record_failure(circuit_key(tenant_id, provider_id))
        elif healthy:
            await runtime.breaker.record_success(circuit_key(tenant_id, provider_id))
        async with tenant_transaction(session, tenant_id):
            await session.execute(
                text(
                    "UPDATE ai_provider_configs SET last_health_status = :s, "
                    "last_health_at = now(), version = version + 1, updated_at = now() "
                    "WHERE tenant_id = :t AND id = :id"
                ),
                {"s": "healthy" if healthy else "unhealthy", "t": tenant_id, "id": provider_id},
            )
            await record_health_check(
                session, tenant_id, provider_id, healthy=healthy, latency_ms=latency,
                detail=detail, source="scheduled", history_days=settings.ai_health_history_days,
            )  # fmt: skip
        return healthy


async def sweep_provider_health(
    session_factory: async_sessionmaker[AsyncSession],
    settings: Settings,
    runtime: GatewayRuntime,
    store: SecretStore | None = None,
) -> int:
    """Beat entry point: probe providers whose last check is older than the interval."""
    if not settings.ai_health_probe_enabled:
        return 0
    async with session_factory() as session, session.begin():
        await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
        due = (
            await session.execute(
                text("SELECT tenant_id, provider_id FROM due_provider_health_probes(:i, :n)"),
                {
                    "i": settings.ai_health_probe_interval_seconds,
                    "n": settings.ai_health_probe_batch,
                },
            )
        ).all()
    gate = asyncio.Semaphore(settings.ai_health_probe_concurrency)

    async def one(tenant_id: UUID, provider_id: UUID) -> bool | None:
        async with gate:
            return await probe_provider(
                session_factory, tenant_id, provider_id, runtime, settings, store
            )

    results = await asyncio.gather(
        *(one(r.tenant_id, r.provider_id) for r in due), return_exceptions=True
    )
    return sum(1 for r in results if isinstance(r, bool))
