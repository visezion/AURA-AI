"""Celery tasks. Each delivery builds its own engine and Valkey client: asyncio.run creates a
fresh event loop per task and pooled async connections must not outlive their loop."""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from uuid import UUID

from celery.signals import worker_ready
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

import app.worker.handlers  # noqa: F401 - registers handlers
from app.campaigns.cycle import sweep_campaigns
from app.core.cache import platform_key
from app.core.config import get_settings
from app.core.jobs import execute_job, sweep_stale_jobs
from app.core.logging import configure_logging
from app.core.secrets import SecretStore
from app.knowledge.safefetch import build_guarded_client
from app.publishing.service import PublishingDeps, sweep_metric_collections
from app.worker.celery_app import celery_app

logger = logging.getLogger("aura.worker")
WORKER_HEARTBEAT_KEY = platform_key("worker", "heartbeat")


@asynccontextmanager
async def _runtime() -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], Redis]]:
    settings = get_settings()
    engine = create_async_engine(settings.database_url, poolclass=NullPool)
    redis = Redis.from_url(
        settings.valkey_url, decode_responses=True, socket_connect_timeout=2, socket_timeout=5
    )
    try:
        yield async_sessionmaker(engine, expire_on_commit=False), redis
    finally:
        await redis.aclose()
        await engine.dispose()


@worker_ready.connect
def _on_worker_ready(**_: object) -> None:
    settings = get_settings()
    configure_logging(settings.log_level, json_logs=settings.log_json)
    if settings.worker_metrics_port:
        from prometheus_client import start_http_server

        from app.core.metrics import REGISTRY

        start_http_server(settings.worker_metrics_port, registry=REGISTRY)


@celery_app.task(name="aura.run_job", acks_late=True)
def run_job_task(job_id: str, tenant_id: str, workspace_id: str) -> str:
    async def _run() -> str:
        async with _runtime() as (session_factory, redis):
            return await execute_job(
                UUID(job_id),
                UUID(tenant_id),
                UUID(workspace_id),
                session_factory=session_factory,
                redis=redis,
                settings=get_settings(),
            )

    return asyncio.run(_run())


@celery_app.task(name="aura.sweep_analytics")
def sweep_analytics_task() -> int:
    from app.analytics.jobs import sweep_analytics

    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await sweep_analytics(session_factory)

    return asyncio.run(_run())


@celery_app.task(name="aura.sweep_experiments")
def sweep_experiments_task() -> int:
    from app.experiments.service import sweep_experiments

    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await sweep_experiments(session_factory)

    return asyncio.run(_run())


@celery_app.task(name="aura.sweep_metrics")
def sweep_metrics_task() -> int:
    async def _run() -> int:
        async with _runtime() as (session_factory, redis):
            async with build_guarded_client(30.0) as http:
                deps = PublishingDeps(
                    store=SecretStore(),
                    http=http,
                    redis=redis,
                    settings=get_settings(),
                    session_factory=session_factory,
                )
                return await sweep_metric_collections(session_factory, deps)

    return asyncio.run(_run())


@celery_app.task(name="aura.sync_engagement")
def sync_engagement_task() -> int:
    from app.publishing.social_sync import sweep_engagement_syncs

    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await sweep_engagement_syncs(session_factory, get_settings())

    return asyncio.run(_run())


@celery_app.task(name="aura.sweep_jobs")
def sweep_jobs_task() -> int:
    async def _run() -> int:
        async with _runtime() as (session_factory, redis):
            try:  # liveness marker read by the platform admin health endpoint
                await redis.set(WORKER_HEARTBEAT_KEY, datetime.now(UTC).isoformat(), ex=600)
            except Exception:
                logger.warning("worker heartbeat write failed")
            return await sweep_stale_jobs(session_factory, get_settings())

    return asyncio.run(_run())


@celery_app.task(name="aura.sweep_campaigns")
def sweep_campaigns_task() -> int:
    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await sweep_campaigns(session_factory, get_settings())

    return asyncio.run(_run())


@celery_app.task(name="aura.purge_audit")
def purge_audit_task() -> int:
    from app.ops.retention import purge_expired_audit

    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await purge_expired_audit(session_factory)

    return asyncio.run(_run())


@celery_app.task(name="aura.probe_provider_health")
def probe_provider_health_task() -> int:
    from app.gateway.health_probe import sweep_provider_health
    from app.knowledge.embedding import gateway_runtime

    async def _run() -> int:
        settings = get_settings()
        if not settings.ai_health_probe_enabled:
            return 0
        async with _runtime() as (session_factory, _):
            async with gateway_runtime(settings) as runtime:
                return await sweep_provider_health(
                    session_factory, settings, runtime, SecretStore()
                )

    return asyncio.run(_run())


@celery_app.task(name="aura.provision_bundled_brain")
def provision_bundled_brain_task(tenant_id: str) -> str:
    """Give one new organization the bundled local brain (best effort; never raises)."""
    from app.gateway.bundled import bundled_base_url, provision_tenant
    from app.knowledge.embedding import gateway_runtime

    async def _run() -> str:
        settings = get_settings()
        if bundled_base_url(settings) is None:
            return "disabled"
        try:
            async with _runtime() as (session_factory, _):
                async with gateway_runtime(settings) as runtime:
                    return await provision_tenant(
                        session_factory, settings, runtime, UUID(tenant_id)
                    )
        except Exception as exc:
            logger.warning("bundled local brain task failed: %s", type(exc).__name__)
            return "error"

    return asyncio.run(_run())


@celery_app.task(name="aura.provision_bundled_brain_sweep")
def provision_bundled_brain_sweep_task() -> int:
    """Safety net for organizations whose enqueue was lost or whose runtime was still starting."""
    from app.gateway.bundled import bundled_base_url, provision_awaiting
    from app.knowledge.embedding import gateway_runtime

    async def _run() -> int:
        settings = get_settings()
        if bundled_base_url(settings) is None:
            return 0
        try:
            async with _runtime() as (session_factory, _):
                async with gateway_runtime(settings) as runtime:
                    counts = await provision_awaiting(session_factory, settings, runtime)
        except Exception as exc:
            logger.warning("bundled local brain sweep failed: %s", type(exc).__name__)
            return 0
        return counts["provisioned"]

    return asyncio.run(_run())


@celery_app.task(name="aura.billing_grace_sweep")
def billing_grace_sweep_task() -> int:
    from app.billing.sweeper import expire_grace

    async def _run() -> int:
        async with _runtime() as (session_factory, _):
            return await expire_grace(session_factory)

    return asyncio.run(_run())
