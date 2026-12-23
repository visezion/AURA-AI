"""Engagement sync (worker side): read-only notifications through official provider APIs.

Gate order per channel: emergency stop (fails closed) -> channel active -> provider backoff ->
local min-interval -> authenticated fetch (bounded pages, bounded timeouts) -> idempotent upsert
on (channel, external_id) -> cursor advance -> audit. Transient errors use the job framework's
bounded retries, 429 stores a per-channel backoff, 401 marks needs_reauth, and a missing OAuth
scope is recorded as ``missing_scope`` (reconnect required) without disabling publishing.
"""
# ruff: noqa: S608 - interpolated fragments are module constants; values are bound parameters

import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.audit import write_audit_event
from app.core.cache import tenant_key
from app.core.config import Settings
from app.core.emergency import is_stopped
from app.core.jobs import JobContext, JobPermanentError, JobRetryableError, enqueue_job
from app.core.secrets import SecretStoreError
from app.models import StopCapability
from app.publishing.executor import _scope, open_channel
from app.publishing.netguard import UnsafeUrlError
from app.publishing.providers import (
    BlueskyChannel,
    MastodonChannel,
    ProviderError,
    RemoteEngagement,
    fetch_bluesky_engagement,
    fetch_mastodon_engagement,
)
from app.publishing.service import PublishingDeps

logger = logging.getLogger("aura.social")

MAX_STORED_PER_SYNC = 200


@dataclass(frozen=True)
class SyncOutcome:
    status: str  # synced | stopped | inactive | backoff | throttled | error
    inserted: int = 0
    code: str | None = None


def _fresh(deps: PublishingDeps) -> AsyncSession:
    assert deps.session_factory is not None
    return deps.session_factory()


async def _is_stopped(deps: PublishingDeps, tenant_id: UUID) -> bool:
    try:
        return await is_stopped(_fresh(deps), tenant_id, StopCapability.PUBLISHING) or (
            await is_stopped(_fresh(deps), tenant_id, StopCapability.ALL)
        )
    except Exception:
        return True  # unknown state fails closed


async def _record(
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    created_by: UUID,
    *,
    sets: str,
    params: dict[str, object],
    audit_action: str | None,
    audit_key: str,
) -> None:
    async with _scope(deps, tenant_id, workspace_id) as session:
        await session.execute(
            text(f"UPDATE channel_connections SET {sets} WHERE id = :id AND tenant_id = :t"),
            {"id": channel_id, "t": tenant_id, **params},
        )
        if audit_action:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=created_by,
                action=audit_action,
                resource_type="channel_connection",
                resource_id=channel_id,
                idempotency_key=audit_key[:160],
            )


async def store_engagements(
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    provider: str,
    items: list[RemoteEngagement],
) -> int:
    """Idempotent upsert on (channel, external_id); existing rows (and their triage) are kept."""
    inserted = 0
    async with _scope(deps, tenant_id, workspace_id) as session:
        for item in items[:MAX_STORED_PER_SYNC]:
            publication = None
            if item.target_id:
                publication = (
                    await session.execute(
                        text(
                            "SELECT id FROM publications WHERE tenant_id = :t "
                            "AND channel_connection_id = :c AND external_id = :e LIMIT 1"
                        ),
                        {"t": tenant_id, "c": channel_id, "e": item.target_id},
                    )
                ).scalar_one_or_none()
            created = (
                await session.execute(
                    text(
                        "INSERT INTO social_engagements (id, tenant_id, workspace_id, channel_id, "
                        "publication_id, provider, external_id, kind, author_handle, "
                        "author_display_name, author_url, text, url, created_at_remote, "
                        "provider_ref) VALUES (:id, :t, :w, :c, :p, :prov, :ext, :kind, :ah, "
                        ":an, :au, :text, :url, :at, CAST(:ref AS jsonb)) "
                        "ON CONFLICT (channel_id, external_id) DO NOTHING RETURNING id"
                    ),
                    {
                        "id": uuid4(), "t": tenant_id, "w": workspace_id, "c": channel_id,
                        "p": publication, "prov": provider, "ext": item.external_id[:300],
                        "kind": item.kind, "ah": item.author_handle[:300],
                        "an": item.author_display_name[:200], "au": item.author_url,
                        "text": item.text, "url": item.url, "at": item.created_at,
                        "ref": json.dumps(item.ref),
                    },
                )
            ).one_or_none()  # fmt: skip
            inserted += created is not None
    return inserted


async def sync_channel(
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    *,
    run_key: str,
) -> SyncOutcome:
    """Sync one channel. Raises JobRetryableError on transient provider failures."""
    if await _is_stopped(deps, tenant_id):
        return SyncOutcome("stopped")
    async with _scope(deps, tenant_id, workspace_id) as session:
        row = (
            await session.execute(
                text(
                    "SELECT provider, status, instance_url, secret_id, account_handle, "
                    "engagement_cursor, engagement_next_at, created_by FROM channel_connections "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"id": channel_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
    if row is None or row.status != "active" or row.secret_id is None:
        return SyncOutcome("inactive")
    now = datetime.now(UTC)
    if row.engagement_next_at is not None and row.engagement_next_at > now:
        return SyncOutcome("backoff")
    gate = tenant_key(tenant_id, workspace_id, "socsync", str(channel_id))
    try:
        got = await deps.redis.set(
            gate, "1", nx=True, ex=deps.settings.social_sync_min_interval_seconds
        )
    except Exception:
        return SyncOutcome("throttled", code="rate_limiter_unavailable")  # fail closed
    if not got:
        return SyncOutcome("throttled")

    audit = f"{channel_id}:{run_key}"
    try:
        channel = await open_channel(
            deps, tenant_id, workspace_id, channel_id, row.provider, row.instance_url,
            row.secret_id, row.account_handle,
        )  # fmt: skip
        if isinstance(channel, MastodonChannel):
            host = channel.client.origin.removeprefix("https://")
            items, cursor = await fetch_mastodon_engagement(
                channel, row.engagement_cursor, host, deps.settings.social_sync_max_pages
            )
        else:
            assert isinstance(channel, BlueskyChannel)
            items, cursor = await fetch_bluesky_engagement(
                channel, row.engagement_cursor, deps.settings.social_sync_max_pages
            )
    except (UnsafeUrlError, SecretStoreError) as exc:
        code = getattr(exc, "code", "sync_unavailable")
        await _record(
            deps, tenant_id, workspace_id, channel_id, row.created_by,
            sets="engagement_error = :e, updated_at = now()", params={"e": code[:80]},
            audit_action="social.inbox.sync_failed", audit_key=audit,
        )  # fmt: skip
        return SyncOutcome("error", code=code)
    except ProviderError as exc:
        if exc.kind == "transient":
            try:  # let the bounded job retry run instead of tripping the min-interval gate
                await deps.redis.delete(gate)
            except Exception:
                logger.warning("social sync gate release failed; TTL will expire it")
        return await _on_provider_error(deps, tenant_id, workspace_id, channel_id, row, exc, audit)

    inserted = await store_engagements(
        deps, tenant_id, workspace_id, channel_id, row.provider, items
    )
    await _record(
        deps, tenant_id, workspace_id, channel_id, row.created_by,
        sets=(
            "engagement_cursor = :cur, engagement_synced_at = now(), engagement_error = NULL, "
            "engagement_next_at = NULL, updated_at = now()"
        ),
        params={"cur": cursor},
        audit_action="social.inbox.synced", audit_key=audit,
    )  # fmt: skip
    return SyncOutcome("synced", inserted=inserted)


async def _on_provider_error(
    deps: PublishingDeps,
    tenant_id: UUID,
    workspace_id: UUID,
    channel_id: UUID,
    row: object,
    error: ProviderError,
    audit: str,
) -> SyncOutcome:
    created_by = row.created_by  # type: ignore[attr-defined]

    async def record(sets: str, params: dict[str, object], action: str) -> None:
        await _record(
            deps, tenant_id, workspace_id, channel_id, created_by,
            sets=sets, params=params, audit_action=action, audit_key=audit,
        )  # fmt: skip

    if error.kind == "auth":
        await record(
            "status = 'needs_reauth', engagement_error = 'needs_reauth', "
            "version = version + 1, updated_at = now()",
            {},
            "social.inbox.sync_auth_failed",
        )
        return SyncOutcome("error", code="needs_reauth")
    if error.kind == "rate_limited":
        delay = max(1, min(error.retry_after or 60, 3600))
        await record(
            "engagement_next_at = :n, updated_at = now()",
            {"n": datetime.now(UTC) + timedelta(seconds=delay)},
            "social.inbox.sync_rate_limited",
        )
        return SyncOutcome("backoff", code="rate_limited")
    if error.kind == "transient":
        raise JobRetryableError(error.code)
    await record(
        "engagement_error = :e, updated_at = now()", {"e": error.code[:80]},
        "social.inbox.sync_failed",
    )  # fmt: skip
    return SyncOutcome("error", code=error.code)


async def execute_sync(deps: PublishingDeps, context: JobContext) -> None:
    try:
        channel_id = UUID(str(context.payload["channel_id"]))
    except (KeyError, ValueError) as exc:
        raise JobPermanentError("invalid_payload") from exc
    outcome = await sync_channel(
        deps, context.tenant_id, context.workspace_id, channel_id, run_key=str(context.job_id)
    )
    logger.info(
        "social sync finished",
        extra={"channel": str(channel_id), "outcome": outcome.status, "inserted": outcome.inserted},
    )


async def sweep_engagement_syncs(
    session_factory: async_sessionmaker[AsyncSession], settings: Settings
) -> int:
    """Beat entry point: one job per due channel, per-tenant capped so no tenant starves others."""
    from app.core.tenancy import RUNTIME_DATABASE_ROLE  # noqa: PLC0415

    if not settings.social_sync_enabled:
        return 0
    async with session_factory() as session:
        async with session.begin():
            await session.execute(text(f"SET LOCAL ROLE {RUNTIME_DATABASE_ROLE}"))
            rows = (
                await session.execute(
                    text(
                        "SELECT channel_id, tenant_id, workspace_id "
                        "FROM due_engagement_syncs(:a, :n, :p)"
                    ),
                    {
                        "a": max(settings.social_sync_interval_seconds - 30, 30),
                        "n": settings.social_sync_batch,
                        "p": settings.social_sync_per_tenant_batch,
                    },
                )
            ).all()
    bucket = int(datetime.now(UTC).timestamp()) // settings.social_sync_interval_seconds
    for row in rows:
        async with session_factory() as session:
            await enqueue_job(
                session,
                row.tenant_id,
                row.workspace_id,
                "social.sync",
                {"channel_id": str(row.channel_id)},
                f"social-sync:{row.channel_id}:auto{bucket}",
                max_attempts=3,
            )
    return len(rows)
