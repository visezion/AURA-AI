"""Knowledge-side access to the AI Gateway ``embed`` operation."""

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from uuid import UUID

from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.gateway.connectors import ConnectorTimeouts, build_registry
from app.gateway.credentials import CredentialBroker
from app.gateway.embed import EmbeddingResult, embed
from app.gateway.executor import GatewayRuntime
from app.gateway.resilience import CircuitBreaker, ValkeyCircuitStateStore
from app.knowledge.safefetch import build_guarded_client

EMBEDDING_DIMENSIONS = 768


@asynccontextmanager
async def gateway_runtime(settings: Settings) -> AsyncIterator[GatewayRuntime]:
    """A short-lived runtime with its own clients (safe in a per-task event loop)."""
    client = build_guarded_client(30.0, allow_private=settings.ai_private_hosts_allowed, headers={})
    redis = Redis.from_url(
        settings.valkey_url, decode_responses=True, socket_connect_timeout=2, socket_timeout=2
    )
    try:
        registry = build_registry(
            client,
            CredentialBroker(tuple(settings.ai_credential_env_prefixes)),
            ConnectorTimeouts(
                connect=settings.ai_connect_timeout_seconds,
                read=settings.ai_request_timeout_seconds,
            ),
            include_fake=settings.ai_fake_connector_allowed,
        )
        yield GatewayRuntime(
            registry=registry,
            breaker=CircuitBreaker(
                ValkeyCircuitStateStore(redis),
                failure_threshold=settings.ai_circuit_failure_threshold,
                open_seconds=settings.ai_circuit_open_seconds,
            ),
            max_retries=settings.ai_max_retries,
            max_failover_providers=settings.ai_max_failover_providers,
        )
    finally:
        await client.aclose()
        await redis.aclose()


async def embed_with_runtime(
    session: AsyncSession,
    tenant_id: UUID,
    workspace_id: UUID,
    texts: Sequence[str],
    runtime: GatewayRuntime,
    settings: Settings,
) -> EmbeddingResult:
    return await embed(session, tenant_id, workspace_id, texts, runtime, settings)


async def embed_texts(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, texts: Sequence[str]
) -> tuple[tuple[float, ...], ...]:
    """Embed with a throwaway runtime. Raises ``GatewayError`` when no route is eligible."""
    settings = get_settings()
    async with gateway_runtime(settings) as runtime:
        result = await embed(session, tenant_id, workspace_id, texts, runtime, settings)
    return result.vectors
