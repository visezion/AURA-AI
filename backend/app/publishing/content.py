"""Adapter to the content module (built in parallel). Imported lazily so this package compiles
and is testable without it; if the module is absent every publish fails closed."""

from dataclasses import dataclass, field
from typing import Any, Protocol
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession


class ContentUnavailableError(Exception):
    """The content module is not installed/available: fail closed."""


class ContentNotPublishableError(Exception):
    """Content is not approved/current/QA-ok (or does not exist in this scope)."""


@dataclass(frozen=True)
class PublishableContent:
    asset_id: UUID
    version_id: UUID
    channel: str
    format: str
    body: str
    items: list[str] = field(default_factory=list)

    def posts(self) -> list[str]:
        """Thread items when present, otherwise the single body."""
        return [item for item in self.items if item.strip()] or [self.body]


class ContentGateway(Protocol):
    async def get_publishable_version(
        self, session: AsyncSession, tenant_id: UUID, workspace_id: UUID, asset_id: UUID
    ) -> PublishableContent: ...

    async def mark_scheduled(
        self,
        session: AsyncSession,
        tenant_id: UUID,
        workspace_id: UUID,
        asset_id: UUID,
        version_id: UUID,
        *,
        actor_user_id: UUID,
        idempotency_key: str,
    ) -> None: ...

    async def mark_published(
        self,
        session: AsyncSession,
        tenant_id: UUID,
        workspace_id: UUID,
        asset_id: UUID,
        version_id: UUID,
        *,
        actor_user_id: UUID,
        idempotency_key: str,
    ) -> None: ...


class LazyContentGateway:
    """Resolves ``app.content`` on first use. Each function manages its own tenant transaction
    (the same convention as ``reserve_quota``), so callers must not hold one open."""

    @staticmethod
    def _module() -> Any:
        try:
            import app.content.service as module  # noqa: PLC0415 - lazy by design
        except ImportError as exc:
            raise ContentUnavailableError from exc
        return module

    async def get_publishable_version(
        self, session: AsyncSession, tenant_id: UUID, workspace_id: UUID, asset_id: UUID
    ) -> PublishableContent:
        module = self._module()
        try:
            found = await module.get_publishable_version(session, tenant_id, workspace_id, asset_id)
        except Exception as exc:
            raise ContentNotPublishableError from exc
        items = list(getattr(found, "items", None) or [])
        return PublishableContent(
            asset_id=found.asset_id,
            version_id=found.version_id,
            channel=str(found.channel),
            format=str(found.format),
            body=str(found.body),
            items=[str(item) for item in items],
        )

    async def mark_scheduled(
        self,
        session: AsyncSession,
        tenant_id: UUID,
        workspace_id: UUID,
        asset_id: UUID,
        version_id: UUID,
        *,
        actor_user_id: UUID,
        idempotency_key: str,
    ) -> None:
        await self._module().mark_scheduled(
            session,
            tenant_id,
            workspace_id,
            asset_id,
            version_id,
            actor_user_id=actor_user_id,
            idempotency_key=idempotency_key,
        )

    async def mark_published(
        self,
        session: AsyncSession,
        tenant_id: UUID,
        workspace_id: UUID,
        asset_id: UUID,
        version_id: UUID,
        *,
        actor_user_id: UUID,
        idempotency_key: str,
    ) -> None:
        await self._module().mark_published(
            session,
            tenant_id,
            workspace_id,
            asset_id,
            version_id,
            actor_user_id=actor_user_id,
            idempotency_key=idempotency_key,
        )
