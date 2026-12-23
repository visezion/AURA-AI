"""Job handlers for publishing; imported by ``app.worker.handlers`` to register them."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import get_settings
from app.core.jobs import JobContext, register_handler
from app.core.secrets import SecretStore
from app.knowledge.safefetch import build_guarded_client
from app.models import StopCapability
from app.publishing.executor import collect_metrics, execute_publication
from app.publishing.service import PublishingDeps
from app.publishing.social_sync import execute_sync


@asynccontextmanager
async def open_deps(context: JobContext) -> AsyncIterator[PublishingDeps]:
    """Per-delivery dependencies (each Celery task has its own event loop)."""
    settings = get_settings()
    engine = create_async_engine(settings.database_url, poolclass=NullPool)
    redis = Redis.from_url(
        settings.valkey_url, decode_responses=True, socket_connect_timeout=2, socket_timeout=5
    )
    try:
        async with build_guarded_client(30.0) as http:
            yield PublishingDeps(
                store=SecretStore(),
                http=http,
                redis=redis,
                settings=settings,
                session_factory=async_sessionmaker(engine, expire_on_commit=False),
            )
    finally:
        await redis.aclose()
        await engine.dispose()


@register_handler("publish.execute", capability=StopCapability.PUBLISHING)
async def publish_execute(context: JobContext) -> None:
    async with open_deps(context) as deps:
        await execute_publication(deps, context)


@register_handler("publish.collect_metrics")
async def publish_collect_metrics(context: JobContext) -> None:
    async with open_deps(context) as deps:
        await collect_metrics(deps, context)


@register_handler("social.sync", capability=StopCapability.PUBLISHING)
async def social_sync(context: JobContext) -> None:
    async with open_deps(context) as deps:
        await execute_sync(deps, context)
