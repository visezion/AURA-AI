"""Valkey access with mandatory tenant scoping.

Tenant-owned data may only be cached through :class:`ScopedCache` or the key builders in this
module. Raw ``get_cache()`` access is reserved for platform infrastructure (rate limiting,
job semaphores) and must use :func:`platform_key` so the intent is explicit and greppable.
"""

import re
from functools import lru_cache
from uuid import UUID

from redis.asyncio import Redis

from app.core.config import get_settings

_SEGMENT = re.compile(r"^[A-Za-z0-9._\-=]{1,128}$")
MAX_TTL_SECONDS = 7 * 24 * 3600


class UnscopedCacheKeyError(ValueError):
    """Raised when a cache key lacks a tenant scope or contains unsafe characters."""


def _segment(value: str, label: str) -> str:
    if not isinstance(value, str) or not _SEGMENT.fullmatch(value):
        raise UnscopedCacheKeyError(f"invalid cache {label}")
    return value


def _uuid(value: UUID | str | None, label: str) -> str:
    if value is None:
        raise UnscopedCacheKeyError(f"cache {label} is required")
    try:
        return str(value if isinstance(value, UUID) else UUID(str(value)))
    except ValueError as exc:
        raise UnscopedCacheKeyError(f"invalid cache {label}") from exc


def tenant_key(tenant_id: UUID | None, workspace_id: UUID | None, namespace: str, key: str) -> str:
    """Build ``aura:t:{tenant}:w:{workspace}:{namespace}:{key}``; tenant and workspace required."""
    return (
        f"aura:t:{_uuid(tenant_id, 'tenant')}:w:{_uuid(workspace_id, 'workspace')}:"
        f"{_segment(namespace, 'namespace')}:{_segment(key, 'key')}"
    )


def tenant_only_key(tenant_id: UUID | None, namespace: str, key: str) -> str:
    """Tenant-level (not workspace-level) key: ``aura:t:{tenant}:w:_:{namespace}:{key}``."""
    return (
        f"aura:t:{_uuid(tenant_id, 'tenant')}:w:_:"
        f"{_segment(namespace, 'namespace')}:{_segment(key, 'key')}"
    )


def platform_key(namespace: str, key: str) -> str:
    """Key for non-tenant platform data such as per-IP rate limits."""
    return f"aura:p:{_segment(namespace, 'namespace')}:{_segment(key, 'key')}"


class ScopedCache:
    """Small typed string cache; every operation needs a tenant scope, set requires a TTL."""

    def __init__(self, client: Redis) -> None:
        self._client = client

    async def get(
        self, tenant_id: UUID, workspace_id: UUID | None, namespace: str, key: str
    ) -> str | None:
        return await self._client.get(self._key(tenant_id, workspace_id, namespace, key))

    async def set(
        self,
        tenant_id: UUID,
        workspace_id: UUID | None,
        namespace: str,
        key: str,
        value: str,
        *,
        ttl_seconds: int,
    ) -> None:
        if not isinstance(ttl_seconds, int) or not 0 < ttl_seconds <= MAX_TTL_SECONDS:
            raise ValueError("cache TTL is required and must be between 1s and 7d")
        await self._client.set(
            self._key(tenant_id, workspace_id, namespace, key), value, ex=ttl_seconds
        )

    async def delete(
        self, tenant_id: UUID, workspace_id: UUID | None, namespace: str, key: str
    ) -> None:
        await self._client.delete(self._key(tenant_id, workspace_id, namespace, key))

    @staticmethod
    def _key(tenant_id: UUID, workspace_id: UUID | None, namespace: str, key: str) -> str:
        if workspace_id is None:
            return tenant_only_key(tenant_id, namespace, key)
        return tenant_key(tenant_id, workspace_id, namespace, key)


@lru_cache
def get_cache() -> Redis:
    return Redis.from_url(
        get_settings().valkey_url,
        decode_responses=True,
        socket_connect_timeout=2,
        socket_timeout=2,
    )


def get_scoped_cache() -> ScopedCache:
    return ScopedCache(get_cache())


async def close_cache() -> None:
    if get_cache.cache_info().currsize:
        await get_cache().aclose()
        get_cache.cache_clear()
