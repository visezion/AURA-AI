"""Engagement inbox service: list, triage, summary, manual sync trigger and reply drafts.

Tenant boundary: every statement filters tenant and workspace in addition to forced RLS.
Engagement text is untrusted third-party data: it is displayed, never executed, never placed in
a prompt and never copied into a draft. Replies are ordinary content drafts that must pass the
existing QA + approval + publication pipeline; nothing here posts to a provider.
"""
# ruff: noqa: S608 - interpolated fragments are module constants; values are bound parameters

import logging
from datetime import datetime
from typing import Any
from uuid import UUID, uuid5

from pydantic import BaseModel
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.audit import write_audit_event
from app.core.authentication import IdentityPrincipal
from app.core.authorization import Permission, authorize_membership
from app.core.emergency import is_stopped
from app.core.jobs import enqueue_job
from app.core.pagination import Page, cursor_datetime, cursor_uuid, decode_cursor, make_page
from app.core.tenancy import tenant_transaction
from app.models import StopCapability
from app.publishing.service import PublishingDeps, PublishingError

logger = logging.getLogger("aura.social")

STATUSES = ("new", "handled", "archived")
KINDS = ("mention", "reply", "quote", "like", "repost", "follow")
REPLYABLE = ("mention", "reply", "quote")
SYNC_JOB = "social.sync"


class EngagementView(BaseModel):
    id: UUID
    channel_id: UUID
    provider: str
    channel_handle: str | None
    publication_id: UUID | None
    kind: str
    author_handle: str
    author_display_name: str
    author_url: str | None
    text: str
    url: str | None
    created_at_remote: datetime
    fetched_at: datetime
    status: str
    handled_at: datetime | None
    reply_content_id: UUID | None
    version: int


class SocialSummary(BaseModel):
    engagement_new: int
    posts_7d: int
    scheduled: int
    failed_7d: int


class SyncRequested(BaseModel):
    queued: int


class ReplyDraft(BaseModel):
    content_id: UUID
    created: bool
    engagement: EngagementView


_SELECT = (
    "SELECT e.id, e.channel_id, e.provider, c.account_handle AS channel_handle, "
    "e.publication_id, e.kind, e.author_handle, e.author_display_name, e.author_url, e.text, "
    "e.url, e.created_at_remote, e.fetched_at, e.status, e.handled_at, e.reply_content_id, "
    "e.version FROM social_engagements e LEFT JOIN channel_connections c "
    "ON c.id = e.channel_id AND c.tenant_id = e.tenant_id "
)


def _view(row: Any) -> EngagementView:
    return EngagementView.model_validate(dict(row._mapping))


async def list_inbox(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    *,
    status: str | None,
    channel_id: UUID | None,
    kind: str | None,
    limit: int,
    cursor: str | None,
) -> Page:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    after: tuple[datetime, UUID] | None = None
    if cursor:
        stamp, ident = decode_cursor(cursor, 2)
        after = (cursor_datetime(stamp), cursor_uuid(ident))
    async with tenant_transaction(session, tenant_id, workspace_id):
        rows = (
            await session.execute(
                text(
                    _SELECT + "WHERE e.tenant_id = :t AND e.workspace_id = :w "
                    "AND (CAST(:status AS text) IS NULL OR e.status = :status) "
                    "AND (CAST(:channel AS uuid) IS NULL OR e.channel_id = :channel) "
                    "AND (CAST(:kind AS text) IS NULL OR e.kind = :kind) "
                    "AND (CAST(:ca AS timestamptz) IS NULL "
                    "OR (e.created_at_remote, e.id) < (CAST(:ca AS timestamptz), "
                    "CAST(:ci AS uuid))) "
                    "ORDER BY e.created_at_remote DESC, e.id DESC LIMIT :limit"
                ),
                {
                    "t": tenant_id,
                    "w": workspace_id,
                    "status": status,
                    "channel": channel_id,
                    "kind": kind,
                    "ca": after[0] if after else None,
                    "ci": after[1] if after else None,
                    "limit": limit + 1,
                },
            )
        ).all()
    return make_page(rows, limit, [_view(r) for r in rows], lambda r: (r.created_at_remote, r.id))


async def summary(
    session: AsyncSession, identity: IdentityPrincipal, tenant_id: UUID, workspace_id: UUID
) -> SocialSummary:
    await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_READ
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        row = (
            await session.execute(
                text(
                    "SELECT "
                    "(SELECT count(*) FROM social_engagements WHERE tenant_id = :t "
                    " AND workspace_id = :w AND status = 'new') AS engagement_new, "
                    "(SELECT count(*) FROM publications WHERE tenant_id = :t AND workspace_id = :w "
                    " AND status = 'published' AND published_at > now() - interval '7 days') "
                    " AS posts_7d, "
                    "(SELECT count(*) FROM publications WHERE tenant_id = :t AND workspace_id = :w "
                    " AND status = 'scheduled') AS scheduled, "
                    "(SELECT count(*) FROM publications WHERE tenant_id = :t AND workspace_id = :w "
                    " AND status = 'failed' AND updated_at > now() - interval '7 days') "
                    " AS failed_7d"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).one()
    return SocialSummary.model_validate(dict(row._mapping))


async def _load(
    session: AsyncSession, tenant_id: UUID, workspace_id: UUID, engagement_id: UUID
) -> Any:
    return (
        await session.execute(
            text(_SELECT + "WHERE e.id = :id AND e.tenant_id = :t AND e.workspace_id = :w"),
            {"id": engagement_id, "t": tenant_id, "w": workspace_id},
        )
    ).one_or_none()


async def set_status(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    engagement_id: UUID,
    status: str,
    expected_version: int,
    idempotency_key: str,
) -> EngagementView:
    if status not in STATUSES:
        raise PublishingError("invalid_status", 422)
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    async with tenant_transaction(session, tenant_id, workspace_id):
        updated = (
            await session.execute(
                text(
                    "UPDATE social_engagements SET status = CAST(:s AS text), "
                    "handled_by = CASE WHEN CAST(:s AS text) = 'new' THEN NULL "
                    "ELSE CAST(:u AS uuid) END, "
                    "handled_at = CASE WHEN CAST(:s AS text) = 'new' THEN NULL ELSE now() END, "
                    "version = version + 1, updated_at = now() "
                    "WHERE id = :id AND tenant_id = :t AND workspace_id = :w "
                    "AND version = :v RETURNING id"
                ),
                {
                    "s": status, "u": ctx.user_id, "id": engagement_id, "t": tenant_id,
                    "w": workspace_id, "v": expected_version,
                },
            )
        ).one_or_none()  # fmt: skip
        if updated is not None:
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=ctx.user_id,
                action=f"social.engagement.{status}",
                resource_type="social_engagement",
                resource_id=engagement_id,
                idempotency_key=idempotency_key,
            )
        current = await _load(session, tenant_id, workspace_id, engagement_id)
    if current is None:
        raise PublishingError("engagement_not_found", 404)
    if updated is None and current.status != status:
        raise PublishingError("version_conflict", 409)  # stale write; an equal state is a replay
    return _view(current)


async def request_sync(
    session: AsyncSession,
    deps: PublishingDeps,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    idempotency_key: str,
) -> SyncRequested:
    """Queue a sync job per active channel of the workspace (jobs are idempotent per request)."""
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    try:
        stopped = await is_stopped(session, tenant_id, StopCapability.PUBLISHING) or (
            await is_stopped(session, tenant_id, StopCapability.ALL)
        )
    except Exception:
        stopped = True  # unknown state fails closed
    if stopped:
        raise PublishingError("emergency_stop_active", 409)
    await _throttle(deps.redis, tenant_id, workspace_id, idempotency_key, deps)
    async with tenant_transaction(session, tenant_id, workspace_id):
        channels = (
            await session.execute(
                text(
                    "SELECT id FROM channel_connections WHERE tenant_id = :t AND workspace_id = :w "
                    "AND status = 'active' AND secret_id IS NOT NULL "
                    "AND coalesce(engagement_error, '') <> 'missing_scope' ORDER BY id"
                ),
                {"t": tenant_id, "w": workspace_id},
            )
        ).all()
        await write_audit_event(
            session,
            tenant_id=tenant_id,
            workspace_id=workspace_id,
            actor_user_id=ctx.user_id,
            action="social.inbox.sync_requested",
            resource_type="workspace",
            resource_id=workspace_id,
            idempotency_key=idempotency_key,
        )
    for channel in channels:
        await enqueue_job(
            session,
            tenant_id,
            workspace_id,
            SYNC_JOB,
            {"channel_id": str(channel.id), "manual": True},
            f"social-sync:{channel.id}:{idempotency_key}"[:160],
            max_attempts=3,
            actor_user_id=ctx.user_id,
        )
    return SyncRequested(queued=len(channels))


async def _throttle(
    redis: Redis,
    tenant_id: UUID,
    workspace_id: UUID,
    idempotency_key: str,
    deps: PublishingDeps,
) -> None:
    """One manual sync per workspace per interval; a replay of the same key is allowed."""
    from app.core.cache import tenant_key  # noqa: PLC0415

    key = tenant_key(tenant_id, workspace_id, "socsync", "manual")
    try:
        got = await redis.set(
            key, idempotency_key, nx=True, ex=deps.settings.social_sync_min_interval_seconds
        )
        if got:
            return
        holder = await redis.get(key)
    except Exception as exc:
        raise PublishingError("rate_limiter_unavailable", 503) from exc
    if holder != idempotency_key:
        raise PublishingError("sync_rate_limited", 429)


async def reply_draft(
    session: AsyncSession,
    identity: IdentityPrincipal,
    tenant_id: UUID,
    workspace_id: UUID,
    engagement_id: UUID,
    product_id: UUID,
    body: str | None,
    idempotency_key: str,
) -> ReplyDraft:
    """Create a content draft answering the engagement. It still needs QA + human approval."""
    ctx = await authorize_membership(
        session, identity, tenant_id, workspace_id, Permission.WORKSPACE_WRITE
    )
    try:
        from app.content import service as content_service  # noqa: PLC0415 - lazy module edge
    except ImportError as exc:
        raise PublishingError("content_unavailable", 503) from exc
    async with tenant_transaction(session, tenant_id, workspace_id):
        found = (
            await session.execute(
                text(
                    "SELECT e.id, e.kind, e.provider, e.author_handle, e.reply_content_id, "
                    "c.status AS channel_status FROM social_engagements e "
                    "JOIN channel_connections c ON c.id = e.channel_id "
                    "AND c.tenant_id = e.tenant_id WHERE e.id = :id AND e.tenant_id = :t "
                    "AND e.workspace_id = :w FOR UPDATE OF e"
                ),
                {"id": engagement_id, "t": tenant_id, "w": workspace_id},
            )
        ).one_or_none()
        if found is None:
            raise PublishingError("engagement_not_found", 404)
        if found.kind not in REPLYABLE:
            raise PublishingError("engagement_not_replyable", 422)
        if found.channel_status != "active":
            raise PublishingError("channel_not_active", 409)
        created = False
        asset_id = found.reply_content_id
        if asset_id is None:
            product = (
                await session.execute(
                    text(
                        "SELECT 1 FROM products WHERE id = :p AND tenant_id = :t "
                        "AND workspace_id = :w AND status = 'active'"
                    ),
                    {"p": product_id, "t": tenant_id, "w": workspace_id},
                )
            ).one_or_none()
            if product is None:
                raise PublishingError("product_not_found", 404)
            # The author handle is addressed in the reply; the remote text is never copied.
            draft = (body or "").strip() or found.author_handle
            asset_id = uuid5(_NAMESPACE, f"{tenant_id}:{engagement_id}")
            await content_service.create_agent_asset(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=ctx.user_id,
                product_id=product_id,
                channel=found.provider,
                format="post",
                title=None,
                body=draft,
                claims=[],
                run_id=None,
                index=0,
                asset_id=asset_id,
                provenance=f"social_reply:{engagement_id}",
                author_type="user",
                audit_action="content.asset.social_reply_drafted",
            )
            await session.execute(
                text(
                    "UPDATE social_engagements SET reply_content_id = :a, version = version + 1, "
                    "updated_at = now() WHERE id = :id AND tenant_id = :t AND workspace_id = :w"
                ),
                {"a": asset_id, "id": engagement_id, "t": tenant_id, "w": workspace_id},
            )
            await write_audit_event(
                session,
                tenant_id=tenant_id,
                workspace_id=workspace_id,
                actor_user_id=ctx.user_id,
                action="social.engagement.reply_drafted",
                resource_type="social_engagement",
                resource_id=engagement_id,
                idempotency_key=idempotency_key,
            )
            created = True
        current = await _load(session, tenant_id, workspace_id, engagement_id)
    return ReplyDraft(content_id=asset_id, created=created, engagement=_view(current))


_NAMESPACE = UUID("6f1c7b52-3a0e-4c58-9d0f-5f5c1a9b7e21")
